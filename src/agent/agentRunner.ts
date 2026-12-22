import * as vscode from 'vscode';
import { DeepSeekClient } from '../utils/deepseekClient';
import { AgentTools, ToolCall } from './tools';
import { ChangeTracker, ChangeSummary } from './changeTracker';

export type UserPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
export type AgentMessage =
  | { role: 'user'; content: string | UserPart[] }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[]; reasoning_content?: string }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface AgentUI {
  text(markdown: string): void;
  step(id: string, title: string, status: 'running' | 'ok' | 'error', detail?: string): void;
  changes(list: ChangeSummary[]): void;
  approveCommand(command: string, cwd: string): Promise<boolean>;
  remember(text: string, scope: 'project' | 'global'): Promise<void>;
  fileEdited?(rel: string): void;
  paused?(isPaused: boolean): void;
  todos?(list: Array<{ content: string; status: string }>): void;
  image?(stepId: string, dataUrl: string): void;
}

const MAX_STEPS = 50;
const READ_ONLY = new Set(['list_dir', 'read_file', 'find_files', 'search_code', 'codebase_search']);

export class AgentRunner {
  private cancelled = false;
  private paused = false;
  private resumeWaiters: Array<() => void> = [];
  private notes: string[] = [];

  constructor(
    private readonly client: DeepSeekClient,
    private readonly tracker: ChangeTracker,
    private readonly root: vscode.Uri,
    private readonly ui: AgentUI,
  ) {}

  cancel() { this.cancelled = true; this.resume(); }

  /** Pause before the next model call or file edit. Work already in flight finishes first. */
  pause() { if (!this.cancelled) { this.paused = true; this.ui.paused?.(true); } }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    this.ui.paused?.(false);
    const w = this.resumeWaiters; this.resumeWaiters = [];
    w.forEach((fn) => fn());
  }

  isPaused() { return this.paused; }

  /** A message the user sent while the agent was working; it's given to the model before its next step. */
  private pendingImages: Array<{ title: string; url: string }> = [];

  addNote(text: string) { const t = text.trim(); if (t) this.notes.push(t); }

  private waitIfPaused(): Promise<void> {
    if (!this.paused || this.cancelled) return Promise.resolve();
    return new Promise((resolve) => this.resumeWaiters.push(resolve));
  }

  /** Runs one user request to completion. Mutates and returns the conversation. */
  async run(history: AgentMessage[], userContent: string | UserPart[], opts: { intent: string; projectMemory: string; rules?: string; memories?: string; extra?: import('./extraTools').ExtraTools; deep?: boolean }): Promise<string> {
    this.cancelled = false;
    history.push({ role: 'user', content: userContent });
    const tools = new AgentTools(this.root, this.tracker, {
      approveCommand: (c, cwd) => this.ui.approveCommand(c, cwd),
      remember: (t, s) => this.ui.remember(t, s),
      isCancelled: () => this.cancelled,
      extra: opts.extra,
    });
    // Images a tool sent back this step (screenshots, MCP images), handed to the model as a follow-up message.
    let stepImages: Array<{ title: string; url: string }> = [];

    let turnId = '';
    let finalText = '';
    // Read-only results seen in this request, so a repeated read doesn't send the agent in circles.
    const seen = new Map<string, number>();
    let editVersion = 0;
    for (let step = 0; step < MAX_STEPS; step++) {
      await this.waitIfPaused();
      if (this.cancelled) { finalText = finalText || '_Stopped._'; break; }
      if (this.notes.length) {
        const extra = this.notes.splice(0).join('\n\n');
        history.push({ role: 'user', content: `Update from the user while you were working (follow it from here on):\n${extra}` });
      }
      const t0 = Date.now();
      const thinkId = `think_${step}`;
      this.ui.step(thinkId, 'Thinking', 'running');
      let res;
      try {
        res = await this.client.agentStep({
          messages: history, turnId: turnId || undefined, intent: opts.intent, projectMemory: opts.projectMemory,
          rules: opts.rules || undefined, memories: opts.memories || undefined, clientTools: ['todo_write'],
          extraTools: opts.extra?.definitions(), deep: opts.deep || undefined,
        });
      } catch (e) { this.ui.step(thinkId, 'Thinking', 'error'); throw e; }
      turnId = res.turnId;
      const msg = res.message;
      const secs = Math.max(1, Math.round((Date.now() - t0) / 1000));
      this.ui.step(thinkId, (msg.reasoning_content ? `Thought for ${secs}s` : `Planned next step`) + (/pro/.test(String((res as any).model || '')) ? ' · Deep' : ''), 'ok', msg.reasoning_content ? firstLine(msg.reasoning_content) : undefined);
      const calls = (msg.tool_calls || []) as ToolCall[];
      const am: AgentMessage = calls.length ? { role: 'assistant', content: msg.content ?? null, tool_calls: calls } : { role: 'assistant', content: msg.content ?? '' };
      if (typeof msg.reasoning_content === 'string') (am as any).reasoning_content = msg.reasoning_content;
      history.push(am);

      if (msg.content && calls.length) this.ui.text(msg.content);
      if (!calls.length) { finalText = msg.content || 'Done.'; break; }

      // Read-only tools run in parallel; edits and commands run in order.
      const results = new Map<string, string>();
      for (const c of calls.filter((c) => c.function.name === 'todo_write')) {
        let list: any[] = [];
        try { list = JSON.parse(c.function.arguments || '{}').todos || []; } catch { /* ignore */ }
        this.ui.todos?.(list.slice(0, 30).map((t) => ({ content: String(t.content || '').slice(0, 200), status: String(t.status || 'pending') })));
        results.set(c.id, 'Plan updated.');
      }
      const parallel: ToolCall[] = [];
      for (const c of calls.filter((c) => READ_ONLY.has(c.function.name))) {
        const key = `${c.function.name} ${c.function.arguments} @${editVersion}`;
        if (seen.has(key)) {
          results.set(c.id, `(Same call as step ${seen.get(key)} of this request, and nothing has changed since. That result is above; use it. Don't call it again — make your change or finish.)`);
          this.ui.step(c.id, describeSafe(c), 'ok', 'already read');
        } else { seen.set(key, step + 1); parallel.push(c); }
      }
      const serial = calls.filter((c) => !READ_ONLY.has(c.function.name) && c.function.name !== 'todo_write');
      await Promise.all(parallel.map((c) => this.exec(tools, c, results)));
      for (const c of serial) {
        await this.waitIfPaused();
        if (this.cancelled) { results.set(c.id, 'Cancelled by the user.'); continue; }
        await this.exec(tools, c, results);
        if (['edit_file', 'write_file', 'delete_file'].includes(c.function.name)) editVersion++;
      }
      for (const c of calls) history.push({ role: 'tool', tool_call_id: c.id, content: results.get(c.id) ?? 'No result.' });
      stepImages = this.pendingImages.splice(0);
      if (stepImages.length) {
        const imgs = stepImages.slice(-3);
        history.push({ role: 'user', content: [{ type: 'text', text: `[tool image] ${imgs.map((i) => i.title).join('; ')}` }, ...imgs.map((i) => ({ type: 'image_url' as const, image_url: { url: i.url } }))] });
        stepImages = [];
      }

      if (serial.length) this.ui.changes(await this.tracker.summary());
      if (step === MAX_STEPS - 1) finalText = '_Stopped after the maximum number of steps. Send "continue" to keep going._';
    }
    this.ui.changes(await this.tracker.summary());
    return finalText;
  }

  private async exec(tools: AgentTools, call: ToolCall, results: Map<string, string>) {
    let label = call.function.name;
    try { label = describe(call.function.name, JSON.parse(call.function.arguments || '{}')); } catch { /* keep default */ }
    this.ui.step(call.id, label, 'running');
    const r = await tools.run(call);
    this.ui.step(call.id, r.title || label, r.ok ? 'ok' : 'error', r.detail || (r.ok ? undefined : r.output.split('\n')[0].slice(0, 160)));
    results.set(call.id, r.output);
    for (const url of r.images || []) { this.pendingImages.push({ title: r.title || label, url }); this.ui.image?.(call.id, url); }
    if (r.ok && ['edit_file', 'write_file'].includes(call.function.name)) {
      try { this.ui.fileEdited?.(JSON.parse(call.function.arguments || '{}').path); } catch { /* ignore */ }
    }
  }
}

function firstLine(t: string): string {
  const l = t.replace(/\s+/g, ' ').trim();
  return l.length > 90 ? l.slice(0, 88) + '…' : l;
}

function describeSafe(c: ToolCall): string {
  try { return describe(c.function.name, JSON.parse(c.function.arguments || '{}')); } catch { return c.function.name; }
}

let extraLabel: ((n: string, a: any) => string) | null = null;
export function setExtraLabel(fn: (n: string, a: any) => string) { extraLabel = fn; }

function describe(name: string, a: any): string {
  if (extraLabel && (name.startsWith('browser_') || name.startsWith('mcp__') || name === 'codebase_search')) return extraLabel(name, a);
  switch (name) {
    case 'list_dir': return `List ${a.path || '.'}`;
    case 'read_file': return `Read ${a.path}`;
    case 'find_files': return `Find ${a.pattern}`;
    case 'search_code': return `Search "${String(a.query || '').slice(0, 40)}"`;
    case 'edit_file': return `Edit ${a.path}`;
    case 'write_file': return `Write ${a.path}`;
    case 'delete_file': return `Delete ${a.path}`;
    case 'run_command': return `Run ${String(a.command || '').slice(0, 60)}`;
    case 'remember': return `Remember: ${String(a.content || '').slice(0, 50)}`;
    default: return name;
  }
}

/** Keeps saved agent history small: drops bulky tool output from older turns. */
export function compactHistory(history: AgentMessage[], keep = 400): AgentMessage[] {
  // Keeps message positions stable (checkpoints point into this list); only trims bulky output.
  const slice = history.length > keep ? history.slice(-keep) : history.slice();
  while (slice.length && slice[0].role !== 'user') slice.shift();
  const lastUser = slice.map((m) => m.role).lastIndexOf('user');
  return slice.map((m, i) => {
    if (m.role === 'tool' && i < lastUser && m.content.length > 1500) return { ...m, content: m.content.slice(0, 1200) + '\n... (trimmed)' };
    if (m.role === 'user' && i < lastUser && Array.isArray(m.content)) return { ...m, content: m.content.map((p) => p.type === 'image_url' ? { type: 'text' as const, text: '[image]' } : p) };
    if (m.role === 'assistant' && i < lastUser && m.reasoning_content && m.reasoning_content.length > 2000) return { ...m, reasoning_content: m.reasoning_content.slice(0, 1800) + ' …' };
    return m;
  });
}
