import * as vscode from 'vscode';
import * as path from 'path';
import { exec } from 'child_process';
import { ChangeTracker, readText } from './changeTracker';

const EXCLUDE = '**/{node_modules,.git,dist,out,build,.next,.turbo,coverage,.venv,venv,__pycache__,vendor}/**';
const MAX_READ_LINES = 800;
const MAX_OUTPUT = 24_000;

export interface ToolCall { id: string; type: 'function'; function: { name: string; arguments: string }; }
export interface ToolResult { ok: boolean; output: string; title: string; detail?: string; images?: string[]; }

export interface ToolHost {
  approveCommand(command: string, cwd: string): Promise<boolean>;
  extra?: { has(name: string): boolean; run(name: string, args: any): Promise<ToolResult> };
  remember(text: string, scope: 'project' | 'global'): Promise<void>;
  isCancelled(): boolean;
}

export class AgentTools {
  constructor(private readonly root: vscode.Uri, private readonly changes: ChangeTracker, private readonly host: ToolHost) {}

  async run(call: ToolCall): Promise<ToolResult> {
    let args: any = {};
    try { args = JSON.parse(call.function.arguments || '{}'); } catch {
      return { ok: false, title: call.function.name, output: 'Error: tool arguments were not valid JSON.' };
    }
    try {
      switch (call.function.name) {
        case 'list_dir': return await this.listDir(String(args.path ?? '.'));
        case 'read_file': return await this.readFile(String(args.path ?? ''), args.start_line, args.end_line);
        case 'find_files': return await this.findFiles(String(args.pattern ?? ''));
        case 'search_code': return await this.searchCode(String(args.query ?? ''), Boolean(args.is_regex), args.glob ? String(args.glob) : undefined);
        case 'edit_file': return await this.editFile(String(args.path ?? ''), String(args.old_string ?? ''), String(args.new_string ?? ''), Boolean(args.replace_all));
        case 'write_file': return await this.writeFile(String(args.path ?? ''), String(args.content ?? ''));
        case 'delete_file': return await this.deleteFile(String(args.path ?? ''));
        case 'remember': {
          const text = String(args.content ?? args.text ?? '').trim();
          if (!text) return { ok: false, title: 'Remember', output: 'Error: content is empty' };
          await this.host.remember(text, args.scope === 'global' ? 'global' : 'project');
          return { ok: true, title: `Remember: ${text.slice(0, 60)}`, output: 'Saved to memory.' };
        }
        case 'run_command': return await this.runCommand(String(args.command ?? ''), args.cwd ? String(args.cwd) : '.');
        default:
          if (this.host.extra?.has(call.function.name)) return await this.host.extra.run(call.function.name, args);
          return { ok: false, title: call.function.name, output: `Error: unknown tool ${call.function.name}` };
      }
    } catch (e: any) {
      return { ok: false, title: call.function.name, output: `Error: ${e?.message || e}` };
    }
  }

  // Resolves a workspace-relative path and refuses anything outside the workspace.
  private resolve(p: string): { uri: vscode.Uri; rel: string } {
    const clean = p.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/^\/+/, '');
    const abs = path.resolve(this.root.fsPath, clean || '.');
    const rel = path.relative(this.root.fsPath, abs).replace(/\\/g, '/');
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`Path is outside the workspace: ${p}`);
    return { uri: vscode.Uri.file(abs), rel: rel || '.' };
  }

  private async listDir(p: string): Promise<ToolResult> {
    const { uri, rel } = this.resolve(p);
    const entries = await vscode.workspace.fs.readDirectory(uri);
    const skip = new Set(['node_modules', '.git', 'dist', 'out', '.next', 'coverage', '__pycache__']);
    const lines = entries
      .filter(([n]) => !skip.has(n))
      .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
      .slice(0, 300)
      .map(([n, t]) => (t & vscode.FileType.Directory ? `${n}/` : n));
    return { ok: true, title: `List ${rel}`, output: lines.length ? lines.join('\n') : '(empty directory)' };
  }

  private async readFile(p: string, start?: number, end?: number): Promise<ToolResult> {
    const { uri, rel } = this.resolve(p);
    const text = await readText(uri);
    if (text === null) return { ok: false, title: `Read ${rel}`, output: `Error: file not found: ${rel}` };
    if (text.includes('\u0000')) return { ok: false, title: `Read ${rel}`, output: 'Error: binary file, cannot read as text.' };
    const lines = text.split('\n');
    const s = Math.max(1, Number(start) || 1);
    const e = Math.min(lines.length, Number(end) || s + MAX_READ_LINES - 1, s + MAX_READ_LINES - 1);
    const body = lines.slice(s - 1, e).map((l, i) => `${String(s + i).padStart(5)}| ${l}`).join('\n');
    const more = e < lines.length ? `\n... (${lines.length - e} more lines; read with start_line=${e + 1})` : '';
    return { ok: true, title: `Read ${rel}`, detail: `lines ${s}-${e} of ${lines.length}`, output: body + more };
  }

  private async findFiles(pattern: string): Promise<ToolResult> {
    if (!pattern) return { ok: false, title: 'Find files', output: 'Error: pattern is required' };
    const found = await vscode.workspace.findFiles(new vscode.RelativePattern(this.root, pattern), EXCLUDE, 300);
    const rels = found.map((u) => path.relative(this.root.fsPath, u.fsPath).replace(/\\/g, '/')).sort();
    return { ok: true, title: `Find ${pattern}`, detail: `${rels.length} files`, output: rels.join('\n') || 'No files matched.' };
  }

  private async searchCode(query: string, isRegex: boolean, glob?: string): Promise<ToolResult> {
    if (!query) return { ok: false, title: 'Search', output: 'Error: query is required' };
    let re: RegExp;
    try {
      re = isRegex ? new RegExp(query, 'i') : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    } catch (e: any) {
      return { ok: false, title: `Search ${query}`, output: `Error: invalid regex: ${e.message}` };
    }
    const files = await vscode.workspace.findFiles(new vscode.RelativePattern(this.root, glob || '**/*'), EXCLUDE, 4000);
    const hits: string[] = [];
    let fileHits = 0;
    for (const f of files) {
      if (this.host.isCancelled() || hits.length >= 200) break;
      const stat = await vscode.workspace.fs.stat(f).then((s) => s, () => null);
      if (!stat || stat.size > 1_000_000) continue;
      const text = await readText(f);
      if (!text || text.includes('\u0000')) continue;
      const rel = path.relative(this.root.fsPath, f.fsPath).replace(/\\/g, '/');
      let matched = false;
      text.split('\n').forEach((line, i) => {
        if (hits.length < 200 && re.test(line)) { hits.push(`${rel}:${i + 1}: ${line.trim().slice(0, 240)}`); matched = true; }
      });
      if (matched) fileHits++;
    }
    return {
      ok: true, title: `Search "${query.slice(0, 40)}"`, detail: `${hits.length} matches in ${fileHits} files`,
      output: hits.length ? hits.join('\n') + (hits.length >= 200 ? '\n... (results truncated; narrow the search)' : '') : 'No matches.',
    };
  }

  private async editFile(p: string, oldStr: string, newStr: string, all: boolean): Promise<ToolResult> {
    const { uri, rel } = this.resolve(p);
    const text = await readText(uri);
    if (text === null) return { ok: false, title: `Edit ${rel}`, output: `Error: file not found: ${rel}. Use write_file to create it.` };
    if (!oldStr) return { ok: false, title: `Edit ${rel}`, output: 'Error: old_string is empty. Use write_file for new content.' };
    // Tolerate CRLF files when the model sends LF snippets.
    const crlf = text.includes('\r\n');
    const o = crlf ? oldStr.replace(/\r?\n/g, '\r\n') : oldStr;
    const n = crlf ? newStr.replace(/\r?\n/g, '\r\n') : newStr;
    const count = text.split(o).length - 1;
    if (count === 0) return { ok: false, title: `Edit ${rel}`, output: 'Error: old_string was not found. Read the file again and copy the exact text, including whitespace.' };
    if (count > 1 && !all) return { ok: false, title: `Edit ${rel}`, output: `Error: old_string matches ${count} places. Add surrounding lines to make it unique, or set replace_all.` };
    const updated = all ? text.split(o).join(n) : text.replace(o, () => n);
    await this.changes.write(uri, rel, updated);
    return { ok: true, title: `Edit ${rel}`, detail: count > 1 ? `${count} replacements` : undefined, output: `Edited ${rel}.` };
  }

  private async writeFile(p: string, content: string): Promise<ToolResult> {
    const { uri, rel } = this.resolve(p);
    const existed = (await readText(uri)) !== null;
    await this.changes.write(uri, rel, content);
    return { ok: true, title: `${existed ? 'Rewrite' : 'Create'} ${rel}`, output: `${existed ? 'Overwrote' : 'Created'} ${rel} (${content.split('\n').length} lines).` };
  }

  private async deleteFile(p: string): Promise<ToolResult> {
    const { uri, rel } = this.resolve(p);
    if ((await readText(uri)) === null) return { ok: false, title: `Delete ${rel}`, output: `Error: file not found: ${rel}` };
    await this.changes.remove(uri, rel);
    return { ok: true, title: `Delete ${rel}`, output: `Deleted ${rel}.` };
  }

  private async runCommand(command: string, cwdRel: string): Promise<ToolResult> {
    if (!command.trim()) return { ok: false, title: 'Run', output: 'Error: command is empty' };
    const { uri, rel } = this.resolve(cwdRel);
    const title = `Run ${command.slice(0, 60)}`;
    if (!vscode.workspace.isTrusted) return { ok: false, title, output: 'Error: this workspace is not trusted, so commands are disabled.' };
    const approved = await this.host.approveCommand(command, rel);
    if (!approved) return { ok: false, title, detail: 'skipped', output: 'The user declined to run this command. Continue without it or suggest it in your summary.' };
    return await new Promise<ToolResult>((resolve) => {
      exec(command, { cwd: uri.fsPath, timeout: 5 * 60_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, CI: '1', FORCE_COLOR: '0' } },
        (err, stdout, stderr) => {
          const raw = `${stdout || ''}${stderr ? `\n${stderr}` : ''}`.replace(/\x1b\[[0-9;]*m/g, '');
          const out = raw.length > MAX_OUTPUT ? `${raw.slice(0, 4000)}\n... (output truncated) ...\n${raw.slice(-(MAX_OUTPUT - 4000))}` : raw;
          const code = err ? ((err as any).code ?? 1) : 0;
          resolve({ ok: !err, title, detail: `exit ${code}`, output: `exit code: ${code}\n${out || '(no output)'}` });
        });
    });
  }
}
