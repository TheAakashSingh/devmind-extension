import { spawn, ChildProcess, execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import WebSocket from 'ws';

// A real browser the agent can drive to check web UI work: the user's installed Chrome, Edge,
// Chromium or Brave, controlled over the Chrome DevTools Protocol. Nothing is downloaded.

export interface Snapshot { title: string; url: string; text: string; elements: Array<{ i: number; tag: string; label: string }>; }
export interface PageReport { snapshot: Snapshot; console: string[]; failed: string[]; screenshot?: string; }

function candidates(): string[] {
  const env = process.env;
  if (process.platform === 'win32') {
    const roots = [env['PROGRAMFILES'], env['PROGRAMFILES(X86)'], env['LOCALAPPDATA']].filter(Boolean) as string[];
    return roots.flatMap((r) => [
      path.join(r, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(r, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      path.join(r, 'Chromium', 'Application', 'chrome.exe'),
    ]);
  }
  if (process.platform === 'darwin') {
    return ['Google Chrome', 'Chromium', 'Microsoft Edge', 'Brave Browser'].map((n) => `/Applications/${n}.app/Contents/MacOS/${n}`);
  }
  return ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'microsoft-edge-stable', 'brave-browser', '/snap/bin/chromium'];
}

async function findBrowser(custom?: string): Promise<string | null> {
  if (custom && fs.existsSync(custom)) return custom;
  for (const c of candidates()) {
    if (path.isAbsolute(c)) { if (fs.existsSync(c)) return c; continue; }
    const found = await new Promise<string | null>((resolve) => execFile('which', [c], (err, out) => resolve(err ? null : String(out).trim() || null)));
    if (found) return found;
  }
  return null;
}

// Runs in the page: numbers the things you can click or type into, and returns readable text.
const SNAPSHOT_JS = `(() => {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const sel = 'a[href],button,input:not([type=hidden]),select,textarea,[role=button],[role=link],[role=tab],[role=checkbox],[role=menuitem],[contenteditable=true],[onclick]';
  const els = []; let i = 0;
  document.querySelectorAll('[data-dm]').forEach((e) => e.removeAttribute('data-dm'));
  for (const el of document.querySelectorAll(sel)) {
    if (!vis(el) || els.length >= 80) continue;
    i++; el.setAttribute('data-dm', String(i));
    const label = (el.getAttribute('aria-label') || el.innerText || el.value || el.placeholder || el.title || el.name || el.getAttribute('href') || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
    const tag = el.tagName.toLowerCase() + (el.type && el.tagName === 'INPUT' ? '[' + el.type + ']' : '');
    els.push({ i, tag, label });
  }
  const text = (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, 4000);
  return { title: document.title, url: location.href, text, elements: els };
})()`;

const FIND_JS = (target: string) => `(() => {
  const t = ${JSON.stringify(target)};
  let el = /^\\d+$/.test(t) ? document.querySelector('[data-dm="' + t + '"]') : null;
  if (!el) { try { el = document.querySelector(t); } catch (e) {} }
  if (!el) {
    const low = t.toLowerCase();
    const all = [...document.querySelectorAll('[data-dm]'), ...document.querySelectorAll('button,a,label,[role=button],input,textarea')];
    el = all.find((e) => ((e.getAttribute('aria-label') || e.innerText || e.value || e.placeholder || '') + '').trim().toLowerCase() === low)
      || all.find((e) => ((e.getAttribute('aria-label') || e.innerText || e.value || e.placeholder || '') + '').toLowerCase().includes(low));
  }
  if (!el) return null;
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, tag: el.tagName.toLowerCase() };
})()`;

export class BrowserSession {
  private proc: ChildProcess | null = null;
  private ws: WebSocket | null = null;
  private session = '';
  private seq = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private listeners: Array<(method: string, params: any) => void> = [];
  private consoleLines: string[] = [];
  private failed: string[] = [];
  private inflight = new Set<string>();
  private profileDir = '';

  private stderr = '';

  constructor(private readonly opts: { headless: boolean; browserPath?: string }) {}

  /** Starts the browser and waits for its control port (up to 20 s). Returns the websocket URL, or '' if it didn't start. */
  private async launch(exe: string, args: string[]): Promise<string> {
    this.stderr = '';
    const portFile = path.join(this.profileDir, 'DevToolsActivePort');
    try { fs.rmSync(portFile, { force: true }); } catch { /* ignore */ }
    const proc = spawn(exe, args, { stdio: ['ignore', 'ignore', 'pipe'], detached: false });
    this.proc = proc;
    let exited = false;
    proc.stderr?.on('data', (d) => { this.stderr = (this.stderr + String(d)).slice(-4000); });
    proc.on('exit', () => { exited = true; });
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 100));
      if (fs.existsSync(portFile)) {
        const [port, p] = fs.readFileSync(portFile, 'utf8').split('\n');
        if (port && p) return `ws://127.0.0.1:${port.trim()}${p.trim()}`;
      }
      if (exited) break;
    }
    try { proc.kill(); } catch { /* ignore */ }
    if (this.proc === proc) this.proc = null;
    return '';
  }

  get open() { return !!this.ws; }

  private async start() {
    const exe = await findBrowser(this.opts.browserPath);
    if (!exe) throw new Error('No Chrome, Edge, Chromium or Brave was found on this computer. Install one, or set devmind.browser.path.');
    this.profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devmind-browser-'));
    const args = [
      `--remote-debugging-port=0`, `--user-data-dir=${this.profileDir}`, '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--disable-sync', '--window-size=1280,800', 'about:blank',
    ];
    if (this.opts.headless) args.unshift('--headless=new', '--hide-scrollbars', '--mute-audio');
    if (process.platform === 'linux' && process.getuid?.() === 0) args.unshift('--no-sandbox');
    let wsUrl = await this.launch(exe, args);
    // Some Linux setups (for example Ubuntu 24 with restricted user namespaces) block Chrome's sandbox.
    // For testing the user's own app, retry without it rather than failing.
    if (!wsUrl && process.platform === 'linux' && /sandbox|namespace|zygote/i.test(this.stderr) && !args.includes('--no-sandbox')) {
      wsUrl = await this.launch(exe, ['--no-sandbox', ...args]);
    }
    if (!wsUrl) {
      const why = this.stderr.trim().split('\n').filter((l) => /error|fatal|cannot|failed|denied/i.test(l)).pop() || this.stderr.trim().split('\n').pop() || '';
      this.close();
      throw new Error(`The browser (${path.basename(exe)}) didn't start.${why ? ' It said: ' + why.slice(0, 200) : ''} Set devmind.browser.path to another Chrome, Edge or Chromium if this keeps happening.`);
    }

    const running = this.proc;
    running?.on('exit', () => { if (this.proc === running) this.cleanup(); });
    this.ws = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
    await new Promise<void>((resolve, reject) => { this.ws!.once('open', () => resolve()); this.ws!.once('error', reject); });
    this.ws.on('message', (data) => this.onMessage(String(data)));
    this.ws.on('close', () => this.cleanup());

    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' }, false);
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true }, false);
    this.session = sessionId;
    for (const d of ['Page', 'Runtime', 'Network', 'Log']) await this.send(`${d}.enable`);
    if (this.opts.headless) await this.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    this.listeners.push((method, p) => {
      if (method === 'Runtime.consoleAPICalled' && (p.type === 'error' || p.type === 'warning' || p.type === 'assert')) {
        this.log(`${p.type}: ${(p.args || []).map((a: any) => a.value ?? a.description ?? '').join(' ')}`);
      } else if (method === 'Runtime.exceptionThrown') {
        const d = p.exceptionDetails || {};
        this.log(`uncaught: ${d.exception?.description?.split('\n')[0] || d.text || 'error'}${d.url ? ` (${d.url}:${d.lineNumber})` : ''}`);
      } else if (method === 'Log.entryAdded' && p.entry?.level === 'error') {
        this.log(`error: ${p.entry.text}${p.entry.url ? ` (${p.entry.url})` : ''}`);
      } else if (method === 'Network.requestWillBeSent') {
        this.inflight.add(p.requestId);
      } else if (method === 'Network.loadingFinished') {
        this.inflight.delete(p.requestId);
      } else if (method === 'Network.loadingFailed') {
        this.inflight.delete(p.requestId);
        if (!p.canceled) this.failed.push(`${p.errorText} ${p.type || ''}`.trim());
      } else if (method === 'Network.responseReceived' && p.response?.status >= 400 && !/favicon\.ico/.test(p.response.url)) {
        this.failed.push(`${p.response.status} ${p.response.url}`.slice(0, 300));
      }
    });
  }

  private log(line: string) { if (/favicon\.ico/.test(line)) return; if (this.consoleLines.length < 60) this.consoleLines.push(line.slice(0, 400)); }

  private onMessage(raw: string) {
    let m: any; try { m = JSON.parse(raw); } catch { return; }
    if (m.id && this.pending.has(m.id)) {
      const p = this.pending.get(m.id)!; this.pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message || 'Browser error')); else p.resolve(m.result || {});
    } else if (m.method) {
      for (const l of this.listeners) l(m.method, m.params || {});
    }
  }

  private send(method: string, params: any = {}, inSession = true): Promise<any> {
    if (!this.ws) return Promise.reject(new Error('The browser is not open.'));
    const id = ++this.seq;
    const msg: any = { id, method, params };
    if (inSession && this.session) msg.sessionId = this.session;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`Browser did not answer ${method} in time.`)); } }, 30_000);
      this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.ws!.send(JSON.stringify(msg));
    });
  }

  private waitEvent(name: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => { clearTimeout(t); this.listeners = this.listeners.filter((l) => l !== fn); resolve(); };
      const fn = (m: string) => { if (m === name) done(); };
      const t = setTimeout(done, ms);
      this.listeners.push(fn);
    });
  }

  /** Waits until no requests have been in flight for a moment (or gives up after a few seconds). */
  private async settle(maxMs = 5000) {
    const start = Date.now(); let quietSince = Date.now();
    while (Date.now() - start < maxMs) {
      await new Promise((r) => setTimeout(r, 100));
      if (this.inflight.size > 0) quietSince = Date.now();
      else if (Date.now() - quietSince > 500) return;
    }
  }

  private async report(withShot: boolean): Promise<PageReport> {
    const r = await this.send('Runtime.evaluate', { expression: SNAPSHOT_JS, returnByValue: true });
    const snapshot: Snapshot = r.result?.value || { title: '', url: '', text: '', elements: [] };
    let screenshot: string | undefined;
    if (withShot) {
      const shot = await this.send('Page.captureScreenshot', { format: 'jpeg', quality: 70 });
      screenshot = `data:image/jpeg;base64,${shot.data}`;
    }
    const out = { snapshot, console: [...this.consoleLines], failed: [...new Set(this.failed)].slice(0, 30), screenshot };
    this.consoleLines = []; this.failed = [];
    return out;
  }

  async goto(url: string): Promise<PageReport> {
    if (!this.ws) await this.start();
    this.consoleLines = []; this.failed = []; this.inflight.clear();
    const loaded = this.waitEvent('Page.loadEventFired', 20_000);
    const nav = await this.send('Page.navigate', { url });
    if (nav.errorText) throw new Error(`Couldn't open ${url}: ${nav.errorText}. Is the app running?`);
    await loaded; await this.settle();
    return this.report(true);
  }

  async click(target: string): Promise<PageReport> {
    const pos = await this.find(target);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await this.send('Input.dispatchMouseEvent', { type, x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
    }
    await new Promise((r) => setTimeout(r, 250)); await this.settle(4000);
    return this.report(true);
  }

  async type(target: string, text: string, submit: boolean): Promise<PageReport> {
    const pos = await this.find(target);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await this.send('Input.dispatchMouseEvent', { type, x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
    }
    await this.send('Runtime.evaluate', { expression: `(() => { const e = document.activeElement; if (e && 'select' in e) e.select(); })()` });
    await this.send('Input.insertText', { text });
    if (submit) {
      await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
      await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    }
    await new Promise((r) => setTimeout(r, 250)); await this.settle(4000);
    return this.report(true);
  }

  async look(): Promise<PageReport> {
    if (!this.ws) throw new Error('No page is open yet. Use browser_open first.');
    return this.report(true);
  }

  private async find(target: string): Promise<{ x: number; y: number }> {
    if (!this.ws) throw new Error('No page is open yet. Use browser_open first.');
    const r = await this.send('Runtime.evaluate', { expression: FIND_JS(String(target)), returnByValue: true });
    const v = r.result?.value;
    if (!v) throw new Error(`Couldn't find "${target}" on the page. Use an element number from the last snapshot, visible text, or a CSS selector.`);
    return v;
  }

  // ── Live view for the DevMind Browser tab ──────────────────────────
  private frameHandler: ((jpegB64: string, w: number, h: number) => void) | null = null;
  private screencasting = false;

  /** Streams the page as JPEG frames (only while a viewer is attached). */
  async startScreencast(onFrame: (jpegB64: string, w: number, h: number) => void) {
    this.frameHandler = onFrame;
    if (!this.ws || this.screencasting) return;
    this.screencasting = true;
    this.listeners.push((method, p) => {
      if (method !== 'Page.screencastFrame') return;
      this.send('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => undefined);
      this.frameHandler?.(p.data, p.metadata?.deviceWidth || 1280, p.metadata?.deviceHeight || 800);
    });
    await this.send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: 1600, maxHeight: 1000, everyNthFrame: 1 });
  }

  async stopScreencast() {
    this.frameHandler = null;
    if (this.ws && this.screencasting) { this.screencasting = false; await this.send('Page.stopScreencast').catch(() => undefined); }
  }

  /** Mouse and keyboard from the person watching, in page pixels. */
  async input(ev: { kind: 'mouse'; type: 'mousePressed' | 'mouseReleased' | 'mouseMoved'; x: number; y: number; button?: string; clickCount?: number }
    | { kind: 'wheel'; x: number; y: number; dx: number; dy: number }
    | { kind: 'key'; type: 'keyDown' | 'keyUp'; key: string; code: string; text?: string; keyCode?: number; modifiers?: number }
    | { kind: 'text'; text: string }) {
    if (!this.ws) return;
    if (ev.kind === 'mouse') await this.send('Input.dispatchMouseEvent', { type: ev.type, x: ev.x, y: ev.y, button: ev.button || (ev.type === 'mouseMoved' ? 'none' : 'left'), clickCount: ev.clickCount || (ev.type === 'mouseMoved' ? 0 : 1) });
    else if (ev.kind === 'wheel') await this.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: ev.x, y: ev.y, deltaX: ev.dx, deltaY: ev.dy });
    else if (ev.kind === 'text') await this.send('Input.insertText', { text: ev.text });
    else await this.send('Input.dispatchKeyEvent', { type: ev.type, key: ev.key, code: ev.code, text: ev.text, windowsVirtualKeyCode: ev.keyCode, nativeVirtualKeyCode: ev.keyCode, modifiers: ev.modifiers || 0 });
  }

  /** Makes the page the same size as the tab showing it. */
  async setViewport(width: number, height: number) {
    if (!this.ws) return;
    const w = Math.max(360, Math.min(2560, Math.round(width))), h = Math.max(300, Math.min(1600, Math.round(height)));
    await this.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
  }

  async back() { if (this.ws) await this.send('Runtime.evaluate', { expression: 'history.back()' }); }
  async reload() { if (this.ws) await this.send('Page.reload', {}); }
  async currentUrl(): Promise<string> {
    if (!this.ws) return '';
    const r = await this.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }).catch(() => null);
    return r?.result?.value || '';
  }
  /** Console problems seen since the last agent report, without clearing them. */
  problemCount() { return this.consoleLines.length + this.failed.length; }

  close() {
    try { this.ws?.close(); } catch { /* ignore */ }
    try { this.proc?.kill(); } catch { /* ignore */ }
    this.cleanup();
  }

  private cleanup() {
    this.ws = null; this.session = '';
    for (const p of this.pending.values()) p.reject(new Error('The browser closed.'));
    this.pending.clear();
    if (this.profileDir) { const d = this.profileDir; this.profileDir = ''; setTimeout(() => fs.rm(d, { recursive: true, force: true }, () => undefined), 1500); }
    this.proc = null;
  }
}

/** Turns a page report into the text the agent reads. */
export function describeReport(r: PageReport): string {
  const s = r.snapshot;
  const lines = [`Page: ${s.title || '(no title)'} — ${s.url}`];
  lines.push(r.console.length ? `Console problems (${r.console.length}):\n${r.console.map((l) => '  ' + l).join('\n')}` : 'Console: no errors.');
  lines.push(r.failed.length ? `Failed requests (${r.failed.length}):\n${r.failed.map((l) => '  ' + l).join('\n')}` : 'Network: no failed requests.');
  if (s.elements.length) lines.push(`Interactive elements (use the number with browser_click / browser_type):\n${s.elements.map((e) => `  [${e.i}] ${e.tag} "${e.label}"`).join('\n')}`);
  lines.push(`Visible text:\n${s.text || '(empty page)'}`);
  if (r.screenshot) lines.push('A screenshot of the page is attached.');
  return lines.join('\n\n');
}
