import * as vscode from 'vscode';
import { ChangeTracker } from './changeTracker';
import { diffLines } from './lineDiff';

// Shows the agent's pending changes directly in the editor: added lines highlighted,
// removed lines summarised inline, and Keep / Undo / Diff actions at the top of the file.
export class InlineDiff implements vscode.CodeLensProvider {
  private readonly added = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: 'rgba(63, 185, 80, 0.13)',
    overviewRulerColor: 'rgba(63, 185, 80, 0.8)',
    overviewRulerLane: vscode.OverviewRulerLane.Left,
    borderWidth: '0 0 0 2px', borderStyle: 'solid', borderColor: 'rgba(63, 185, 80, 0.7)',
  });
  private readonly removed = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    borderWidth: '1px 0 0 0', borderStyle: 'dashed', borderColor: 'rgba(248, 81, 73, 0.6)',
    overviewRulerColor: 'rgba(248, 81, 73, 0.8)',
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  private readonly lensEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.lensEmitter.event;
  private timer?: NodeJS.Timeout;

  constructor(private readonly tracker: ChangeTracker, ctx: vscode.ExtensionContext) {
    ctx.subscriptions.push(
      this.added, this.removed,
      vscode.languages.registerCodeLensProvider({ scheme: 'file' }, this),
      vscode.window.onDidChangeVisibleTextEditors(() => this.schedule()),
      vscode.workspace.onDidChangeTextDocument((e) => { if (this.tracker.isTracked(e.document.uri)) this.schedule(); }),
    );
    tracker.onChanged(() => this.schedule());
  }

  private schedule() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.refresh(), 150);
  }

  refresh() {
    for (const ed of vscode.window.visibleTextEditors) {
      const original = this.tracker.originalFor(ed.document.uri);
      if (original === undefined) { ed.setDecorations(this.added, []); ed.setDecorations(this.removed, []); continue; }
      const d = diffLines(original ?? '', ed.document.getText());
      const maxLine = Math.max(0, ed.document.lineCount - 1);
      ed.setDecorations(this.added, d.added.filter((l) => l <= maxLine).map((l) => new vscode.Range(l, 0, l, 0)));
      ed.setDecorations(this.removed, d.removed.map((r) => {
        const line = Math.min(r.atNewLine, maxLine);
        const preview = r.lines.slice(0, 3).map((x) => x.trim()).filter(Boolean).join('  ⏎  ').slice(0, 120);
        return {
          range: new vscode.Range(line, 0, line, 0),
          hoverMessage: new vscode.MarkdownString('**Removed by DevMind:**\n```\n' + r.lines.join('\n').slice(0, 3000) + '\n```'),
          renderOptions: { after: { contentText: `  − ${r.lines.length} line${r.lines.length > 1 ? 's' : ''} removed: ${preview}`, color: 'rgba(248, 81, 73, 0.85)', fontStyle: 'italic', margin: '0 0 0 2em' } },
        };
      }));
    }
    this.lensEmitter.fire();
  }

  provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
    const rel = this.tracker.relFor(doc.uri);
    if (!rel) return [];
    const top = new vscode.Range(0, 0, 0, 0);
    return [
      new vscode.CodeLens(top, { title: '$(check) Keep DevMind changes', command: 'devmind.agent.keepFile', arguments: [rel] }),
      new vscode.CodeLens(top, { title: '$(discard) Undo', command: 'devmind.agent.undoFile', arguments: [rel] }),
      new vscode.CodeLens(top, { title: '$(diff) Diff', command: 'devmind.agent.diffFile', arguments: [rel] }),
    ];
  }
}
