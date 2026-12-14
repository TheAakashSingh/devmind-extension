import * as vscode from 'vscode';

// Tracks every file the agent touches so the user can review (diff), keep or undo
// each change, Cursor-style. Edits land on disk immediately so builds and tests
// see them; "Undo" restores the exact original (or deletes a file the agent created).

export const ORIGINAL_SCHEME = 'devmind-original';

export type ChangeStatus = 'created' | 'modified' | 'deleted';
export interface ChangeSummary { path: string; status: ChangeStatus; added: number; removed: number; }

interface Tracked { uri: vscode.Uri; rel: string; original: string | null; }

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8');

export async function readText(uri: vscode.Uri): Promise<string | null> {
  const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
  if (open) return open.getText();
  try {
    return dec.decode(await vscode.workspace.fs.readFile(uri));
  } catch {
    return null;
  }
}

async function writeText(uri: vscode.Uri, content: string) {
  const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
  if (open && !open.isClosed) {
    const edit = new vscode.WorkspaceEdit();
    edit.replace(uri, new vscode.Range(0, 0, open.lineCount, 0), content);
    await vscode.workspace.applyEdit(edit);
    await open.save();
    return;
  }
  const parent = vscode.Uri.joinPath(uri, '..');
  await vscode.workspace.fs.createDirectory(parent);
  await vscode.workspace.fs.writeFile(uri, enc.encode(content));
}

async function deleteFile(uri: vscode.Uri) {
  try { await vscode.workspace.fs.delete(uri, { useTrash: false }); } catch { /* already gone */ }
}

export class ChangeTracker implements vscode.TextDocumentContentProvider {
  private tracked = new Map<string, Tracked>();
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;
  private readonly changeListeners: Array<() => void> = [];
  private beforeWriteHook?: (uri: vscode.Uri, rel: string) => Promise<void>;

  setBeforeWrite(fn: (uri: vscode.Uri, rel: string) => Promise<void>) { this.beforeWriteHook = fn; }

  isTracked(uri: vscode.Uri) { return !!this.relFor(uri); }
  relFor(uri: vscode.Uri): string | undefined {
    for (const t of this.tracked.values()) if (t.uri.fsPath === uri.fsPath) return t.rel;
    return undefined;
  }
  /** Original content for a tracked file (null = file was created), undefined if not tracked. */
  originalFor(uri: vscode.Uri): string | null | undefined {
    for (const t of this.tracked.values()) if (t.uri.fsPath === uri.fsPath) return t.original;
    return undefined;
  }

  constructor(private readonly root: () => vscode.Uri | undefined) {}

  onChanged(fn: () => void) { this.changeListeners.push(fn); }
  private fire() { this.changeListeners.forEach((f) => f()); }

  provideTextDocumentContent(uri: vscode.Uri): string {
    const rel = decodeURIComponent(uri.query);
    return this.tracked.get(rel)?.original ?? '';
  }

  private async remember(uri: vscode.Uri, rel: string) {
    if (this.tracked.has(rel)) return;
    this.tracked.set(rel, { uri, rel, original: await readText(uri) });
  }

  async write(uri: vscode.Uri, rel: string, content: string) {
    await this.beforeWriteHook?.(uri, rel);
    await this.remember(uri, rel);
    await writeText(uri, content);
    this.fire();
  }

  async remove(uri: vscode.Uri, rel: string) {
    await this.beforeWriteHook?.(uri, rel);
    await this.remember(uri, rel);
    await deleteFile(uri);
    this.fire();
  }

  hasPending() { return this.tracked.size > 0; }

  async summary(): Promise<ChangeSummary[]> {
    const out: ChangeSummary[] = [];
    for (const t of this.tracked.values()) {
      const now = await readText(t.uri);
      if (now === t.original) continue;
      const status: ChangeStatus = t.original === null ? 'created' : now === null ? 'deleted' : 'modified';
      const { added, removed } = lineDelta(t.original ?? '', now ?? '');
      out.push({ path: t.rel, status, added, removed });
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  async showDiff(rel: string) {
    const t = this.tracked.get(rel);
    if (!t) return;
    const left = vscode.Uri.from({ scheme: ORIGINAL_SCHEME, path: '/' + rel, query: encodeURIComponent(rel) });
    const exists = (await readText(t.uri)) !== null;
    const right = exists ? t.uri : vscode.Uri.from({ scheme: ORIGINAL_SCHEME, path: '/(deleted) ' + rel, query: '' });
    const label = t.original === null ? 'new file' : exists ? 'DevMind changes' : 'deleted';
    await vscode.commands.executeCommand('vscode.diff', left, right, `${rel} (${label})`, { preview: true });
  }

  /** Re-checks tracked files after an external restore; drops ones back at their original. */
  async resync() {
    for (const t of [...this.tracked.values()]) if ((await readText(t.uri)) === t.original) this.tracked.delete(t.rel);
    this.fire();
  }

  keep(rel?: string) {
    if (rel) this.tracked.delete(rel); else this.tracked.clear();
    this.fire();
  }

  async undo(rel?: string) {
    const items = rel ? [this.tracked.get(rel)].filter(Boolean) as Tracked[] : [...this.tracked.values()];
    for (const t of items) {
      if (t.original === null) await deleteFile(t.uri);
      else await writeText(t.uri, t.original);
      this.tracked.delete(t.rel);
    }
    this.fire();
  }
}

// Line-level add/remove counts via LCS on line hashes (bounded for very large files).
export function lineDelta(a: string, b: string): { added: number; removed: number } {
  const split = (t: string) => { const l = t ? t.split('\n') : []; if (l.length && l[l.length - 1] === '') l.pop(); return l; };
  const x = split(a);
  const y = split(b);
  let s = 0;
  while (s < x.length && s < y.length && x[s] === y[s]) s++;
  let ex = x.length, ey = y.length;
  while (ex > s && ey > s && x[ex - 1] === y[ey - 1]) { ex--; ey--; }
  const xs = x.slice(s, ex), ys = y.slice(s, ey);
  if (xs.length * ys.length > 4_000_000) return { added: ys.length, removed: xs.length };
  const prev = new Array(ys.length + 1).fill(0);
  for (let i = 1; i <= xs.length; i++) {
    let diag = 0;
    for (let j = 1; j <= ys.length; j++) {
      const tmp = prev[j];
      prev[j] = xs[i - 1] === ys[j - 1] ? diag + 1 : Math.max(prev[j], prev[j - 1]);
      diag = tmp;
    }
  }
  const common = prev[ys.length];
  return { added: ys.length - common, removed: xs.length - common };
}
