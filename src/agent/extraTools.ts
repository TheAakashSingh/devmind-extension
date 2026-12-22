import * as vscode from 'vscode';
import { BrowserSession, describeReport } from './browser';
import { BrowserPanel } from './browserPanel';
import { McpHub } from './mcp';
import { ToolResult } from './tools';
import { toolAllowed } from './permissions';
import { CodeIndex } from './codeIndex';

const CODE_GLOB = '**/*.{ts,tsx,js,jsx,mjs,cjs,py,go,rs,java,kt,cs,php,rb,swift,dart,vue,svelte,css,scss,html,sql,prisma,graphql,md,yml,yaml}';
const SKIP_GLOB = '**/{node_modules,.git,dist,out,build,.next,.nuxt,.turbo,coverage,.venv,venv,__pycache__,vendor,target,bin,obj}/**';

/** The project's search index: built on first use, updated when files change. */
class ProjectIndex {
  private ix = new CodeIndex();
  private ready: Promise<void> | null = null;
  private watcher: vscode.FileSystemWatcher | null = null;
  ensure(): Promise<void> {
    if (!this.ready) this.ready = this.build();
    return this.ready;
  }
  private async build() {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri; if (!root) return;
    const files = await vscode.workspace.findFiles(CODE_GLOB, SKIP_GLOB, 8000);
    await Promise.all(files.map((u) => this.add(u)));
    this.watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, CODE_GLOB));
    this.watcher.onDidChange((u) => void this.add(u));
    this.watcher.onDidCreate((u) => void this.add(u));
    this.watcher.onDidDelete((u) => this.ix.removeFile(vscode.workspace.asRelativePath(u, false)));
  }
  private async add(u: vscode.Uri) {
    const rel = vscode.workspace.asRelativePath(u, false);
    if (/(^|\/)(node_modules|\.git|dist|out|build|\.next|vendor|target)\//.test(rel) || /\.min\.|lock\.json$|\.lock$/.test(rel)) return;
    try {
      const st = await vscode.workspace.fs.stat(u); if (st.size > 300_000) return;
      this.ix.setFile(rel, new TextDecoder().decode(await vscode.workspace.fs.readFile(u)));
    } catch { this.ix.removeFile(rel); }
  }
  search(q: string, limit: number, inPath?: string) { return this.ix.search(q, limit, inPath); }
  get stats() { return { files: this.ix.files, pieces: this.ix.size }; }
  dispose() { this.watcher?.dispose(); }
}

const SEARCH_TOOL = { name: 'codebase_search', description: 'Find the code most relevant to a question in plain words, across the whole project (e.g. "where is the OTP email sent", "payment signature check"). Faster and smarter than search_code for concepts; use search_code for exact strings. Returns the best-matching pieces with file paths and line numbers.', parameters: { type: 'object', properties: { query: { type: 'string', description: 'What you are looking for, in words' }, path: { type: 'string', description: 'Optional: only search under this folder' } }, required: ['query'] } };

// Tools the editor runs itself and offers to the agent next to the built-in file tools:
// the browser (to open and test web apps) and every tool from the user's MCP servers.

export interface ApprovalRequest { kind: 'command' | 'browser' | 'mcp'; key: string; title: string; detail: string; }
export type Approver = (req: ApprovalRequest) => Promise<boolean>;

const BROWSER_TOOLS = [
  { name: 'browser_open', description: 'Open a URL in a real browser (usually the app you are working on, e.g. http://localhost:5173) and get back the page text, numbered interactive elements, console errors, failed network requests and a screenshot. Use it to check web UI changes.', parameters: { type: 'object', properties: { url: { type: 'string', description: 'Full URL, e.g. http://localhost:3000/login' } }, required: ['url'] } },
  { name: 'browser_click', description: 'Click an element on the open page. target is an element number from the last browser result, its visible text, or a CSS selector.', parameters: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'] } },
  { name: 'browser_type', description: 'Type into a field on the open page (replacing what is there). target is an element number, its label/placeholder, or a CSS selector. Set submit to press Enter afterwards.', parameters: { type: 'object', properties: { target: { type: 'string' }, text: { type: 'string' }, submit: { type: 'boolean' } }, required: ['target', 'text'] } },
  { name: 'browser_look', description: 'Take a fresh screenshot and snapshot of the open page without doing anything (for example after waiting for something to load).', parameters: { type: 'object', properties: {} } },
  { name: 'browser_close', description: 'Close the browser when you are done testing.', parameters: { type: 'object', properties: {} } },
];

export type BrowserView = 'tab' | 'window' | 'background';

export function browserView(): BrowserView {
  const c = vscode.workspace.getConfiguration('devmind');
  const v = c.get<string>('browser.view', '');
  if (v === 'tab' || v === 'window' || v === 'background') return v;
  return c.get<boolean>('browser.showWindow', false) ? 'window' : 'tab';
}

export class ExtraTools {
  private browser: BrowserSession | null = null;
  readonly index = new ProjectIndex();
  private browserMode: BrowserView | null = null;
  readonly panel: BrowserPanel;

  constructor(private readonly mcp: McpHub, private readonly approve: Approver) {
    this.panel = new BrowserPanel(() => this.session(), () => undefined);
  }

  /** The shared browser, recreated if the view setting changed. */
  session(): BrowserSession {
    const view = browserView();
    if (this.browser && this.browserMode !== view) { this.browser.close(); this.browser = null; }
    if (!this.browser) {
      const cfg = vscode.workspace.getConfiguration('devmind');
      this.browser = new BrowserSession({ headless: view !== 'window', browserPath: cfg.get<string>('browser.path', '') || undefined });
      this.browserMode = view;
    }
    return this.browser;
  }

  /** "DevMind: Open Browser": the tab, ready for a URL. */
  async openPanel(url?: string) {
    const s = this.session();
    if (url) await s.goto(url);
    await this.panel.show(s, false);
  }

  private browserOn() { return vscode.workspace.getConfiguration('devmind').get<boolean>('browser.enabled', true); }

  /** Tool definitions sent with each agent step. */
  definitions(): Array<{ name: string; description: string; parameters: any }> {
    const defs = [SEARCH_TOOL, ...(this.browserOn() ? BROWSER_TOOLS : [])];
    for (const t of this.mcp.tools()) defs.push({ name: t.fullName, description: t.description, parameters: t.inputSchema });
    return defs;
  }

  has(name: string) { return name === 'codebase_search' || name.startsWith('browser_') || !!this.mcp.find(name); }

  label(name: string, a: any): string {
    if (name === 'codebase_search') return `Search codebase: ${String(a.query || '').slice(0, 50)}`;
    if (name === 'browser_open') return `Open ${String(a.url || '').slice(0, 60)}`;
    if (name === 'browser_click') return `Click "${String(a.target || '').slice(0, 40)}"`;
    if (name === 'browser_type') return `Type into "${String(a.target || '').slice(0, 30)}"`;
    if (name === 'browser_look') return 'Look at the page';
    if (name === 'browser_close') return 'Close the browser';
    const t = this.mcp.find(name);
    return t ? `${t.server}: ${t.name}` : name;
  }

  async run(name: string, a: any): Promise<ToolResult> {
    const title = this.label(name, a);
    if (name === 'codebase_search') {
      await this.index.ensure();
      const hits = this.index.search(String(a.query || ''), 8, a.path ? String(a.path) : undefined);
      if (!hits.length) return { ok: true, title, detail: 'no matches', output: 'No relevant code found. Try other words, or search_code for an exact string.' };
      return { ok: true, title, detail: `${hits.length} places`, output: hits.map((h) => `${h.path}:${h.start}-${h.end}\n${h.snippet}`).join('\n\n') + '\n\nRead a file with read_file to see more around a match.' };
    }
    if (name.startsWith('browser_')) return this.runBrowser(name, a, title);
    const tool = this.mcp.find(name);
    if (!tool) return { ok: false, title, output: `Error: tool ${name} is no longer available.` };
    const key = `${tool.server}/${tool.name}`;
    if (!toolAllowed('mcp', key)) {
      const ok = await this.approve({ kind: 'mcp', key, title: `Use ${tool.server}: ${tool.name}?`, detail: JSON.stringify(a ?? {}, null, 1).slice(0, 600) });
      if (!ok) return { ok: false, title, detail: 'skipped', output: 'The user declined this tool call. Continue without it.' };
    }
    try {
      const r = await this.mcp.callTool(tool, a);
      return { ok: r.ok, title, detail: r.ok ? undefined : r.text.split('\n')[0].slice(0, 140), output: r.text, images: r.images };
    } catch (e: any) {
      return { ok: false, title, output: `Error from ${tool.server}: ${e?.message || e}` };
    }
  }

  private async runBrowser(name: string, a: any, title: string): Promise<ToolResult> {
    if (!this.browserOn()) return { ok: false, title, output: 'The browser tool is turned off in DevMind settings.' };
    try {
      if (name === 'browser_close') { this.browser?.close(); this.browser = null; return { ok: true, title, output: 'Browser closed.' }; }
      if (name === 'browser_open') {
        let url: URL;
        try { url = new URL(String(a.url || '')); } catch { return { ok: false, title, output: 'Error: url must be a full address such as http://localhost:5173' }; }
        if (!/^https?:$/.test(url.protocol)) return { ok: false, title, output: 'Error: only http and https pages can be opened.' };
        if (!toolAllowed('browser', url.host)) {
          const ok = await this.approve({ kind: 'browser', key: url.host, title: `Open ${url.host} in a browser?`, detail: url.href });
          if (!ok) return { ok: false, title, detail: 'skipped', output: 'The user declined opening this page.' };
        }
        const sess = this.session();
        this.panel.activity(`DevMind is opening ${url.host}`);
        if (browserView() === 'tab' && !this.panel.visible) await this.panel.show(sess, true);
        const r = await sess.goto(url.href);
        if (browserView() === 'tab') await this.panel.show(sess, true);
        this.panel.activity(null);
        return this.result(title, r);
      }
      if (!this.browser?.open) return { ok: false, title, output: 'No page is open. Use browser_open first.' };
      this.panel.activity(name === 'browser_click' ? `DevMind is clicking ${String(a.target ?? '').slice(0, 40)}` : name === 'browser_type' ? 'DevMind is typing' : null);
      const r = name === 'browser_click' ? await this.browser.click(String(a.target ?? ''))
        : name === 'browser_type' ? await this.browser.type(String(a.target ?? ''), String(a.text ?? ''), Boolean(a.submit))
        : await this.browser.look();
      this.panel.activity(null);
      return this.result(title, r);
    } catch (e: any) {
      this.panel.activity(null);
      return { ok: false, title, output: `Error: ${e?.message || e}` };
    }
  }

  private result(title: string, r: any): ToolResult {
    const problems = r.console.length + r.failed.length;
    return { ok: true, title, detail: problems ? `${problems} problem${problems > 1 ? 's' : ''} found` : 'no errors', output: describeReport(r), images: r.screenshot ? [r.screenshot] : [] };
  }

  dispose() { this.index.dispose(); this.panel.dispose(); this.browser?.close(); this.browser = null; }
}
