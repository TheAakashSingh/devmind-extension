import * as vscode from 'vscode';
import * as path from 'path';
import * as crypto from 'crypto';
import { spawn, ChildProcess } from 'child_process';

// Model Context Protocol client: connects DevMind's agent to the user's MCP servers
// (databases, GitHub, Jira, Figma, Sentry, …). Supports local servers (stdio) and remote
// servers (Streamable HTTP). Config uses the same shape as Cursor and Claude:
//   { "mcpServers": { "name": { "command": "npx", "args": [...], "env": {...} } | { "url": "https://…", "headers": {...} } } }
// Read from the devmind.mcpServers setting and, after the user agrees once, from the project's
// .devmind/mcp.json, .cursor/mcp.json or .vscode/mcp.json ("servers" key).

export interface McpServerConfig { command?: string; args?: string[]; env?: Record<string, string>; cwd?: string; url?: string; headers?: Record<string, string>; disabled?: boolean; }
export interface McpTool { server: string; name: string; fullName: string; description: string; inputSchema: any; }
export interface McpStatus { name: string; source: string; state: 'connecting' | 'ready' | 'error' | 'off' | 'blocked'; tools: number; error?: string; }

const PROTOCOL = '2025-06-18';
const PROJECT_FILES: Array<[string, string]> = [['.devmind/mcp.json', 'mcpServers'], ['.cursor/mcp.json', 'mcpServers'], ['.vscode/mcp.json', 'servers']];

function safeName(s: string) { return s.replace(/[^a-zA-Z0-9_-]/g, '_'); }

function expand(v: string, root: string): string {
  return v.replace(/\$\{workspaceFolder\}/g, root).replace(/\$\{env:([A-Za-z0-9_]+)\}/g, (_, k) => process.env[k] || '');
}

interface Conn {
  name: string; source: string; config: McpServerConfig; tools: McpTool[]; status: McpStatus;
  call(method: string, params: any, timeoutMs?: number): Promise<any>;
  close(): void;
}

class StdioConn implements Conn {
  tools: McpTool[] = []; status: McpStatus;
  private proc: ChildProcess; private buf = ''; private seq = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private stderr = '';
  constructor(public name: string, public source: string, public config: McpServerConfig, root: string) {
    this.status = { name, source, state: 'connecting', tools: 0 };
    const env = { ...process.env, ...Object.fromEntries(Object.entries(config.env || {}).map(([k, v]) => [k, expand(String(v), root)])) };
    this.proc = spawn(expand(config.command!, root), (config.args || []).map((a) => expand(String(a), root)), {
      cwd: config.cwd ? expand(config.cwd, root) : root, env, stdio: ['pipe', 'pipe', 'pipe'], shell: process.platform === 'win32', windowsHide: true,
    });
    this.proc.stdout?.on('data', (d) => this.onData(String(d)));
    this.proc.stderr?.on('data', (d) => { this.stderr = (this.stderr + String(d)).slice(-2000); });
    this.proc.on('error', (e) => this.fail(`Couldn't start: ${e.message}`));
    this.proc.on('exit', (code) => this.fail(`Stopped${code !== null ? ` (exit ${code})` : ''}. ${this.stderr.trim().split('\n').pop() || ''}`.trim()));
  }
  private fail(msg: string) {
    this.status = { ...this.status, state: 'error', error: msg.slice(0, 300) };
    for (const p of this.pending.values()) p.reject(new Error(msg)); this.pending.clear();
  }
  private onData(chunk: string) {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim(); this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let m: any; try { m = JSON.parse(line); } catch { continue; }
      if (m.id !== undefined && this.pending.has(m.id)) {
        const p = this.pending.get(m.id)!; this.pending.delete(m.id);
        if (m.error) p.reject(new Error(m.error.message || 'MCP error')); else p.resolve(m.result);
      } else if (m.id !== undefined && m.method) {
        // Requests from the server (sampling, roots…) aren't supported; answer so it doesn't wait.
        this.proc.stdin?.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Not supported by DevMind' } }) + '\n');
      }
    }
  }
  notify(method: string, params: any = {}) { this.proc.stdin?.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'); }
  call(method: string, params: any, timeoutMs = 60_000): Promise<any> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      if (this.status.state === 'error') return reject(new Error(this.status.error || 'Server stopped'));
      const timer = setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`${this.name} didn't answer ${method} in ${Math.round(timeoutMs / 1000)}s.`)); } }, timeoutMs);
      this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.proc.stdin?.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  close() { try { this.proc.kill(); } catch { /* ignore */ } }
}

class HttpConn implements Conn {
  tools: McpTool[] = []; status: McpStatus; private seq = 0; private sessionId = '';
  constructor(public name: string, public source: string, public config: McpServerConfig, private root: string) {
    this.status = { name, source, state: 'connecting', tools: 0 };
  }
  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': PROTOCOL };
    for (const [k, v] of Object.entries(this.config.headers || {})) h[k] = expand(String(v), this.root);
    if (this.sessionId) h['Mcp-Session-Id'] = this.sessionId;
    return h;
  }
  async notify(method: string, params: any = {}) {
    await fetch(expand(this.config.url!, this.root), { method: 'POST', headers: this.headers(), body: JSON.stringify({ jsonrpc: '2.0', method, params }) }).catch(() => undefined);
  }
  async call(method: string, params: any, timeoutMs = 60_000): Promise<any> {
    const id = ++this.seq;
    const res = await fetch(expand(this.config.url!, this.root), {
      method: 'POST', headers: this.headers(), body: JSON.stringify({ jsonrpc: '2.0', id, method, params }), signal: AbortSignal.timeout(timeoutMs),
    });
    const sid = res.headers.get('mcp-session-id'); if (sid) this.sessionId = sid;
    if (res.status === 401 || res.status === 403) throw new Error(`${this.name} refused the request (${res.status}). Check its token in the MCP config headers.`);
    if (!res.ok) throw new Error(`${this.name} returned HTTP ${res.status}.`);
    const type = res.headers.get('content-type') || '';
    let msg: any;
    if (type.includes('text/event-stream')) {
      const text = await res.text();
      for (const block of text.split(/\n\n/)) {
        const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('');
        if (!data) continue;
        try { const m = JSON.parse(data); if (m.id === id) { msg = m; break; } } catch { /* ignore */ }
      }
    } else msg = await res.json();
    if (!msg) throw new Error(`${this.name} sent no answer.`);
    if (msg.error) throw new Error(msg.error.message || 'MCP error');
    return msg.result;
  }
  close() { /* stateless */ }
}

export class McpHub {
  private conns = new Map<string, Conn>();
  private blocked: McpStatus[] = [];
  private loading: Promise<void> | null = null;
  private onChange = new vscode.EventEmitter<void>();
  readonly changed = this.onChange.event;

  constructor(private readonly context: vscode.ExtensionContext) {}

  private root() { return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd(); }

  /** Server configs: user settings first, then project files the user has agreed to. */
  private async configs(askToTrust: boolean, retrust = false): Promise<Array<{ name: string; source: string; config: McpServerConfig }>> {
    const out: Array<{ name: string; source: string; config: McpServerConfig }> = [];
    const user = vscode.workspace.getConfiguration('devmind').get<Record<string, McpServerConfig>>('mcpServers', {}) || {};
    for (const [n, c] of Object.entries(user)) out.push({ name: n, source: 'settings', config: c });
    this.blocked = [];
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!root) return out;
    for (const [file, key] of PROJECT_FILES) {
      let text = '';
      try { text = new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(root, file))); } catch { continue; }
      let servers: Record<string, McpServerConfig> = {};
      try { servers = JSON.parse(text)[key] || {}; } catch { continue; }
      const entries = Object.entries(servers).filter(([n]) => !out.some((o) => o.name === n));
      if (!entries.length) continue;
      // A project file can start programs on this computer, so the user approves each version of it once.
      const hash = crypto.createHash('sha256').update(file + JSON.stringify(entries)).digest('hex').slice(0, 16);
      const trustKey = `devmind.mcpTrust.${hash}`;
      let trusted = this.context.workspaceState.get<boolean>(trustKey);
      if (retrust && trusted === false) trusted = undefined;
      if (trusted === undefined && askToTrust) {
        const list = entries.map(([n, c]) => `• ${n}: ${c.url || [c.command, ...(c.args || [])].join(' ')}`).join('\n');
        const pick = await vscode.window.showWarningMessage(
          `This project's ${file} wants DevMind to start these MCP servers:\n${list}\n\nOnly allow this if you trust the project.`,
          { modal: true }, 'Allow', 'Don\'t allow');
        trusted = pick === 'Allow';
        if (pick) await this.context.workspaceState.update(trustKey, trusted);
      }
      for (const [n, c] of entries) {
        if (trusted) out.push({ name: n, source: file, config: c });
        else this.blocked.push({ name: n, source: file, state: 'blocked', tools: 0, error: 'Not allowed for this project yet' });
      }
    }
    return out;
  }

  /** Connects to every configured server (once) and lists their tools. */
  async ensure(askToTrust = true, retrust = false): Promise<void> {
    if (!this.loading) this.loading = this.load(askToTrust, retrust).finally(() => this.onChange.fire());
    return this.loading;
  }

  async reload(): Promise<void> {
    for (const c of this.conns.values()) c.close();
    this.conns.clear(); this.loading = null;
    await this.ensure(true, true);
  }

  private async load(askToTrust: boolean, retrust = false) {
    const root = this.root();
    const list = await this.configs(askToTrust, retrust);
    await Promise.all(list.map(async ({ name, source, config }) => {
      if (config.disabled) { this.conns.set(name, offConn(name, source, config)); return; }
      if (!config.url && !config.command) return;
      const conn: Conn = config.url ? new HttpConn(name, source, config, root) : new StdioConn(name, source, config, root);
      this.conns.set(name, conn);
      try {
        await conn.call('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'DevMind', version: '1.4' } }, 30_000);
        await (conn as any).notify('notifications/initialized');
        const tools: any[] = []; let cursor: string | undefined;
        do {
          const r = await conn.call('tools/list', cursor ? { cursor } : {}, 30_000);
          tools.push(...(r?.tools || [])); cursor = r?.nextCursor;
        } while (cursor && tools.length < 200);
        conn.tools = tools.slice(0, 60).map((t) => ({
          server: name, name: t.name, fullName: `mcp__${safeName(name)}__${safeName(t.name)}`.slice(0, 64),
          description: `[${name}] ${t.description || t.name}`.slice(0, 1000), inputSchema: t.inputSchema || { type: 'object', properties: {} },
        }));
        conn.status = { name, source, state: 'ready', tools: conn.tools.length };
      } catch (e: any) {
        conn.status = { name, source, state: 'error', tools: 0, error: String(e?.message || e).slice(0, 300) };
      }
    }));
  }

  tools(): McpTool[] { return [...this.conns.values()].filter((c) => c.status.state === 'ready').flatMap((c) => c.tools); }
  status(): McpStatus[] { return [...[...this.conns.values()].map((c) => c.status), ...this.blocked]; }
  find(fullName: string): McpTool | undefined { return this.tools().find((t) => t.fullName === fullName); }

  /** Calls a tool and returns its text and any images it sent back. */
  async callTool(tool: McpTool, args: any): Promise<{ ok: boolean; text: string; images: string[] }> {
    const conn = this.conns.get(tool.server);
    if (!conn) return { ok: false, text: `MCP server ${tool.server} isn't connected.`, images: [] };
    const r = await conn.call('tools/call', { name: tool.name, arguments: args || {} }, 120_000);
    const texts: string[] = []; const images: string[] = [];
    for (const c of r?.content || []) {
      if (c.type === 'text') texts.push(String(c.text));
      else if (c.type === 'image' && c.data) images.push(`data:${c.mimeType || 'image/png'};base64,${c.data}`);
      else if (c.type === 'resource') texts.push(String(c.resource?.text || c.resource?.uri || ''));
      else if (c.type === 'resource_link') texts.push(`${c.name || ''} ${c.uri || ''}`.trim());
    }
    if (!texts.length && r?.structuredContent) texts.push(JSON.stringify(r.structuredContent, null, 2));
    return { ok: !r?.isError, text: texts.join('\n').slice(0, 40_000) || '(no output)', images: images.slice(0, 3) };
  }

  dispose() { for (const c of this.conns.values()) c.close(); this.conns.clear(); }
}

function offConn(name: string, source: string, config: McpServerConfig): Conn {
  return { name, source, config, tools: [], status: { name, source, state: 'off', tools: 0 }, call: () => Promise.reject(new Error('Server is turned off')), close() { /* nothing */ } };
}
