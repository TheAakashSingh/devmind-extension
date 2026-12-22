import * as vscode from 'vscode';
import { BrowserSession } from './browser';

// "DevMind Browser": an editor tab showing the browser the agent drives, live.
// Frames come from the browser's screencast; your clicks, scrolling and typing are sent back,
// so you can use it like a normal tab while the agent works in it too.

export class BrowserPanel {
  private panel: vscode.WebviewPanel | null = null;
  private session: BrowserSession | null = null;
  private urlTimer: NodeJS.Timeout | null = null;
  private size: { w: number; h: number } | null = null;

  constructor(private readonly getSession: () => BrowserSession, private readonly onClosedByUser: () => void) {}

  get visible() { return !!this.panel; }

  async show(session: BrowserSession, preserveFocus = true) {
    this.session = session;
    if (!this.panel) {
      this.panel = vscode.window.createWebviewPanel('devmind.browser', 'DevMind Browser', { viewColumn: vscode.ViewColumn.Beside, preserveFocus }, { enableScripts: true, retainContextWhenHidden: true });
      this.panel.iconPath = new vscode.ThemeIcon('globe');
      this.panel.webview.html = browserPanelHtml(this.panel.webview.cspSource);
      this.panel.webview.onDidReceiveMessage((m) => this.onMessage(m));
      this.panel.onDidDispose(() => {
        this.panel = null;
        if (this.urlTimer) { clearInterval(this.urlTimer); this.urlTimer = null; }
        void this.session?.stopScreencast();
        this.onClosedByUser();
      });
      this.urlTimer = setInterval(() => void this.pushStatus(), 1000);
    } else if (!preserveFocus) this.panel.reveal(undefined, false);
    if (this.size) await session.setViewport(this.size.w, this.size.h);
    await session.startScreencast((data, w, h) => this.panel?.webview.postMessage({ type: 'frame', data, w, h }));
    await this.pushStatus();
  }

  /** Shows what the agent is doing on top of the page, or clears it. */
  activity(text: string | null) { this.panel?.webview.postMessage({ type: 'activity', text }); }

  private async pushStatus() {
    if (!this.panel || !this.session) return;
    this.panel.webview.postMessage({ type: 'status', url: await this.session.currentUrl(), problems: this.session.problemCount(), open: this.session.open });
  }

  private async onMessage(m: any) {
    const s = this.session;
    try {
      if (m.type === 'resize') {
        this.size = { w: Number(m.w) || 1280, h: Number(m.h) || 800 };
        if (s?.open) await s.setViewport(this.size.w, this.size.h);
        return;
      }
      if (m.type === 'navigate') {
        let url = String(m.url || '').trim();
        if (!url) return;
        if (!/^[a-z]+:\/\//i.test(url)) url = (/^(localhost|127\.|\d+\.\d+\.\d+\.\d+)(:\d+)?/.test(url) ? 'http://' : 'https://') + url;
        const sess = s?.open ? s : this.getSession();
        await sess.goto(url);
        if (this.size) await sess.setViewport(this.size.w, this.size.h);
        await this.show(sess);
      } else if (!s?.open) {
        return;
      } else if (m.type === 'back') await s.back();
      else if (m.type === 'reload') await s.reload();
      else if (m.type === 'input') await s.input(m.ev);
      else if (m.type === 'external') { const u = await s.currentUrl(); if (/^https?:/.test(u)) void vscode.env.openExternal(vscode.Uri.parse(u)); }
    } catch (e: any) {
      this.panel?.webview.postMessage({ type: 'error', text: String(e?.message || e) });
    }
  }

  dispose() { this.panel?.dispose(); }
}

export function browserPanelHtml(csp: string): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: ${csp}; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
<style>
  html,body{margin:0;height:100%;background:var(--vscode-editor-background);color:var(--vscode-foreground);font:13px var(--vscode-font-family);overflow:hidden}
  .bar{display:flex;align-items:center;gap:4px;height:36px;padding:0 6px;border-bottom:1px solid var(--vscode-panel-border,#333);background:var(--vscode-sideBar-background)}
  .bar button{width:28px;height:26px;border:0;border-radius:6px;background:transparent;color:var(--vscode-foreground);cursor:pointer;display:grid;place-items:center;flex:none}
  .bar button:hover{background:var(--vscode-toolbar-hoverBackground,#ffffff14)}
  .bar svg{width:15px;height:15px}
  #url{flex:1;min-width:0;height:24px;padding:0 10px;border-radius:12px;border:1px solid var(--vscode-input-border,transparent);background:var(--vscode-input-background);color:var(--vscode-input-foreground);font:12px var(--vscode-editor-font-family,monospace);outline:none}
  #url:focus{border-color:var(--vscode-focusBorder)}
  #probs{font-size:11px;padding:2px 8px;border-radius:999px;background:#f0475b22;color:#f0475b;white-space:nowrap;display:none}
  .stage{position:absolute;top:37px;left:0;right:0;bottom:0;display:grid;place-items:center;overflow:hidden;outline:none}
  #view{max-width:100%;max-height:100%;display:none;cursor:default;user-select:none;-webkit-user-drag:none;box-shadow:0 0 0 1px var(--vscode-panel-border,#333)}
  .empty{text-align:center;color:var(--vscode-descriptionForeground);max-width:320px;line-height:1.5}
  .empty b{display:block;color:var(--vscode-foreground);font-size:14px;margin-bottom:6px}
  #act{position:absolute;left:50%;bottom:14px;transform:translateX(-50%);padding:6px 12px 6px 10px;border-radius:999px;background:#4b8cf7;color:#fff;font-size:12px;display:none;align-items:center;gap:8px;box-shadow:0 6px 20px rgba(0,0,0,.35)}
  #act i{width:7px;height:7px;border-radius:50%;background:#fff;animation:p 1s infinite}
  @keyframes p{50%{opacity:.3}}
  #err{position:absolute;top:44px;left:50%;transform:translateX(-50%);padding:6px 12px;border-radius:8px;background:var(--vscode-inputValidation-errorBackground,#5a1d1d);border:1px solid var(--vscode-inputValidation-errorBorder,#be1100);font-size:12px;display:none;max-width:80%}
</style></head><body>
<div class="bar">
  <button id="back" title="Back"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M15 18l-6-6 6-6"/></svg></button>
  <button id="reload" title="Reload"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/></svg></button>
  <input id="url" spellcheck="false" placeholder="Type a URL, e.g. localhost:5173, and press Enter">
  <span id="probs" title="Console errors and failed requests the agent will see"></span>
  <button id="ext" title="Open in your browser"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M14 4h6v6"/><path d="M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg></button>
</div>
<div class="stage" id="stage" tabindex="0">
  <div class="empty" id="empty"><b>DevMind Browser</b>The agent opens your app here when it tests UI changes. You can also type a URL above and use it yourself.</div>
  <img id="view" alt="">
</div>
<div id="act"><i></i><span id="actt"></span></div>
<div id="err"></div>
<script>
  const vscode = acquireVsCodeApi();
  const view = document.getElementById('view'), stage = document.getElementById('stage'), url = document.getElementById('url');
  let fw = 1280, fh = 800, editingUrl = false, errT = null;
  const post = (m) => vscode.postMessage(m);
  let rzT = null;
  new ResizeObserver(() => { clearTimeout(rzT); rzT = setTimeout(() => post({ type: 'resize', w: stage.clientWidth, h: stage.clientHeight }), 200); }).observe(stage);
  document.getElementById('back').onclick = () => post({ type: 'back' });
  document.getElementById('reload').onclick = () => post({ type: 'reload' });
  document.getElementById('ext').onclick = () => post({ type: 'external' });
  url.addEventListener('focus', () => { editingUrl = true; url.select(); });
  url.addEventListener('blur', () => { editingUrl = false; });
  url.addEventListener('keydown', (e) => { if (e.key === 'Enter') { post({ type: 'navigate', url: url.value }); url.blur(); stage.focus(); } });
  window.addEventListener('message', (e) => {
    const m = e.data;
    if (m.type === 'frame') { fw = m.w; fh = m.h; view.src = 'data:image/jpeg;base64,' + m.data; view.style.display = 'block'; document.getElementById('empty').style.display = 'none'; }
    if (m.type === 'status') {
      if (!editingUrl && m.url && m.url !== 'about:blank') url.value = m.url;
      const p = document.getElementById('probs'); p.style.display = m.problems ? 'inline' : 'none'; p.textContent = m.problems + ' problem' + (m.problems > 1 ? 's' : '');
    }
    if (m.type === 'activity') { const a = document.getElementById('act'); a.style.display = m.text ? 'flex' : 'none'; document.getElementById('actt').textContent = m.text || ''; }
    if (m.type === 'error') { const el = document.getElementById('err'); el.textContent = m.text; el.style.display = 'block'; clearTimeout(errT); errT = setTimeout(() => el.style.display = 'none', 6000); }
  });
  // Page coordinates from a point on the picture.
  const pt = (e) => { const r = view.getBoundingClientRect(); return { x: Math.round((e.clientX - r.left) * fw / r.width), y: Math.round((e.clientY - r.top) * fh / r.height) }; };
  const btn = (b) => b === 2 ? 'right' : b === 1 ? 'middle' : 'left';
  let lastMove = 0;
  view.addEventListener('mousedown', (e) => { e.preventDefault(); stage.focus(); post({ type: 'input', ev: { kind: 'mouse', type: 'mousePressed', ...pt(e), button: btn(e.button), clickCount: e.detail || 1 } }); });
  view.addEventListener('mouseup', (e) => post({ type: 'input', ev: { kind: 'mouse', type: 'mouseReleased', ...pt(e), button: btn(e.button), clickCount: e.detail || 1 } }));
  view.addEventListener('mousemove', (e) => { const t = Date.now(); if (t - lastMove < 50) return; lastMove = t; post({ type: 'input', ev: { kind: 'mouse', type: 'mouseMoved', ...pt(e) } }); });
  view.addEventListener('contextmenu', (e) => e.preventDefault());
  stage.addEventListener('wheel', (e) => { e.preventDefault(); post({ type: 'input', ev: { kind: 'wheel', ...pt(e), dx: e.deltaX, dy: e.deltaY } }); }, { passive: false });
  const KEYCODES = { Backspace: 8, Tab: 9, Enter: 13, Escape: 27, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46, Home: 36, End: 35, PageUp: 33, PageDown: 34 };
  stage.addEventListener('keydown', (e) => {
    const mods = (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) { e.preventDefault(); post({ type: 'input', ev: { kind: 'text', text: e.key } }); return; }
    if (KEYCODES[e.key] || e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const kc = KEYCODES[e.key] || (e.key.length === 1 ? e.key.toUpperCase().charCodeAt(0) : 0);
      post({ type: 'input', ev: { kind: 'key', type: 'keyDown', key: e.key, code: e.code, keyCode: kc, modifiers: mods, text: e.key === 'Enter' ? '\\r' : undefined } });
      post({ type: 'input', ev: { kind: 'key', type: 'keyUp', key: e.key, code: e.code, keyCode: kc, modifiers: mods } });
    }
  });
</script></body></html>`;
}
