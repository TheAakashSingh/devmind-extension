import * as vscode from 'vscode';

// Local memory, like Cursor's rules + memories. Nothing here leaves the machine except
// as context on the user's own agent requests.
//  - Project rules: .devmind/rules.md, AGENTS.md, .cursorrules (read from the workspace)
//  - Memories: short facts the agent saves with the `remember` tool, per project or global

export interface Memory { id: string; text: string; scope: 'project' | 'global'; createdAt: number; }

const RULE_FILES = ['.devmind/rules.md', 'AGENTS.md', '.cursorrules', '.github/copilot-instructions.md'];
const MAX_RULES = 10_000;
const MAX_MEMORIES = 60;

export class MemoryStore {
  constructor(private readonly ctx: vscode.ExtensionContext) {}

  private all(): Memory[] {
    const g = this.ctx.globalState.get<Memory[]>('devmind.memories.global', []);
    const p = this.ctx.workspaceState.get<Memory[]>('devmind.memories.project', []);
    return [...p, ...g];
  }

  list(): Memory[] { return this.all().sort((a, b) => b.createdAt - a.createdAt); }

  async add(text: string, scope: 'project' | 'global' = 'project'): Promise<Memory> {
    const clean = text.replace(/\s+/g, ' ').trim().slice(0, 400);
    const key = scope === 'global' ? 'devmind.memories.global' : 'devmind.memories.project';
    const store = scope === 'global' ? this.ctx.globalState : this.ctx.workspaceState;
    const list = store.get<Memory[]>(key, []);
    const dup = list.find((m) => m.text.toLowerCase() === clean.toLowerCase());
    if (dup) return dup;
    const mem: Memory = { id: `m_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, text: clean, scope, createdAt: Date.now() };
    await store.update(key, [mem, ...list].slice(0, MAX_MEMORIES));
    return mem;
  }

  async remove(id: string) {
    for (const [store, key] of [[this.ctx.globalState, 'devmind.memories.global'], [this.ctx.workspaceState, 'devmind.memories.project']] as const) {
      const list = store.get<Memory[]>(key, []);
      if (list.some((m) => m.id === id)) await store.update(key, list.filter((m) => m.id !== id));
    }
  }

  memoriesPrompt(): string {
    const list = this.list();
    if (!list.length) return '';
    return list.map((m) => `- (${m.scope}) ${m.text}`).join('\n').slice(0, 5000);
  }

  async rulesPrompt(root?: vscode.Uri): Promise<{ text: string; files: string[] }> {
    if (!root) return { text: '', files: [] };
    const parts: string[] = [];
    const files: string[] = [];
    for (const f of RULE_FILES) {
      try {
        const raw = new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(root, f))).trim();
        if (raw) { parts.push(`## ${f}\n${raw}`); files.push(f); }
      } catch { /* file not present */ }
    }
    return { text: parts.join('\n\n').slice(0, MAX_RULES), files };
  }

  async openRules(root?: vscode.Uri) {
    if (!root) { vscode.window.showWarningMessage('DevMind: open a folder first.'); return; }
    const uri = vscode.Uri.joinPath(root, '.devmind', 'rules.md');
    try { await vscode.workspace.fs.stat(uri); } catch {
      await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(root, '.devmind'));
      await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(
        '# Project rules for DevMind\n\nThe agent follows these on every request in this project.\n\n- Use TypeScript strict mode.\n- Keep functions small and add tests for new logic.\n'));
    }
    await vscode.window.showTextDocument(uri);
  }

  async manage() {
    const items = this.list().map((m) => ({ label: m.text, description: m.scope, id: m.id }));
    if (!items.length) {
      const add = await vscode.window.showInformationMessage('DevMind has no memories yet. It saves them when you tell it a lasting preference.', 'Add memory');
      if (add) await this.promptAdd();
      return;
    }
    const pick = await vscode.window.showQuickPick([{ label: '$(add) Add a memory…', id: '__add' }, ...items], { placeHolder: 'Select a memory to delete it', ignoreFocusOut: true });
    if (!pick) return;
    if (pick.id === '__add') { await this.promptAdd(); return; }
    const ok = await vscode.window.showWarningMessage(`Delete this memory?\n${pick.label}`, { modal: true }, 'Delete');
    if (ok === 'Delete') await this.remove(pick.id);
  }

  private async promptAdd() {
    const text = await vscode.window.showInputBox({ prompt: 'Something DevMind should always remember', placeHolder: 'e.g. We use pnpm, not npm', ignoreFocusOut: true });
    if (!text) return;
    const scope = await vscode.window.showQuickPick(['project', 'global'], { placeHolder: 'Remember for this project or for all projects?' });
    await this.add(text, (scope as any) || 'project');
  }
}
