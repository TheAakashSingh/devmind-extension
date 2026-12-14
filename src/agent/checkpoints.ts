import * as vscode from 'vscode';
import { readText } from './changeTracker';

// A checkpoint is taken before every agent request. It records the content each file
// had the first time the agent touched it after that point, so "Restore" can put the
// whole workspace back exactly as it was when that message was sent (Cursor-style).

export interface CheckpointMeta {
  id: string;
  label: string;
  createdAt: number;
  sessionId: string;
  msgIndex: number;     // chat messages length before this request
  agentIndex: number;   // agent history length before this request
  files: string[];
}

interface Snapshot { rel: string; path: string; content: string | null; }

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8');

export class Checkpoints {
  private metas: CheckpointMeta[] = [];
  private current?: CheckpointMeta;
  private snaps = new Map<string, Map<string, Snapshot>>();
  private readonly metaKey = 'devmind.checkpoints.v1';

  constructor(private readonly ctx: vscode.ExtensionContext) {
    this.metas = ctx.workspaceState.get<CheckpointMeta[]>(this.metaKey, []);
  }

  private dir(): vscode.Uri | undefined {
    const base = this.ctx.storageUri || this.ctx.globalStorageUri;
    return base ? vscode.Uri.joinPath(base, 'checkpoints') : undefined;
  }

  private async persist(meta: CheckpointMeta) {
    void this.ctx.workspaceState.update(this.metaKey, this.metas.slice(-60));
    const dir = this.dir();
    const snaps = this.snaps.get(meta.id);
    if (!dir || !snaps) return;
    await vscode.workspace.fs.createDirectory(dir);
    await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(dir, `${meta.id}.json`), enc.encode(JSON.stringify([...snaps.values()])));
  }

  private async load(id: string): Promise<Map<string, Snapshot>> {
    if (this.snaps.has(id)) return this.snaps.get(id)!;
    const map = new Map<string, Snapshot>();
    const dir = this.dir();
    if (dir) {
      try {
        const list = JSON.parse(dec.decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(dir, `${id}.json`)))) as Snapshot[];
        list.forEach((s) => map.set(s.rel, s));
      } catch { /* no snapshot file: checkpoint touched nothing */ }
    }
    this.snaps.set(id, map);
    return map;
  }

  begin(sessionId: string, label: string, msgIndex: number, agentIndex: number): CheckpointMeta {
    const meta: CheckpointMeta = {
      id: `cp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      label: label.slice(0, 2000), createdAt: Date.now(), sessionId, msgIndex, agentIndex, files: [],
    };
    this.metas.push(meta);
    this.snaps.set(meta.id, new Map());
    this.current = meta;
    void this.ctx.workspaceState.update(this.metaKey, this.metas.slice(-60));
    this.prune();
    return meta;
  }

  end() {
    const cur = this.current;
    this.current = undefined;
    if (cur) void this.persist(cur);
  }

  /** Called before the agent changes a file. */
  async beforeWrite(uri: vscode.Uri, rel: string) {
    const cur = this.current;
    if (!cur) return;
    const map = this.snaps.get(cur.id)!;
    if (map.has(rel)) return;
    map.set(rel, { rel, path: uri.fsPath, content: await readText(uri) });
    cur.files.push(rel);
  }

  forSession(sessionId: string): CheckpointMeta[] {
    return this.metas.filter((m) => m.sessionId === sessionId);
  }

  get(id: string) { return this.metas.find((m) => m.id === id); }

  /** Restores every file changed at or after checkpoint `id` and drops those checkpoints. */
  async restore(id: string): Promise<{ meta: CheckpointMeta; restored: string[] } | null> {
    const meta = this.get(id);
    if (!meta) return null;
    const later = this.metas.filter((m) => m.sessionId === meta.sessionId && m.createdAt >= meta.createdAt)
      .sort((a, b) => a.createdAt - b.createdAt);
    // For each file, the right content is the snapshot from the earliest checkpoint that touched it.
    const target = new Map<string, Snapshot>();
    for (const m of later) {
      const snaps = await this.load(m.id);
      for (const s of snaps.values()) if (!target.has(s.rel)) target.set(s.rel, s);
    }
    for (const s of target.values()) {
      const uri = vscode.Uri.file(s.path);
      if (s.content === null) {
        try { await vscode.workspace.fs.delete(uri, { useTrash: false }); } catch { /* already gone */ }
      } else {
        const open = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === uri.fsPath);
        if (open) {
          const edit = new vscode.WorkspaceEdit();
          edit.replace(uri, new vscode.Range(0, 0, open.lineCount, 0), s.content);
          await vscode.workspace.applyEdit(edit);
          await open.save();
        } else {
          await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, '..'));
          await vscode.workspace.fs.writeFile(uri, enc.encode(s.content));
        }
      }
    }
    const dropped = new Set(later.map((m) => m.id));
    this.metas = this.metas.filter((m) => !dropped.has(m.id));
    for (const m of later) await this.deleteFile(m.id);
    void this.ctx.workspaceState.update(this.metaKey, this.metas);
    return { meta, restored: [...target.keys()] };
  }

  async clearSession(sessionId: string) {
    const gone = this.metas.filter((m) => m.sessionId === sessionId);
    this.metas = this.metas.filter((m) => m.sessionId !== sessionId);
    for (const m of gone) await this.deleteFile(m.id);
    void this.ctx.workspaceState.update(this.metaKey, this.metas);
  }

  private async deleteFile(id: string) {
    this.snaps.delete(id);
    const dir = this.dir();
    if (dir) { try { await vscode.workspace.fs.delete(vscode.Uri.joinPath(dir, `${id}.json`)); } catch { /* none */ } }
  }

  private prune() {
    if (this.metas.length <= 60) return;
    const old = this.metas.slice(0, this.metas.length - 60);
    this.metas = this.metas.slice(-60);
    old.forEach((m) => void this.deleteFile(m.id));
  }
}
