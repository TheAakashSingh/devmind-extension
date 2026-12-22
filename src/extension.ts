import * as vscode from 'vscode';
import { ClientToCode } from './proposal/clientToCode';
import * as path from 'path';
import * as fs from 'fs';
import { exec } from 'child_process';
import { randomBytes } from 'crypto';
import { promisify } from 'util';
import { InlineCompletionProvider } from './providers/completionProvider';
import { SidebarProvider } from './providers/sidebarProvider';
import { DeepSeekClient } from './utils/deepseekClient';
import { UsageTracker } from './utils/usageTracker';
import { initIndexer, getIndexer } from './utils/codebaseIndexer';
import { getDiffProvider } from './providers/diffProvider';
import { evaluateRisk, toRiskMarkdown } from './utils/riskEngine';
import { runHybridImplementPlan } from './utils/planExecutor';
import { codeQualityIssues } from './utils/qualityGuards';
import { getApiKey, setApiKey, initApiKeyStore, migrateKeyFromSettings, onApiKeyChanged } from './utils/apiKeyStore';
import {
  collectProjectContext,
  collectFileContext,
  buildContextPrompt,
  optimizePrompt,
} from './utils/contextCollector';

let client: DeepSeekClient;
let usage: UsageTracker;
let sidebar: SidebarProvider;
let signInStatus: vscode.Disposable | undefined;
let accountPanel: vscode.WebviewPanel | undefined;
let renderAccount: (() => void) | undefined;
const execAsync = promisify(exec);

const DEFAULT_SERVER = 'https://api.devmind.singhjitech.com';
const DEFAULT_DASHBOARD = 'https://devmind.singhjitech.com';

// ── Enhanced Constants ──────────────────────────────────────────────────────
const EXTENDED_TIMEOUT = 30 * 60 * 1000; // 30 minutes in milliseconds
const FILE_WRITE_RETRY_ATTEMPTS = 3;
const FILE_WRITE_RETRY_DELAY = 500; // milliseconds

// ── File Creation Utilities ────────────────────────────────────────────────────

/**
 * Creates a directory recursively with retry logic
 */
async function ensureDirectoryExists(dirPath: string): Promise<boolean> {
  for (let attempt = 0; attempt < FILE_WRITE_RETRY_ATTEMPTS; attempt++) {
    try {
      if (!fs.existsSync(dirPath)) {
        fs.mkdirSync(dirPath, { recursive: true });
      }
      return true;
    } catch (e: any) {
      if (attempt === FILE_WRITE_RETRY_ATTEMPTS - 1) {
        console.error(`[DevMind] Failed to create directory after ${FILE_WRITE_RETRY_ATTEMPTS} attempts:`, e);
        throw new Error(`Cannot create directory: ${dirPath} (${e.message})`);
      }
      await delay(FILE_WRITE_RETRY_DELAY * (attempt + 1));
    }
  }
  return false;
}

/**
 * Writes file content with retry logic and proper error handling
 */
async function writeFileWithRetry(filePath: string, content: string): Promise<boolean> {
  const dirPath = path.dirname(filePath);
  await ensureDirectoryExists(dirPath);

  for (let attempt = 0; attempt < FILE_WRITE_RETRY_ATTEMPTS; attempt++) {
    try {
      // Use atomic write: write to temp file first, then rename
      const tempPath = `${filePath}.tmp`;
      fs.writeFileSync(tempPath, content, 'utf8');
      
      // Verify write was successful
      const written = fs.readFileSync(tempPath, 'utf8');
      if (written !== content) {
        throw new Error('Content verification failed');
      }
      
      // Atomic rename
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
      fs.renameSync(tempPath, filePath);
      
      console.log(`[DevMind] Successfully wrote: ${filePath}`);
      return true;
    } catch (e: any) {
      if (attempt === FILE_WRITE_RETRY_ATTEMPTS - 1) {
        console.error(`[DevMind] Failed to write file after ${FILE_WRITE_RETRY_ATTEMPTS} attempts:`, e);
        throw new Error(`Cannot write file: ${path.basename(filePath)} (${e.message})`);
      }
      await delay(FILE_WRITE_RETRY_DELAY * (attempt + 1));
    }
  }
  return false;
}

/**
 * Batch write multiple files with progress tracking
 */
async function writeMultipleFiles(
  files: Array<{ path: string; content: string }>,
  wsRoot: string,
  onProgress?: (current: number, total: number, filePath: string) => void
): Promise<Array<{ path: string; success: boolean; error?: string }>> {
  const results: Array<{ path: string; success: boolean; error?: string }> = [];

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const fullPath = path.join(wsRoot, file.path);
    
    onProgress?.(i + 1, files.length, file.path);

    try {
      await writeFileWithRetry(fullPath, file.content);
      results.push({ path: file.path, success: true });
    } catch (e: any) {
      results.push({ path: file.path, success: false, error: e.message });
      console.error(`[DevMind] Error writing ${file.path}:`, e);
    }
  }

  return results;
}

/**
 * Simple delay utility
 */
function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Opens file in editor after creation
 */
async function openFileInEditor(filePath: string): Promise<void> {
  try {
    const uri = vscode.Uri.file(filePath);
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, { preview: false });
  } catch (e: any) {
    console.warn(`[DevMind] Could not open file in editor:`, e);
  }
}

export function activate(context: vscode.ExtensionContext) {
  console.log('[DevMind] Extension activating...');
  const cfg = vscode.workspace.getConfiguration('devmind');
  const serverUrl = cfg.get<string>('serverUrl', DEFAULT_SERVER);
  const dashboardUrl = cfg.get<string>('dashboardUrl', DEFAULT_DASHBOARD);

  client = new DeepSeekClient(serverUrl, '');
  usage = new UsageTracker(context);
  sidebar = new SidebarProvider(context, context.extensionUri, client, usage, dashboardUrl);
  new ClientToCode(context, client, sidebar).register();

  // ── Init codebase indexer ──────────────────────────────────────────────────
  const indexer = initIndexer(context);
  context.subscriptions.push({ dispose: () => indexer.dispose() });
  indexer.start().catch(() => {});

  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => indexer.rebuild())
  );

  // ── Status bar ─────────────────────────────────────────────────────────────
  const bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  bar.command = 'devmind.openOnboarding';
  bar.show();
  context.subscriptions.push(bar);

  function refreshBar() {
    const key = getApiKey();
    const inline = vscode.workspace.getConfiguration('devmind').get<boolean>('enableInline', true);
    if (!key) {
      bar.text = '$(sparkle) DevMind';
      bar.tooltip = 'DevMind — click to sign in';
      return;
    }
    const rem = usage.getRemaining();
    const plan = usage.getPlan().toUpperCase();
    const files = getIndexer()?.getFiles().length || 0;
    bar.text = `$(sparkle) DevMind ${rem}`;
    bar.tooltip = [
      `DevMind by SinghJi Tech`,
      `Requests left: ${rem}`,
      `Plan: ${plan}`,
      `Inline: ${inline ? 'ON' : 'OFF'}`,
      `Indexed: ${files} files`,
      `Click to manage account`,
    ].join('\n');
  }

  async function syncPlan() {
    const key = getApiKey();
    if (!key) {
      usage.setPlan('free');
      refreshBar();
      sidebar.refresh();
      renderAccount?.();
      return;
    }
    try {
      const v = await client.validate();
      if (v.valid && v.plan) usage.setPlan(v.plan);
    } catch { }
    refreshBar();
    sidebar.refresh();
    renderAccount?.();
  }  context.subscriptions.push(vscode.commands.registerCommand('devmind.syncPlan', () => syncPlan()));
  context.subscriptions.push(vscode.commands.registerCommand('devmind.openBrowser', async () => {
    const url = await vscode.window.showInputBox({ prompt: 'Open a page in the DevMind Browser', value: 'http://localhost:5173', placeHolder: 'http://localhost:3000' });
    if (url !== undefined) await sidebar.openBrowser(url.trim() || undefined);
  }));


  refreshBar();
  usage.onChange(refreshBar);

  // ── Providers ──────────────────────────────────────────────────────────────
  context.subscriptions.push(
    vscode.languages.registerInlineCompletionItemProvider(
      { pattern: '**' },
      new InlineCompletionProvider(client, usage)
    ),
    vscode.window.registerWebviewViewProvider('devmind.chatView', sidebar, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );

  // ── Commands ───────────────────────────────────────────────────────────────
  context.subscriptions.push(
    vscode.commands.registerCommand('devmind.explain', () => runAction('explain')),
    vscode.commands.registerCommand('devmind.fix', () => runAction('fix')),
    vscode.commands.registerCommand('devmind.refactor', () => runAction('refactor')),
    vscode.commands.registerCommand('devmind.generate', () => runGenerate()),
    vscode.commands.registerCommand('devmind.plan', () => runPlan()),
    vscode.commands.registerCommand('devmind.verifyWorkspace', () => runVerifyWorkspace()),
    vscode.commands.registerCommand('devmind.autoHeal', () => runAutoHeal()),
    vscode.commands.registerCommand('devmind.prSummary', () => runPrSummary()),
    vscode.commands.registerCommand('devmind.implementPlan', () => runImplementPlan()),

    vscode.commands.registerCommand('devmind.explainFile', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const doc = editor.document;
      const proj = collectProjectContext();
      const ctx = buildContextPrompt(proj, null);
      await withProgress('DevMind: Analysing file…', async () => {
        try {
          const result = await client.explainFile(doc.getText(), path.basename(doc.fileName), doc.languageId, ctx);
          await openResult(result, 'markdown');
        } catch (e: any) {
          showErr(e);
        }
      });
    }),

    vscode.commands.registerCommand('devmind.generateTests', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const code = editor.document.getText(editor.selection);
      if (!code.trim()) {
        vscode.window.showWarningMessage('DevMind: Select code to test first.');
        return;
      }
      const proj = collectProjectContext();
      const file = collectFileContext();
      const ctx = buildContextPrompt(proj, file);
      await withProgress('DevMind: Writing tests…', async () => {
        try {
          const tests = await client.generateTests(code, file?.language || 'typescript', file?.fileName || 'file', ctx);
          await openResult(tests, file?.language || 'typescript');
          await autoVerifyIfEnabled();
        } catch (e: any) {
          showErr(e);
        }
      });
    }),

    vscode.commands.registerCommand('devmind.multiRefactor', async () => {
      const instruction = await vscode.window.showInputBox({
        prompt: 'Refactor instruction across files',
        placeHolder: 'e.g. rename OrderService to TransactionService everywhere',
        ignoreFocusOut: true,
      });
      if (!instruction) return;

      const proj = collectProjectContext();
      const ctx = buildContextPrompt(proj, null);
      const opt = optimizePrompt(instruction, proj);
      const docs = vscode.workspace.textDocuments
        .filter(d => !d.isUntitled && !d.uri.path.includes('node_modules'))
        .slice(0, 10);

      if (!docs.length) {
        vscode.window.showWarningMessage('DevMind: Open files to refactor first.');
        return;
      }

      const files = docs.map(d => ({ path: d.fileName, content: d.getText() }));
      await withProgress('DevMind: Refactoring…', async () => {
        try {
          const result = await client.multiRefactor({ instruction: opt, files, language: proj.language, projectCtx: ctx });
          const diffProvider = getDiffProvider();
          const edits = result.files.map(f => ({
            id: f.path,
            filePath: vscode.workspace.asRelativePath(f.path),
            fileName: path.basename(f.path),
            oldContent: files.find(x => x.path === f.path)?.content || '',
            newContent: f.content,
            description: f.summary || instruction,
          }));
          const { accepted, rejected } = await diffProvider.proposeMultiEdit(edits, instruction);
          vscode.window.showInformationMessage(`DevMind: Applied ${accepted} file(s), skipped ${rejected}.`);
          if (accepted > 0) await autoVerifyIfEnabled();
        } catch (e: any) {
          showErr(e);
        }
      });
    }),

    vscode.commands.registerCommand('devmind.scaffold', async () => {
      const type = await vscode.window.showQuickPick([
        { label: '$(shield) Auth System', description: 'JWT register, login, refresh', id: 'auth' },
        { label: '$(cloud) REST API', description: 'Full CRUD REST endpoint', id: 'api' },
        { label: '$(database) CRUD Module', description: 'Model, controller, routes', id: 'crud' },
        { label: '$(table) DB Schema', description: 'Schema with relations', id: 'schema' },
        { label: '$(gear) Admin Panel', description: 'Admin routes and middleware', id: 'admin' },
        { label: '$(server) Express Server', description: 'Boilerplate server', id: 'server' },
        { label: '$(pencil) Custom Module', description: 'Describe what you need', id: 'custom' },
      ], { placeHolder: 'What to scaffold?' });
      if (!type) return;

      const name = await vscode.window.showInputBox({
        prompt: `Module name`,
        placeHolder: 'e.g. user, order, product',
        ignoreFocusOut: true,
      });
      if (!name) return;

      let extra = '';
      if (type.id === 'custom') {
        extra = await vscode.window.showInputBox({
          prompt: 'Describe what to generate',
          ignoreFocusOut: true,
        }) || '';
      }

      const proj = collectProjectContext();
      const ctxPrompt = buildContextPrompt(proj, null);
      await withProgress(`DevMind: Scaffolding ${name} ${type.id}…`, async () => {
        try {
          const scaffoldType = type.id + (extra ? `:${extra}` : '');
          const result = await client.scaffold({
            type: scaffoldType,
            name,
            language: proj.language,
            projectCtx: ctxPrompt,
          });
          const wsRoot = proj.rootPath;

          if (!wsRoot) {
            vscode.window.showWarningMessage('DevMind: No workspace folder found. Opening files in temp documents.');
            for (const file of result.files) {
              const d = await vscode.workspace.openTextDocument({
                content: `// ${file.path}\n${file.content}`,
                language: proj.language,
              });
              await vscode.window.showTextDocument(d, { preview: false });
            }
            return;
          }

          // Enhanced: Use batch file writing with progress tracking
          const filesToWrite = result.files.map(f => ({
            path: f.path,
            content: f.content,
          }));

          const writeResults = await writeMultipleFiles(filesToWrite, wsRoot, (current, total, filePath) => {
            console.log(`[DevMind] Writing file ${current}/${total}: ${filePath}`);
          });

          // Count successes and failures
          const successful = writeResults.filter(r => r.success);
          const failed = writeResults.filter(r => !r.success);

          // Open the first file in editor
          if (successful.length > 0) {
            const firstFile = path.join(wsRoot, successful[0].path);
            await openFileInEditor(firstFile);
          }

          // Re-index workspace
          getIndexer()?.rebuild();

          // Show results
          if (failed.length === 0) {
            vscode.window.showInformationMessage(
              `DevMind: Generated ${successful.length} file(s) for ${name}. All files created successfully!`
            );
          } else {
            vscode.window.showWarningMessage(
              `DevMind: Generated ${successful.length}/${result.files.length} file(s). ${failed.length} file(s) failed.`
            );
            console.warn('[DevMind] Failed files:', failed);
          }

          await autoVerifyIfEnabled();
        } catch (e: any) {
          showErr(e);
        }
      });
    }),

    vscode.commands.registerCommand('devmind.createAuth', () => quickScaffold('auth', 'auth')),
    vscode.commands.registerCommand('devmind.createApi', () => quickScaffold('api', 'api')),
    vscode.commands.registerCommand('devmind.createCrud', () => quickScaffold('crud', 'resource')),
    vscode.commands.registerCommand('devmind.createSchema', () => quickScaffold('schema', 'model')),
    vscode.commands.registerCommand('devmind.createAdmin', () => quickScaffold('admin', 'admin')),
    vscode.commands.registerCommand('devmind.createServer', () => quickScaffold('server', 'server')),

    vscode.commands.registerCommand('devmind.indexCodebase', async () => {
      const indexer = getIndexer();
      if (!indexer) return;
      await withProgress('DevMind: Indexing codebase…', async () => {
        await indexer.rebuild();
        sidebar.refresh();
      });
      const count = indexer.getFiles().length;
      vscode.window.showInformationMessage(`DevMind: Indexed ${count} files.`);
      refreshBar();
    }),

    vscode.commands.registerCommand('devmind.toggleInline', async () => {
      const cur = vscode.workspace.getConfiguration('devmind').get<boolean>('enableInline', true);
      await vscode.workspace.getConfiguration('devmind').update('enableInline', !cur, true);
      vscode.window.showInformationMessage(`DevMind: Inline ${!cur ? 'enabled' : 'disabled'}.`);
      refreshBar();
    }),

    vscode.commands.registerCommand('devmind.chat', () => vscode.commands.executeCommand('devmind.chatView.focus')),
    vscode.commands.registerCommand('devmind.agent.keepFile', (rel?: string) => sidebar.tracker.keep(rel)),
    vscode.commands.registerCommand('devmind.agent.undoFile', (rel?: string) => sidebar.tracker.undo(rel)),
    vscode.commands.registerCommand('devmind.agent.diffFile', (rel: string) => sidebar.tracker.showDiff(rel)),
    vscode.commands.registerCommand('devmind.agent.keepAll', () => sidebar.tracker.keep()),
    vscode.commands.registerCommand('devmind.agent.undoAll', () => sidebar.tracker.undo()),
    vscode.commands.registerCommand('devmind.memories', () => sidebar.memory.manage()),
    vscode.commands.registerCommand('devmind.rules', () => sidebar.memory.openRules(vscode.workspace.workspaceFolders?.[0]?.uri)),
    vscode.commands.registerCommand('devmind.openDashboard', () => vscode.env.openExternal(vscode.Uri.parse(dashboardUrl))),

    vscode.commands.registerCommand('devmind.checkConnection', async () => {
      await withProgress('DevMind: Checking server and login…', async () => {
        const health = await client.health();
        const valid = await client.validate();
        if (!health.ok) {
          vscode.window.showErrorMessage('DevMind: Server is unreachable. Check `devmind.serverUrl` and internet.');
          return;
        }
        if (!valid.valid) {
          vscode.window.showWarningMessage('DevMind: Your sign-in has expired.', 'Sign in').then((a) => { if (a) vscode.commands.executeCommand('devmind.signIn'); });
          return;
        }
        vscode.window.showInformationMessage(
          `DevMind: Connected. Plan ${String(valid.plan || 'free').toUpperCase()}, ${valid.remaining ?? 0} requests left.`
        );
      });
    }),

    // Browser sign-in: open the dashboard, which sends the key back through our URI handler.
    vscode.commands.registerCommand('devmind.signIn', async () => {
      const state = randomBytes(18).toString('hex');
      await context.globalState.update('devmind.signInState', { state, at: Date.now() });
      const base = vscode.workspace.getConfiguration('devmind').get<string>('dashboardUrl', DEFAULT_DASHBOARD).replace(/\/+$/, '');
      const url = `${base}/connect?scheme=${encodeURIComponent(vscode.env.uriScheme)}&ext=${encodeURIComponent(context.extension.id)}&state=${state}`;
      const opened = await vscode.env.openExternal(vscode.Uri.parse(url, true));
      if (opened) { signInStatus?.dispose(); signInStatus = vscode.window.setStatusBarMessage('$(sync~spin) DevMind: finish signing in in your browser…', 120_000); }
    }),

    vscode.commands.registerCommand('devmind.openOnboarding', () => {
      const panel = vscode.window.createWebviewPanel(
        'devmindOnboarding',
        'DevMind — Account',
        vscode.ViewColumn.Active,
        { enableScripts: true, retainContextWhenHidden: true }
      );
      // Re-rendered whenever sign-in or the plan changes, so the account page never shows stale numbers.
      accountPanel = panel;
      renderAccount = () => {
        if (!accountPanel) return;
        const hasKey = Boolean(getApiKey());
        const inline = vscode.workspace.getConfiguration('devmind').get<boolean>('enableInline', true);
        accountPanel.webview.html = buildOnboardingHtml(hasKey, usage.getPlan(), usage.getRemaining(), inline, getIndexer()?.getFiles().length || 0);
      };
      renderAccount();
      panel.onDidDispose(() => { if (accountPanel === panel) { accountPanel = undefined; renderAccount = undefined; } });
      panel.webview.onDidReceiveMessage(async (msg) => {
        switch (msg.type) {
          case 'openDashboard':
            await vscode.env.openExternal(vscode.Uri.parse(dashboardUrl));
            break;
          case 'setKey':
            await vscode.commands.executeCommand('devmind.setKey');
            break;
          case 'signIn':
            await vscode.commands.executeCommand('devmind.signIn');
            panel.dispose();
            break;
          case 'openSidebar':
            await vscode.commands.executeCommand('devmind.chatView.focus');
            panel.dispose();
            break;
          case 'signOut':
            await vscode.commands.executeCommand('devmind.signOut');
            panel.dispose();
            break;
          case 'toggleInline':
            await vscode.commands.executeCommand('devmind.toggleInline');
            break;
          case 'reindex':
            await vscode.commands.executeCommand('devmind.indexCodebase');
            break;
        }
      });
    }),

    vscode.commands.registerCommand('devmind.setKey', async () => {
      const key = await vscode.window.showInputBox({
        prompt: 'Paste your DevMind API key (Dashboard → Settings → Advanced)',
        placeHolder: 'dm_...',
        password: true,
        ignoreFocusOut: true,
      });
      if (!key) return;
      await setApiKey(key);
      await syncPlan();
      vscode.window.showInformationMessage('DevMind connected! Open the sidebar to start coding with AI.');
    }),

    vscode.commands.registerCommand('devmind.signOut', async () => {
      const confirm = await vscode.window.showWarningMessage('Sign out of DevMind AI?', { modal: true }, 'Sign out');
      if (confirm !== 'Sign out') return;
      signInStatus?.dispose(); signInStatus = undefined;
      await setApiKey('');
      usage.setPlan('free');
      await syncPlan();
      vscode.window.showInformationMessage('Signed out of DevMind.');
    }),

    vscode.workspace.onDidChangeConfiguration(async (e) => {
      if (!e.affectsConfiguration('devmind')) return;
      const c = vscode.workspace.getConfiguration('devmind');
      if (e.affectsConfiguration('devmind.apiKey')) await migrateKeyFromSettings();
      client.updateConfig(c.get<string>('serverUrl', serverUrl), getApiKey());
      await syncPlan();
    })
  );

  onApiKeyChanged((key) => { client.setKey(key); sidebar.refresh(); });

  context.subscriptions.push(vscode.window.registerUriHandler({
    async handleUri(uri: vscode.Uri) {
      if (uri.path === '/prompt') {
        // Text from voice input or a link. It only fills the chat box; the user reviews and presses send.
        const text = String(new URLSearchParams(uri.query).get('text') || '').replace(/[\u0000-\u0008\u000B-\u001F]/g, '').slice(0, 6000).trim();
        if (text) await sidebar.fillPrompt(text);
        return;
      }
      if (uri.path !== '/auth') return;
      const q = new URLSearchParams(uri.query);
      const saved = context.globalState.get<{ state: string; at: number }>('devmind.signInState');
      const fresh = saved && Date.now() - saved.at < 30 * 60_000;
      if (!fresh || !q.get('state') || q.get('state') !== saved!.state) {
        const a = await vscode.window.showWarningMessage('DevMind: this sign-in link has expired. Start again from the editor.', 'Sign in');
        if (a) await vscode.commands.executeCommand('devmind.signIn');
        return;
      }
      const key = (q.get('key') || '').trim();
      if (!/^dm_[A-Za-z0-9]{16,}$/.test(key)) { vscode.window.showErrorMessage('DevMind: sign-in returned an invalid key. Please try again.'); return; }
      await context.globalState.update('devmind.signInState', undefined);
      signInStatus?.dispose(); signInStatus = undefined;
      await setApiKey(key);
      try {
        const v = await client.validate();
        vscode.window.showInformationMessage(`DevMind: Connected. ${String(v.plan || 'free').toUpperCase()} plan, ${v.remaining ?? 0} requests left today.`);
      } catch {
        vscode.window.showInformationMessage('DevMind: Connected.');
      }
      await vscode.commands.executeCommand('devmind.chatView.focus');
    },
  }));

  console.log('[DevMind] Activation complete, checking API key...');
  void initApiKeyStore(context).then((apiKey) => {
    client.setKey(apiKey);
    sidebar.refresh();
    if (!apiKey) {
      setTimeout(() => vscode.commands.executeCommand('devmind.chatView.focus').then(undefined, () => vscode.commands.executeCommand('devmind.openOnboarding')), 1200);
      return;
    }
    void syncPlan();
    void client.validate().then((v) => {
      if (!v.valid) {
        vscode.window.showWarningMessage('DevMind: Your sign-in has expired or the account was reset.', 'Sign in').then((a) => { if (a) vscode.commands.executeCommand('devmind.signIn'); });
      }
    }).catch(() => { });
  });
}

// ── Helpers ───────────────────────────────────────────────────────────────────

async function runAction(action: 'explain' | 'fix' | 'refactor') {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return;
  const code = editor.document.getText(editor.selection);
  if (!code.trim()) {
    vscode.window.showWarningMessage('DevMind: Select some code first.');
    return;
  }
  const proj = collectProjectContext();
  const file = collectFileContext();
  const ctx = buildContextPrompt(proj, file);
  await withProgress(`DevMind: ${action}ing…`, async () => {
    try {
      const result = await client.action(action, code, file?.language || 'text', ctx);
      if (action === 'fix' || action === 'refactor') {
        const qualityIssues = codeQualityIssues(result, file?.language || 'text');
        if (qualityIssues.length >= 3) {
          vscode.window.showWarningMessage(
            `DevMind: quality guard flagged output (${qualityIssues.join(', ')}). Review carefully.`
          );
        }
        const diffProvider = getDiffProvider();
        const risk = toRiskMarkdown(action, evaluateRisk(code, result));
        await openResult(risk, 'markdown');
        await diffProvider.insertWithDiff(result, `${action} code`);
        await autoVerifyIfEnabled();
      } else {
        await openResult(result, action === 'explain' ? 'markdown' : (file?.language || 'text'));
      }
    } catch (e: any) {
      showErr(e);
    }
  });
}

async function runGenerate() {
  const editor = vscode.window.activeTextEditor;
  const proj = collectProjectContext();
  const file = collectFileContext();
  const lang = file?.language || proj.language || 'typescript';
  const rawPrompt = await vscode.window.showInputBox({
    prompt: 'Describe what to generate',
    placeHolder: 'e.g. async function to fetch paginated orders with JWT auth',
    ignoreFocusOut: true,
  });
  if (!rawPrompt) return;
  const optimized = optimizePrompt(rawPrompt, proj);
  const ctx = buildContextPrompt(proj, file);
  await withProgress('DevMind: Generating…', async () => {
    try {
      const code = await client.generate(optimized, lang, ctx);
      const qualityIssues = codeQualityIssues(code, lang);
      if (qualityIssues.length >= 3) {
        vscode.window.showWarningMessage(`DevMind: generated code quality warning (${qualityIssues.join(', ')}).`);
      }
      const diffProvider = getDiffProvider();
      const baseline = editor?.document.getText() || '';
      const risk = toRiskMarkdown('generate', evaluateRisk(baseline, code));
      await openResult(risk, 'markdown');
      await diffProvider.insertWithDiff(code, rawPrompt);
      await autoVerifyIfEnabled();
    } catch (e: any) {
      showErr(e);
    }
  });
}

async function runPlan() {
  const proj = collectProjectContext();
  const file = collectFileContext();
  const target = await vscode.window.showInputBox({
    prompt: 'Describe what to implement',
    placeHolder: 'e.g. migrate auth to refresh tokens and RBAC',
    ignoreFocusOut: true,
  });
  if (!target) return;
  const planningPrompt = [
    `Create an implementation plan for this request: ${target}`,
    `Return markdown with sections:`,
    `1) Goals`,
    `2) Files likely to change`,
    `3) Risk assessment (low/med/high per area)`,
    `4) Step-by-step execution`,
    `5) Verification checklist (lint/test/build/manual)`,
  ].join('\n');
  const ctx = buildContextPrompt(proj, file);
  await withProgress('DevMind: Building implementation plan…', async () => {
    try {
      const md = await client.action('explain', planningPrompt, file?.language || proj.language || 'text', ctx);
      await openResult(md, 'markdown');
    } catch (e: any) {
      showErr(e);
    }
  });
}

async function runVerifyWorkspace() {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) {
    vscode.window.showWarningMessage('DevMind: Open a workspace folder first.');
    return;
  }
  const checks = collectVerificationCommands(root);
  if (!checks.length) {
    vscode.window.showWarningMessage('DevMind: No lint/test/build scripts found.');
    return;
  }
  const results: Array<{ cwd: string; command: string; ok: boolean; out: string }> = [];
  await withProgress('DevMind: Running verify loop…', async () => {
    for (const item of checks) {
      try {
        // Enhanced: Extended timeout to 30 minutes
        const { stdout, stderr } = await execAsync(item.command, {
          cwd: item.cwd,
          timeout: EXTENDED_TIMEOUT,
        });
        results.push({ cwd: item.cwd, command: item.command, ok: true, out: `${stdout}\n${stderr}`.trim() });
      } catch (e: any) {
        const out = `${e?.stdout || ''}\n${e?.stderr || ''}\n${e?.message || ''}`.trim();
        results.push({ cwd: item.cwd, command: item.command, ok: false, out });
      }
    }
  });
  const md = buildVerifyReport(results, root);
  await openResult(md, 'markdown');
  const failed = results.filter(r => !r.ok).length;
  if (!failed) vscode.window.showInformationMessage(`DevMind: Verification passed (${results.length} checks).`);
  else vscode.window.showWarningMessage(`DevMind: Verification found ${failed} failing check(s).`);
}

async function runAutoHeal() {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return;
  const selected = editor.document.getText(editor.selection);
  if (!selected.trim()) {
    vscode.window.showWarningMessage('DevMind: Select code first for auto-heal.');
    return;
  }
  const proj = collectProjectContext();
  const file = collectFileContext();
  const ctx = buildContextPrompt(proj, file);
  await withProgress('DevMind: Auto-heal cycle…', async () => {
    try {
      let fixed = await client.action('fix', selected, file?.language || 'text', ctx);
      await getDiffProvider().insertWithDiff(fixed, 'Auto-heal: first fix pass');
      const first = await runVerifyWorkspaceInternal();
      if (first.failed === 0) {
        vscode.window.showInformationMessage('DevMind: Auto-heal passed on first cycle.');
        return;
      }
      const failureText = first.report.slice(0, 4000);
      fixed = await client.action(
        'fix',
        `${fixed}\n\nFix remaining failures from verification:\n${failureText}`,
        file?.language || 'text',
        ctx
      );
      await getDiffProvider().insertWithDiff(fixed, 'Auto-heal: retry fix pass');
      const second = await runVerifyWorkspaceInternal();
      const msg = second.failed === 0
        ? 'DevMind: Auto-heal succeeded after retry.'
        : `DevMind: Auto-heal finished with ${second.failed} remaining failure(s).`;
      vscode.window.showInformationMessage(msg);
      await openResult(second.report, 'markdown');
    } catch (e: any) {
      showErr(e);
    }
  });
}

async function runPrSummary() {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) return;
  await withProgress('DevMind: Preparing PR summary…', async () => {
    try {
      // Enhanced: Extended timeout to 30 minutes
      const [status, log, diff] = await Promise.all([
        execAsync('git status --short', { cwd: root, timeout: EXTENDED_TIMEOUT }),
        execAsync('git log -8 --oneline', { cwd: root, timeout: EXTENDED_TIMEOUT }),
        execAsync('git diff -- .', { cwd: root, timeout: EXTENDED_TIMEOUT }),
      ]);
      const verify = await runVerifyWorkspaceInternal();
      const statusLines = (status.stdout || '(clean)').trim().split('\n').filter(Boolean);
      const grouped = [
        `- feature: ${statusLines.filter((l) => l.includes('A ') || l.includes('M ')).length} file(s)`,
        `- cleanup: ${statusLines.filter((l) => l.includes('D ')).length} file(s)`,
      ].join('\n');
      const summary = [
        '# PR Summary Draft',
        '',
        '## Change overview',
        '- Describe why this change is needed',
        '- Mention impacted modules and behavior',
        '',
        '## Branch status',
        '```',
        (status.stdout || '(clean)').trim().slice(0, 2000),
        '```',
        '',
        '## Commit suggestions (grouped)',
        grouped,
        '',
        '## Recent commits',
        '```',
        (log.stdout || '').trim().slice(0, 2000),
        '```',
        '',
        '## Diff highlights',
        '```',
        (diff.stdout || '').trim().slice(0, 6000),
        '```',
        '',
        '## Verification evidence',
        '```',
        verify.report.slice(0, 4000),
        '```',
        '',
        '## Test plan checklist',
        `- [${verify.failed === 0 ? 'x' : ' '}] Build/lint/test checks`,
        '- [ ] Core workflow manually tested',
        '- [ ] Regression checks completed',
      ].join('\n');
      await openResult(summary, 'markdown');
    } catch (e: any) {
      showErr(e);
    }
  });
}

async function runImplementPlan() {
  const proj = collectProjectContext();
  const file = collectFileContext();
  const target = await vscode.window.showInputBox({
    prompt: 'Implement full plan for request',
    placeHolder: 'e.g. add audit logging with admin filters and dashboard view',
    ignoreFocusOut: true,
  });
  if (!target) return;
  const ctx = buildContextPrompt(proj, file);
  await withProgress('DevMind: Implementing plan (hybrid mode)…', async () => {
    try {
      await runHybridImplementPlan({
        client,
        target,
        language: file?.language || proj.language || 'typescript',
        contextPrompt: ctx,
        verify: runVerifyWorkspaceInternal,
        openResult,
      });
    } catch (e: any) {
      showErr(e);
    }
  });
}

async function runVerifyWorkspaceInternal(): Promise<{ failed: number; report: string }> {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
  const checks = collectVerificationCommands(root);
  const results: Array<{ cwd: string; command: string; ok: boolean; out: string }> = [];
  for (const item of checks) {
    try {
      // Enhanced: Extended timeout to 30 minutes
      const { stdout, stderr } = await execAsync(item.command, {
        cwd: item.cwd,
        timeout: EXTENDED_TIMEOUT,
      });
      results.push({ cwd: item.cwd, command: item.command, ok: true, out: `${stdout}\n${stderr}`.trim() });
    } catch (e: any) {
      const out = `${e?.stdout || ''}\n${e?.stderr || ''}\n${e?.message || ''}`.trim();
      results.push({ cwd: item.cwd, command: item.command, ok: false, out });
    }
  }
  const report = buildVerifyReport(results, root);
  return { failed: results.filter(r => !r.ok).length, report };
}

function collectVerificationCommands(root: string): Array<{ cwd: string; command: string }> {
  const candidates = [root, path.join(root, 'server'), path.join(root, 'extension'), path.join(root, 'dashboard')];
  const checks: Array<{ cwd: string; command: string }> = [];
  for (const dir of candidates) {
    const pkg = path.join(dir, 'package.json');
    if (!fs.existsSync(pkg)) continue;
    try {
      const json = JSON.parse(fs.readFileSync(pkg, 'utf8'));
      const scripts = json?.scripts || {};
      for (const name of ['lint', 'test', 'build']) {
        if (scripts[name]) checks.push({ cwd: dir, command: `npm run ${name}` });
      }
    } catch { }
  }
  return checks;
}

function buildVerifyReport(
  rows: Array<{ cwd: string; command: string; ok: boolean; out: string }>,
  root: string
): string {
  const ok = rows.filter(r => r.ok).length;
  const fail = rows.length - ok;
  const lines: string[] = [
    '# DevMind Verification Report',
    '',
    `- Workspace: \`${root}\``,
    `- Checks: **${rows.length}**`,
    `- Passed: **${ok}**`,
    `- Failed: **${fail}**`,
    '',
  ];
  for (const r of rows) {
    lines.push(`## ${r.ok ? 'PASS' : 'FAIL'} — \`${path.basename(r.cwd)}\` · \`${r.command}\``);
    lines.push('```');
    lines.push((r.out || '(no output)').slice(0, 4000));
    lines.push('```');
    lines.push('');
  }
  return lines.join('\n');
}

async function autoVerifyIfEnabled() {
  try {
    const pref = await client.getPreferences();
    if (pref?.autoVerify) await runVerifyWorkspace();
  } catch { }
}

async function quickScaffold(type: string, defaultName: string) {
  const name = await vscode.window.showInputBox({
    prompt: `Name for the ${type} module`,
    value: defaultName,
    ignoreFocusOut: true,
  });
  if (!name) return;
  const proj = collectProjectContext();
  const ctxPrompt = buildContextPrompt(proj, null);
  await withProgress(`DevMind: Scaffolding ${name}…`, async () => {
    try {
      const result = await client.scaffold({ type, name, language: proj.language, projectCtx: ctxPrompt });
      const wsRoot = proj.rootPath;

      if (!wsRoot) {
        for (const file of result.files) {
          const d = await vscode.workspace.openTextDocument({
            content: `// ${file.path}\n${file.content}`,
            language: proj.language,
          });
          await vscode.window.showTextDocument(d, { preview: false });
        }
        vscode.window.showInformationMessage(`DevMind: ${result.files.length} file(s) generated for ${name} (no workspace).`);
        return;
      }

      // Enhanced: Use batch file writing
      const filesToWrite = result.files.map(f => ({
        path: f.path,
        content: f.content,
      }));

      const writeResults = await writeMultipleFiles(filesToWrite, wsRoot);
      const successful = writeResults.filter(r => r.success);
      const failed = writeResults.filter(r => !r.success);

      if (successful.length > 0) {
        const firstFile = path.join(wsRoot, successful[0].path);
        await openFileInEditor(firstFile);
      }

      getIndexer()?.rebuild();

      if (failed.length === 0) {
        vscode.window.showInformationMessage(`DevMind: ${result.files.length} file(s) generated for ${name}.`);
      } else {
        vscode.window.showWarningMessage(`DevMind: ${successful.length}/${result.files.length} file(s) created. ${failed.length} failed.`);
      }
    } catch (e: any) {
      showErr(e);
    }
  });
}

async function openResult(content: string, language: string) {
  const doc = await vscode.workspace.openTextDocument({ content, language });
  await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
}

async function withProgress(title: string, fn: () => Promise<void>) {
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title, cancellable: false },
    fn
  );
}

function showErr(e: any) {
  vscode.window.showErrorMessage(`DevMind: ${e?.message || 'Request failed'}`);
}

// ── Onboarding HTML ───────────────────────────────────────────────────────────
function buildOnboardingHtml(
  hasApiKey: boolean,
  plan: string,
  remaining: number,
  inline: boolean,
  fileCount: number
): string {
  const esc = (v: string) => String(v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));
  const connected = hasApiKey
    ? `<div class="stats">
        <div><b>${esc(plan.toUpperCase())}</b><span>Plan</span></div>
        <div><b>${remaining}</b><span>Requests left today</span></div>
        <div><b>${fileCount}</b><span>Files indexed</span></div>
        <div><b>${inline ? 'On' : 'Off'}</b><span>Autocomplete</span></div>
      </div>
      <div class="row">
        <button class="primary" onclick="post('openSidebar')">Open DevMind chat</button>
        <button onclick="post('openDashboard')">Usage and billing</button>
        <button onclick="post('toggleInline')">Turn autocomplete ${inline ? 'off' : 'on'}</button>
        <button onclick="post('reindex')">Re-index project</button>
        <button class="ghost" onclick="post('signOut')">Sign out</button>
      </div>`
    : `<ol class="steps">
        <li>Click <b>Sign in with browser</b>.</li>
        <li>Log in on devmind.singhjitech.com with your Gmail and the 6-digit code we email you.</li>
        <li>Your browser sends you back here, signed in. Nothing to copy or paste.</li>
      </ol>
      <div class="row">
        <button class="primary" onclick="post('signIn')">Sign in with browser</button>
        <button class="ghost" onclick="post('setKey')">I have an API key</button>
      </div>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';"/>
<style>
  :root { --bg:#171717; --card:#212121; --line:#2e2e2e; --text:#ececec; --dim:#9b9b9b; --blue:#4b8cf7; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font: 14px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif; display:grid; place-items:start center; padding:48px 20px; }
  .wrap { width:100%; max-width:640px; }
  .brand { display:flex; align-items:center; gap:12px; margin-bottom:28px; }
  .mark { width:40px; height:40px; border-radius:11px; background:#0f0f0f; border:1px solid var(--line); display:grid; place-items:center; }
  .brand b { font-size:16px; display:block; } .brand span { color:var(--dim); font-size:12px; }
  h1 { font-size:26px; line-height:1.2; margin:0 0 8px; font-weight:600; letter-spacing:-0.01em; }
  p.lead { color:var(--dim); margin:0 0 28px; max-width:52ch; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:16px; padding:24px; }
  .steps { margin:0 0 22px; padding-left:20px; color:#cfcfcf; } .steps li { margin:6px 0; }
  .row { display:flex; flex-wrap:wrap; gap:10px; }
  button { font:inherit; font-size:13px; border-radius:999px; padding:9px 16px; border:1px solid var(--line); background:#2a2a2a; color:var(--text); cursor:pointer; }
  button:hover { background:#333; } button:focus-visible { outline:2px solid var(--blue); outline-offset:2px; }
  button.primary { background:var(--text); color:#121212; border-color:var(--text); font-weight:600; }
  button.primary:hover { background:#fff; }
  button.ghost { background:transparent; color:var(--dim); }
  .stats { display:grid; grid-template-columns:repeat(4,1fr); gap:10px; margin-bottom:22px; }
  .stats div { background:#1b1b1b; border:1px solid var(--line); border-radius:12px; padding:12px; }
  .stats b { display:block; font-size:18px; } .stats span { color:var(--dim); font-size:12px; }
  .tips { margin-top:22px; display:grid; grid-template-columns:1fr 1fr; gap:10px; }
  .tip { border:1px solid var(--line); border-radius:12px; padding:14px; color:#cfcfcf; font-size:13px; }
  .tip b { display:block; color:var(--text); margin-bottom:4px; }
  kbd { font-family: ui-monospace, Menlo, monospace; font-size:12px; background:#2a2a2a; border:1px solid var(--line); border-radius:6px; padding:1px 6px; }
  footer { margin-top:28px; color:var(--dim); font-size:12px; }
  @media (max-width:560px){ .stats{grid-template-columns:1fr 1fr} .tips{grid-template-columns:1fr} }
</style>
</head>
<body>
<div class="wrap">
  <div class="brand">
    <div class="mark"><svg width="24" height="24" viewBox="0 0 256 256"><path d="M62 84 L118 128 L62 172" fill="none" stroke="#f2f2f2" stroke-width="24" stroke-linecap="round" stroke-linejoin="round"/><rect x="134" y="160" width="62" height="24" rx="12" fill="#f2f2f2"/><path d="M184 46 C187 66 192 71 212 74 C192 77 187 82 184 102 C181 82 176 77 156 74 C176 71 181 66 184 46 Z" fill="#4b8cf7"/></svg></div>
    <div><b>DevMind</b><span>by SinghJi Tech</span></div>
  </div>
  <h1>${hasApiKey ? 'You’re signed in' : 'Sign in to start coding with DevMind'}</h1>
  <p class="lead">${hasApiKey ? 'Ask DevMind to build, fix or explain anything in this project. In Agent mode it edits your files and shows each change as a diff you can keep or undo.' : 'DevMind reads your project, edits the files a change needs and shows every edit as a diff. Sign in once and it stays connected.'}</p>
  <div class="card">${connected}</div>
  <div class="tips">
    <div class="tip"><b>Agent mode</b>Makes the change in your files, runs your tests, and saves a checkpoint you can restore.</div>
    <div class="tip"><b>Ask mode</b>Answers questions about your code without touching files.</div>
    <div class="tip"><b>Mention files</b>Type <kbd>@</kbd> in the chat to add a file to the conversation.</div>
    <div class="tip"><b>Shortcuts</b><kbd>Ctrl+Shift+E</kbd> explain selection, <kbd>Ctrl+Shift+F</kbd> fix it.</div>
  </div>
  <footer>DevMind is a product of SinghJi Tech · devmind.singhjitech.com</footer>
</div>
<script>
  const vscode = acquireVsCodeApi();
  function post(t) { vscode.postMessage({ type: t }); }
</script>
</body>
</html>`;
}

export function deactivate() { }