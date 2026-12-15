import * as vscode from 'vscode';
import { DeepSeekClient } from '../utils/deepseekClient';
import { AgentTools, ToolCall } from './tools';
import { ChangeTracker, ChangeSummary } from './changeTracker';

export type AgentMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface AgentUI {
  text(markdown: string): void;
  step(id: string, title: string, status: 'running' | 'ok' | 'error', detail?: string): void;
  changes(list: ChangeSummary[]): void;
  approveCommand(command: string, cwd: string): Promise<boolean>;
  remember(text: string, scope: 'project' | 'global'): Promise<void>;
  fileEdited?(rel: string): void;
  paused?(isPaused: boolean): void;
}

const MAX_STEPS = 35;
const READ_ONLY = new Set(['list_dir', 'read_file', 'find_files', 'search_code']);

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
  addNote(text: string) { const t = text.trim(); if (t) this.notes.push(t); }

  private waitIfPaused(): Promise<void> {
    if (!this.paused || this.cancelled) return Promise.resolve();
    return new Promise((resolve) => this.resumeWaiters.push(resolve));
  }

  /** Runs one user request to completion. Mutates and returns the conversation. */
  async run(history: AgentMessage[], userContent: string, opts: { intent: string; projectMemory: string; rules?: string; memories?: string }): Promise<string> {
    this.cancelled = false;
    history.push({ role: 'user', content: userContent });
    const tools = new AgentTools(this.root, this.tracker, {
      approveCommand: (c, cwd) => this.ui.approveCommand(c, cwd),
      remember: (t, s) => this.ui.remember(t, s),
      isCancelled: () => this.cancelled,
    });

    let turnId = '';
    let finalText = '';
    for (let step = 0; step < MAX_STEPS; step++) {
      await this.waitIfPaused();
      if (this.cancelled) { finalText = finalText || '_Stopped._'; break; }
      if (this.notes.length) {
        const extra = this.notes.splice(0).join('\n\n');
        history.push({ role: 'user', content: `Update from the user while you were working (follow it from here on):\n${extra}` });
      }
      const res = await this.client.agentStep({
        messages: history, turnId: turnId || undefined, intent: opts.intent, projectMemory: opts.projectMemory,
        rules: opts.rules || undefined, memories: opts.memories || undefined,
      });
      turnId = res.turnId;
      const msg = res.message;
      const calls = (msg.tool_calls || []) as ToolCall[];
      history.push(calls.length ? { role: 'assistant', content: msg.content ?? null, tool_calls: calls } : { role: 'assistant', content: msg.content ?? '' });

      if (msg.content && calls.length) this.ui.text(msg.content);
      if (!calls.length) { finalText = msg.content || 'Done.'; break; }

      // Read-only tools run in parallel; edits and commands run in order.
      const results = new Map<string, string>();
      const parallel = calls.filter((c) => READ_ONLY.has(c.function.name));
      const serial = calls.filter((c) => !READ_ONLY.has(c.function.name));
      await Promise.all(parallel.map((c) => this.exec(tools, c, results)));
      for (const c of serial) {
        await this.waitIfPaused();
        if (this.cancelled) { results.set(c.id, 'Cancelled by the user.'); continue; }
        await this.exec(tools, c, results);
      }
      for (const c of calls) history.push({ role: 'tool', tool_call_id: c.id, content: results.get(c.id) ?? 'No result.' });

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
    if (r.ok && ['edit_file', 'write_file'].includes(call.function.name)) {
      try { this.ui.fileEdited?.(JSON.parse(call.function.arguments || '{}').path); } catch { /* ignore */ }
    }
  }
}

function describe(name: string, a: any): string {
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
  return slice.map((m, i) => (m.role === 'tool' && i < lastUser && m.content.length > 1500
    ? { ...m, content: m.content.slice(0, 1200) + '\n... (trimmed)' }
    : m));
}
