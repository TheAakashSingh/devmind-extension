// Client-to-code: requirement → plan, estimate and quote → proposal (Word) → tasks the agent builds → weekly client report.
import * as vscode from 'vscode';
import * as path from 'path';
import { execFile } from 'child_process';
import { DeepSeekClient } from '../utils/deepseekClient';
import { proposalHtml } from './panelHtml';

export interface Task { id: string; title: string; role: string; hoursLow: number; hoursHigh: number; removed?: boolean; added?: string; }
export interface Story { title: string; acceptance: string[]; tasks: Task[]; }
export interface Module { name: string; summary: string; stories: Story[]; }
export interface Plan {
  title: string; clientName: string; summary: string; modules: Module[];
  openQuestions: string[]; assumptions: string[]; outOfScope: string[];
  createdAt?: string; source?: string; changes?: Array<{ date: string; ask: string; summary: string; deltaLow: number; deltaHigh: number }>;
}
interface Runner { runAgentTask(text: string): Promise<void>; }

const DIR = '.devmind';
const today = () => new Date().toISOString().slice(0, 10);
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'project';
const cfg = () => vscode.workspace.getConfiguration('devmind.proposal');

function rootUri(): vscode.Uri | undefined { return vscode.workspace.workspaceFolders?.[0]?.uri; }
const fileUri = (...p: string[]) => vscode.Uri.joinPath(rootUri()!, DIR, ...p);

async function readText(uri: vscode.Uri): Promise<string | undefined> {
  try { return Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8'); } catch { return undefined; }
}
async function writeText(uri: vscode.Uri, text: string) { await vscode.workspace.fs.writeFile(uri, Buffer.from(text, 'utf8')); }

export function allTasks(plan: Plan) { const out: Array<{ m: Module; s: Story; t: Task }> = []; for (const m of plan.modules) for (const s of m.stories) for (const t of s.tasks) out.push({ m, s, t }); return out; }

export function tasksMarkdown(plan: Plan, done: Set<string>): string {
  const lines = [`# Tasks: ${plan.title}`, '', `Made by DevMind from the client requirement. DevMind ticks a task when it finishes it; you can tick or untick by hand too.`, ''];
  for (const m of plan.modules) {
    const live = m.stories.flatMap(s => s.tasks).filter(t => !t.removed);
    if (!live.length) continue;
    lines.push(`## ${m.name}`, '');
    for (const t of live) lines.push(`- [${done.has(t.id) ? 'x' : ' '}] ${t.id} ${t.title} (${t.role}, ${t.hoursLow}–${t.hoursHigh} h)`);
    lines.push('');
  }
  return lines.join('\n');
}

export function parseDone(md: string): Set<string> {
  const done = new Set<string>();
  for (const line of md.split('\n')) { const m = line.match(/^\s*[-*] \[(x|X)\] (T\d+)\b/); if (m) done.add(m[2]); }
  return done;
}

export function quoteOf(plan: Plan, dayRate: number, hoursPerDay: number) {
  let low = 0, high = 0, doneLow = 0, n = 0;
  for (const { t } of allTasks(plan)) if (!t.removed) { low += t.hoursLow; high += t.hoursHigh; n++; }
  const hpd = hoursPerDay > 0 ? hoursPerDay : 8;
  return { tasks: n, low, high, daysLow: low / hpd, daysHigh: high / hpd, priceLow: Math.round(low / hpd * dayRate), priceHigh: Math.round(high / hpd * dayRate), doneLow };
}

function taskPrompt(plan: Plan, id: string): string | undefined {
  const hit = allTasks(plan).find(x => x.t.id === id && !x.t.removed);
  if (!hit) return undefined;
  const { m, s, t } = hit;
  return [
    `Build task ${t.id} from .devmind/tasks.md: ${t.title}.`,
    `Project: ${plan.title}. Module: ${m.name}. User story: ${s.title}.`,
    s.acceptance.length ? `It is done when:\n${s.acceptance.map(a => `- ${a}`).join('\n')}` : '',
    `Estimate: ${t.hoursLow}–${t.hoursHigh} hours of ${t.role} work. Stay inside this task's scope.`,
    `When the code is written and the checks pass, change its line in .devmind/tasks.md from "- [ ] ${t.id}" to "- [x] ${t.id}".`,
  ].filter(Boolean).join('\n\n');
}

function run(cmd: string, args: string[], cwd: string): Promise<string> {
  return new Promise(resolve => execFile(cmd, args, { cwd, timeout: 15000, maxBuffer: 2 * 1024 * 1024 }, (err, out) => resolve(err ? '' : String(out))));
}

async function codebaseSummary(): Promise<string> {
  const files = await vscode.workspace.findFiles('**/*', '{**/node_modules/**,**/.git/**,**/dist/**,**/build/**,**/out/**,**/vendor/**,**/.devmind/**,**/*.lock,**/*.min.*}', 400);
  if (!files.length) return '';
  const root = rootUri()!.fsPath;
  const rel = files.map(f => path.relative(root, f.fsPath).replace(/\\/g, '/')).sort();
  let manifest = '';
  for (const name of ['package.json', 'composer.json', 'requirements.txt', 'pom.xml', 'pyproject.toml']) {
    const t = await readText(vscode.Uri.joinPath(rootUri()!, name));
    if (t) { manifest += `\n--- ${name} ---\n${t.slice(0, 2500)}`; }
  }
  return `Files (${rel.length}${rel.length === 400 ? '+' : ''}):\n${rel.join('\n')}${manifest}`;
}

export class ClientToCode {
  private panel?: vscode.WebviewPanel;
  private plan?: Plan;
  private lastChange?: any;
  private lastReport?: { report: any; period: string; file: string };
  private watcher?: vscode.FileSystemWatcher;

  constructor(private context: vscode.ExtensionContext, private client: DeepSeekClient, private runner: Runner) {}

  register() {
    const c = this.context;
    c.subscriptions.push(
      vscode.commands.registerCommand('devmind.proposal.new', () => this.newProposal()),
      vscode.commands.registerCommand('devmind.proposal.open', () => this.open()),
      vscode.commands.registerCommand('devmind.proposal.buildNext', () => this.buildNext()),
      vscode.commands.registerCommand('devmind.proposal.change', () => this.change()),
      vscode.commands.registerCommand('devmind.proposal.report', () => this.report()),
      vscode.commands.registerCommand('devmind.proposal.export', () => this.exportProposal()),
    );
  }

  private needFolder(): boolean {
    if (rootUri()) return true;
    vscode.window.showWarningMessage('Open a project folder first. DevMind keeps the plan in that folder.');
    return false;
  }

  private async load(): Promise<Plan | undefined> {
    if (!rootUri()) return undefined;
    const t = await readText(fileUri('plan.json'));
    if (!t) return undefined;
    try { this.plan = JSON.parse(t); return this.plan; } catch { return undefined; }
  }
  private async done(): Promise<Set<string>> { return parseDone((await readText(fileUri('tasks.md'))) || ''); }

  private async save(plan: Plan, keepDone = true) {
    const done = keepDone ? await this.done() : new Set<string>();
    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(rootUri()!, DIR));
    await writeText(fileUri('plan.json'), JSON.stringify(plan, null, 2));
    await writeText(fileUri('tasks.md'), tasksMarkdown(plan, done));
    this.plan = plan;
  }

  // ── 1. New proposal from a requirement ──────────────────────────────────────
  async newProposal() {
    if (!this.needFolder()) return;
    const ed = vscode.window.activeTextEditor;
    const picks: Array<vscode.QuickPickItem & { k: string }> = [
      { k: 'file', label: '$(file) From a file', description: 'PDF, Word (.docx), text or Markdown' },
      ...(ed ? [{ k: 'editor', label: '$(edit) From the open editor', description: ed.selection.isEmpty ? path.basename(ed.document.fileName) : 'the selected text' }] : []),
      { k: 'paste', label: '$(clippy) Paste it', description: 'Opens a blank page to paste the requirement into' },
    ];
    const pick = await vscode.window.showQuickPick(picks, { title: 'New proposal: where is the client requirement?' });
    if (!pick) return;

    let text = '', source = '';
    try {
      if (pick.k === 'paste') {
        const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: '<!-- Paste the client requirement below this line, then run "DevMind: New proposal" again and choose "From the open editor". -->\n\n' });
        await vscode.window.showTextDocument(doc);
        return;
      }
      if (pick.k === 'editor' && ed) {
        text = ed.selection.isEmpty ? ed.document.getText() : ed.document.getText(ed.selection);
        text = text.replace(/<!--[\s\S]*?-->/g, '').trim();
        source = ed.document.isUntitled ? 'Pasted text' : path.basename(ed.document.fileName);
      }
      if (pick.k === 'file') {
        const uris = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Use this requirement', filters: { 'Requirement': ['pdf', 'docx', 'txt', 'md', 'markdown', 'html', 'eml'] } });
        if (!uris?.length) return;
        const u = uris[0]; source = path.basename(u.fsPath);
        const bytes = await vscode.workspace.fs.readFile(u);
        if (bytes.byteLength > 5 * 1024 * 1024) { vscode.window.showErrorMessage('That file is over 5 MB. Save the requirement part as a smaller PDF or Word file.'); return; }
        const ext = source.split('.').pop()!.toLowerCase();
        if (ext === 'pdf' || ext === 'docx') {
          const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `DevMind: reading ${source}…` },
            () => this.client.planApi<{ text: string }>('extract', { fileName: source, base64: Buffer.from(bytes).toString('base64') }));
          text = r.text;
        } else text = Buffer.from(bytes).toString('utf8');
      }
    } catch (e: any) { vscode.window.showErrorMessage(`DevMind: ${e.message}`); return; }

    if (text.trim().length < 30) { vscode.window.showWarningMessage('The requirement is too short. Add at least a few sentences about what the client wants.'); return; }

    const notes = await vscode.window.showInputBox({ title: 'Anything DevMind should know? (optional)', prompt: 'For example: deadline, tech stack, budget, what already exists', ignoreFocusOut: true });
    if (notes === undefined) return;

    if (this.plan || await this.load()) {
      const ok = await vscode.window.showWarningMessage('This project already has a DevMind plan. Replace it?', { modal: true }, 'Replace plan');
      if (ok !== 'Replace plan') return;
    }

    try {
      const res = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'DevMind: planning modules, tasks and estimates…', cancellable: false },
        async () => this.client.planApi<{ plan: Plan }>('analyze', { requirement: text, codebase: await codebaseSummary(), notes }));
      const plan: Plan = { ...res.plan, createdAt: today(), source, changes: [] };
      await this.save(plan, false);
      await this.open();
      const n = allTasks(plan).length;
      vscode.window.showInformationMessage(`DevMind planned ${n} tasks in ${plan.modules.length} modules. Review the estimate, then export the proposal.`);
    } catch (e: any) { vscode.window.showErrorMessage(`DevMind: ${e.message}`); }
  }

  // ── 2. Panel ────────────────────────────────────────────────────────────────
  async open() {
    if (!this.needFolder()) return;
    const plan = await this.load();
    if (!plan) {
      const go = await vscode.window.showInformationMessage('No plan in this project yet. Make one from the client requirement?', 'New proposal');
      if (go) await this.newProposal();
      return;
    }
    if (!this.panel) {
      this.panel = vscode.window.createWebviewPanel('devmind.proposal', `Plan: ${plan.title}`, vscode.ViewColumn.One, { enableScripts: true, retainContextWhenHidden: true });
      this.panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, 'assets', 'logo.png');
      this.panel.onDidDispose(() => { this.panel = undefined; this.watcher?.dispose(); this.watcher = undefined; });
      this.panel.webview.onDidReceiveMessage(m => this.onMessage(m));
      this.panel.webview.html = proposalHtml(this.panel.webview.cspSource);
      this.watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(rootUri()!, `${DIR}/{tasks.md,plan.json}`));
      const refresh = () => { void this.load().then(() => this.push()); };
      this.watcher.onDidChange(refresh); this.watcher.onDidCreate(refresh);
    }
    this.panel.title = `Plan: ${plan.title}`;
    this.panel.reveal();
    await this.push();
  }

  private async push() {
    if (!this.panel || !this.plan) return;
    const c = cfg();
    this.panel.webview.postMessage({
      type: 'state', plan: this.plan, done: [...await this.done()],
      settings: { dayRate: c.get<number>('dayRate', 0), hoursPerDay: c.get<number>('hoursPerDay', 8), currency: c.get<string>('currency', 'INR'), companyName: c.get<string>('companyName', '') },
      change: this.lastChange, report: this.lastReport?.report, reportPeriod: this.lastReport?.period,
    });
  }

  private async onMessage(m: any) {
    try {
      switch (m?.type) {
        case 'ready': return this.push();
        case 'settings': {
          const c = cfg();
          if (typeof m.dayRate === 'number' && m.dayRate >= 0) await c.update('dayRate', Math.round(m.dayRate), vscode.ConfigurationTarget.Global);
          if (typeof m.hoursPerDay === 'number' && m.hoursPerDay > 0 && m.hoursPerDay <= 24) await c.update('hoursPerDay', m.hoursPerDay, vscode.ConfigurationTarget.Global);
          if (typeof m.companyName === 'string') await c.update('companyName', m.companyName.slice(0, 80), vscode.ConfigurationTarget.Global);
          return this.push();
        }
        case 'build': return this.build(String(m.id || ''));
        case 'buildNext': return this.buildNext();
        case 'export': return this.exportProposal();
        case 'change': return this.change();
        case 'applyChange': return this.applyChange();
        case 'discardChange': this.lastChange = undefined; return this.push();
        case 'report': return this.report();
        case 'exportReport': return this.exportReport();
        case 'openTasks': return vscode.window.showTextDocument(fileUri('tasks.md'));
        case 'newProposal': return this.newProposal();
      }
    } catch (e: any) { vscode.window.showErrorMessage(`DevMind: ${e.message}`); }
  }

  // ── 3. Build tasks with the agent ───────────────────────────────────────────
  async buildNext() {
    const plan = this.plan || await this.load();
    if (!plan) return this.open();
    const done = await this.done();
    const next = allTasks(plan).find(x => !x.t.removed && !done.has(x.t.id));
    if (!next) { vscode.window.showInformationMessage('Every task in the plan is ticked. Nice work.'); return; }
    return this.build(next.t.id);
  }

  private async build(id: string) {
    const plan = this.plan || await this.load();
    const prompt = plan && taskPrompt(plan, id);
    if (!prompt) { vscode.window.showWarningMessage(`Task ${id} is not in the plan.`); return; }
    await this.runner.runAgentTask(prompt);
  }

  // ── 4. Proposal export ─────────────────────────────────────────────────────
  async exportProposal() {
    const plan = this.plan || await this.load();
    if (!plan) return this.open();
    const c = cfg();
    let dayRate = c.get<number>('dayRate', 0);
    if (!dayRate) {
      const v = await vscode.window.showInputBox({ title: 'Your day rate', prompt: `Price for one developer-day, in ${c.get<string>('currency', 'INR')}. Saved for next time.`, value: '4000', validateInput: x => /^\d{2,7}$/.test(x.trim()) ? undefined : 'Enter a whole number, like 4000' });
      if (!v) return;
      dayRate = Number(v); await c.update('dayRate', dayRate, vscode.ConfigurationTarget.Global);
    }
    const live: Plan = { ...plan, modules: plan.modules.map(m => ({ ...m, stories: m.stories.map(s => ({ ...s, tasks: s.tasks.filter(t => !t.removed) })) })) };
    const res = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'DevMind: writing the proposal…' },
      () => this.client.planApi<{ base64: string }>('proposal.docx', { plan: live, options: { companyName: c.get('companyName', ''), contactEmail: c.get('contactEmail', ''), dayRate, hoursPerDay: c.get('hoursPerDay', 8), currency: c.get('currency', 'INR'), date: new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) } }));
    const out = fileUri('proposals', `${slug(plan.title)}-${today()}.docx`);
    await vscode.workspace.fs.createDirectory(fileUri('proposals'));
    await vscode.workspace.fs.writeFile(out, Buffer.from(res.base64, 'base64'));
    await this.push();
    const pick = await vscode.window.showInformationMessage(`Proposal saved to ${DIR}/proposals/${path.basename(out.fsPath)}.`, 'Open in Word', 'Show in folder');
    if (pick === 'Open in Word') await vscode.env.openExternal(out);
    if (pick === 'Show in folder') await vscode.commands.executeCommand('revealFileInOS', out);
  }

  // ── 5. Change requests ─────────────────────────────────────────────────────
  async change() {
    const plan = this.plan || await this.load();
    if (!plan) return this.open();
    const ask = await vscode.window.showInputBox({ title: 'Client change request', prompt: 'What does the client want to add or change? Paste their message.', ignoreFocusOut: true });
    if (!ask?.trim()) return;
    const res = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'DevMind: working out what this change costs…' },
      () => this.client.planApi('change', { plan, ask }));
    this.lastChange = { ...res, ask };
    await this.open();
  }

  private async applyChange() {
    const plan = this.plan || await this.load();
    const ch = this.lastChange;
    if (!plan || !ch) return;
    let next = Math.max(0, ...allTasks(plan).map(x => Number(x.t.id.slice(1)) || 0)) + 1;
    const before = quoteOf(plan, 0, 8);
    for (const c of ch.changedTasks || []) { const hit = allTasks(plan).find(x => x.t.id === c.id); if (hit) { hit.t.hoursLow = c.hoursLow; hit.t.hoursHigh = c.hoursHigh; } }
    for (const id of ch.removedTaskIds || []) { const hit = allTasks(plan).find(x => x.t.id === id); if (hit) hit.t.removed = true; }
    for (const t of ch.newTasks || []) {
      let mod = plan.modules.find(m => m.name.toLowerCase() === String(t.module || '').toLowerCase());
      if (!mod) { mod = { name: t.module || 'Change requests', summary: '', stories: [] }; plan.modules.push(mod); }
      let story = mod.stories.find(s => s.title === 'Change requests');
      if (!story) { story = { title: 'Change requests', acceptance: [], tasks: [] }; mod.stories.push(story); }
      story.tasks.push({ id: `T${next++}`, title: t.title, role: t.role, hoursLow: t.hoursLow, hoursHigh: t.hoursHigh, added: today() });
    }
    const after = quoteOf(plan, 0, 8);
    plan.changes = [...(plan.changes || []), { date: today(), ask: String(ch.ask).slice(0, 500), summary: ch.summary, deltaLow: after.low - before.low, deltaHigh: after.high - before.high }];
    await this.save(plan);
    this.lastChange = undefined;
    await this.push();
    vscode.window.showInformationMessage(`Change added to the plan: ${after.low - before.low >= 0 ? '+' : ''}${after.low - before.low} to ${after.high - before.high >= 0 ? '+' : ''}${after.high - before.high} hours.`);
  }

  // ── 6. Weekly client report ────────────────────────────────────────────────
  async report() {
    const plan = this.plan || await this.load();
    if (!plan) return this.open();
    const done = await this.done();
    const tasks = allTasks(plan).filter(x => !x.t.removed);
    const root = rootUri()!.fsPath;
    const commits = (await run('git', ['log', '--since=7 days ago', '--no-merges', '--pretty=%s'], root)).split('\n').map(s => s.trim()).filter(Boolean);
    const blockers = await vscode.window.showInputBox({ title: 'Anything blocking the team? (optional)', prompt: 'For example: waiting for the client\'s logo, payment keys, server access', ignoreFocusOut: true });
    if (blockers === undefined) return;
    const end = new Date(), start = new Date(Date.now() - 6 * 864e5);
    const fmt = (d: Date) => d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
    const period = `${fmt(start)} to ${fmt(end)} ${end.getFullYear()}`;
    const res = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'DevMind: writing the client update…' },
      () => this.client.planApi<{ report: any }>('report', {
        projectTitle: plan.title, clientName: plan.clientName, period,
        done: tasks.filter(x => done.has(x.t.id)).map(x => `${x.m.name}: ${x.t.title}`),
        inProgress: tasks.filter(x => !done.has(x.t.id)).slice(0, 8).map(x => `${x.m.name}: ${x.t.title}`),
        commits, blockers,
      }));
    const r = res.report;
    const md = [`# ${plan.title}: weekly update`, '', `${period}`, '', `**${r.headline}**`, '',
      ...[['Completed this week', r.completed], ['In progress', r.inProgress], ['Next week', r.nextWeek], ['What we need from you', r.needFromClient], ['Risks', r.risks]]
        .filter(([, items]) => (items as string[]).length).flatMap(([h, items]) => [`## ${h}`, '', ...(items as string[]).map(i => `- ${i}`), ''])].join('\n');
    await vscode.workspace.fs.createDirectory(fileUri('reports'));
    const file = fileUri('reports', `${today()}.md`);
    await writeText(file, md);
    this.lastReport = { report: r, period, file: file.fsPath };
    await this.open();
  }

  private async exportReport() {
    const plan = this.plan || await this.load();
    if (!plan || !this.lastReport) return;
    const res = await this.client.planApi<{ base64: string }>('report.docx', { title: plan.title, period: this.lastReport.period, company: cfg().get('companyName', ''), report: this.lastReport.report });
    const out = fileUri('reports', `${today()}.docx`);
    await vscode.workspace.fs.writeFile(out, Buffer.from(res.base64, 'base64'));
    const pick = await vscode.window.showInformationMessage(`Client update saved to ${DIR}/reports/${path.basename(out.fsPath)}.`, 'Open in Word');
    if (pick) await vscode.env.openExternal(out);
  }
}
