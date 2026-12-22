import * as fs     from 'fs';
import { getApiKey } from '../utils/apiKeyStore';
import * as path   from 'path';
import * as vscode from 'vscode';
import { DeepSeekClient }            from '../utils/deepseekClient';
import { UsageTracker }              from '../utils/usageTracker';
import { getIndexer }                from '../utils/codebaseIndexer';
import { getDiffProvider }           from './diffProvider';
import {
  collectProjectContext,
  collectFileContext,
  buildContextPrompt,
  optimizePrompt,
  buildCodebaseSummary,
} from '../utils/contextCollector';
import { improveAssistantReply } from '../utils/qualityGuards';
import { AgentRunner, AgentMessage, compactHistory } from '../agent/agentRunner';
import { ChangeTracker, ORIGINAL_SCHEME } from '../agent/changeTracker';
import { Checkpoints } from '../agent/checkpoints';
import { InlineDiff } from '../agent/inlineDiff';
import { MemoryStore } from '../agent/memory';
import { Recorder, NoRecorderError } from '../voice/recorder';
import { McpHub } from '../agent/mcp';
import { ExtraTools, ApprovalRequest, browserView } from '../agent/extraTools';
import { setExtraLabel } from '../agent/agentRunner';
import { commandAllowed, commandKey, rememberAllow, commandMode, browserMode, mcpMode, allowedCommands, allowedTools } from '../agent/permissions';

interface Attachment { type: 'file' | 'image'; name: string; content: string; language?: string; }
interface ChatMsg    { role: 'user' | 'assistant'; content: string; checkpoint?: string; }
interface ChatSession {
  id: string;
  title: string;
  updatedAt: number;
  messages: ChatMsg[];
  agent?: AgentMessage[];
}

export class SidebarProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private bootstrapTimer?: NodeJS.Timeout;
  private resolving = false;
  private sessions: ChatSession[] = [];
  private activeSessionId = '';
  private streaming = false;
  private readonly sessionsKey = 'devmind.chatSessions.v1';
  private readonly activeSessionKey = 'devmind.activeChatSession.v1';
  private readonly intentKey = 'devmind.intent.v1';
  private readonly memoryKey = 'devmind.memory.v1';
  private intent: 'build' | 'debug' | 'refactor' | 'optimize' | 'secure' = 'build';
  private projectMemory = '';
  private readonly modeKey = 'devmind.mode.v1';
  private mode: 'agent' | 'ask' = 'agent';
  readonly tracker: ChangeTracker;
  readonly checkpoints: Checkpoints;
  readonly memory: MemoryStore;
  private inline: InlineDiff;
  private openedThisTurn = new Set<string>();
  private runner?: AgentRunner;
  private recorder = new Recorder();
  private mcp!: McpHub;
  private extra!: ExtraTools;
  private approvalMeta = new Map<string, ApprovalRequest>();
  private approvals = new Map<string, (ok: boolean) => void>();
  private changeTimer?: NodeJS.Timeout;

  constructor(
    private readonly context:      vscode.ExtensionContext,
    private readonly extensionUri: vscode.Uri,
    private readonly client:       DeepSeekClient,
    private readonly usage:        UsageTracker,
    private readonly dashboardUrl: string
  ) {
    this.mcp = new McpHub(this.context);
    this.extra = new ExtraTools(this.mcp, (req) => this.askApproval(req));
    setExtraLabel((n, a) => this.extra.label(n, a));
    this.mcp.changed(() => this.sendSettings());
    this.context.subscriptions.push({ dispose: () => { this.extra.dispose(); this.mcp.dispose(); } });
    this.loadSessions();
    this.intent = this.context.workspaceState.get<typeof this.intent>(this.intentKey, 'build');
    this.projectMemory = this.context.workspaceState.get<string>(this.memoryKey, '');
    this.mode = this.context.workspaceState.get<'agent' | 'ask'>(this.modeKey, 'agent');
    this.tracker = new ChangeTracker(() => vscode.workspace.workspaceFolders?.[0]?.uri);
    this.context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(ORIGINAL_SCHEME, this.tracker));
    this.tracker.onChanged(() => this.scheduleChangesPush());
    this.checkpoints = new Checkpoints(this.context);
    this.tracker.setBeforeWrite((uri, rel) => this.checkpoints.beforeWrite(uri, rel));
    this.memory = new MemoryStore(this.context);
    this.inline = new InlineDiff(this.tracker, this.context);
  }

  resolveWebviewView(view: vscode.WebviewView) {
    if (this.resolving) return;
    this.resolving = true;
    try {
      console.log('[DevMind] Sidebar resolveWebviewView called');
      this.view = view;
      view.webview.options = {
        enableScripts:      true,
        localResourceRoots: [this.extensionUri],
      };
      view.webview.html = this.buildHtml(view.webview);

      view.onDidDispose(() => {
        if (this.bootstrapTimer) clearTimeout(this.bootstrapTimer);
        this.view = undefined;
      });

      view.webview.onDidReceiveMessage(async (msg) => {
        switch (msg.type) {
          case 'chat':
            if ((msg.mode || this.mode) === 'agent') await this.handleAgent(msg.text, msg.attachments || [], msg.mentionedFiles || []);
            else await this.handleChat(msg.text, msg.attachments || [], msg.mentionedFiles || []);
            break;
          case 'setMode':         this.setMode(String(msg.mode || 'agent')); break;
          case 'agentApprove': {
            const id = String(msg.id || ''); const meta = this.approvalMeta.get(id);
            if (msg.always && meta) await rememberAllow(meta.kind, meta.key);
            this.resolveApproval(id, Boolean(msg.approved || msg.always));
            if (msg.always) this.sendSettings();
            break;
          }
          case 'getSettings':     await this.sendSettings(); break;
          case 'setSetting':      await this.setSetting(String(msg.key || ''), msg.value); break;
          case 'removeAllowed':   await this.removeAllowed(String(msg.list || ''), String(msg.value || '')); break;
          case 'mcpReload':       await this.mcp.reload(); await this.sendSettings(); break;
          case 'openMcpConfig':   await this.openMcpConfig(); break;
          case 'upgrade':         this.openUpgrade(String(msg.plan || 'pro')); break;
          case 'openBrowser':     await this.openBrowser(); break;
          case 'setDeep':         await this.context.globalState.update('devmind.deep', Boolean(msg.deep)); break;
          case 'agentDiff':       await this.tracker.showDiff(String(msg.path || '')); break;
          case 'agentKeep':       this.tracker.keep(msg.path ? String(msg.path) : undefined); break;
          case 'agentUndo':       await this.tracker.undo(msg.path ? String(msg.path) : undefined); break;
          case 'restoreCheckpoint': await this.restoreCheckpoint(String(msg.id || '')); break;
          case 'openMemories':    await this.memory.manage(); this.sendChatSettings(); break;
          case 'openRules':       await this.memory.openRules(vscode.workspace.workspaceFolders?.[0]?.uri); break;
          case 'slash':           await this.handleSlash(msg.command, msg.args || ''); break;
          case 'clear':           this.clearChat(); break;
          case 'insertCode':      await this.insertCodeWithDiff(msg.code, msg.description || 'Insert code'); break;
          case 'applyToFile':     await this.applyToFileWithDiff(msg.filePath, msg.content, msg.description); break;
          case 'getUsage':        this.sendUsage(); break;
          case 'getFileTree':     this.sendFileTree(); break;
          case 'searchFiles':     this.sendFileSearch(msg.query || ''); break;
          case 'readFile':        this.sendFileContent(msg.path); break;
          case 'openOnboarding':  vscode.commands.executeCommand('devmind.openOnboarding'); break;
          case 'openVoice':       vscode.env.openExternal(vscode.Uri.parse(this.dashboardUrl.replace(/\/$/, '') + '/voice')); break;
          case 'voiceStart':      await this.voiceStart(); break;
          case 'voiceStop':       await this.voiceStop(); break;
          case 'voiceCancel':     await this.recorder.cancel(); this.post({ type: 'voiceState', state: 'idle' }); break;
          case 'dropUris':        await this.handleDrop(Array.isArray(msg.uris) ? msg.uris.map(String) : []); break;
          case 'openDashboard':   vscode.env.openExternal(vscode.Uri.parse(this.dashboardUrl)); break;
          case 'setKey':          vscode.commands.executeCommand('devmind.setKey'); break;
          case 'signIn':          vscode.commands.executeCommand('devmind.signIn'); break;
          case 'agentPause':      this.runner?.pause(); break;
          case 'agentResume':     this.runner?.resume(); break;
          case 'stopGeneration':
            this.streaming = false;
            this.runner?.cancel();
            for (const id of [...this.approvals.keys()]) this.resolveApproval(id, false);
            break;
          case 'scaffold':        vscode.commands.executeCommand('devmind.scaffold'); break;
          case 'openFile':        this.openFileInEditor(msg.path); break;
          case 'newSession':      this.createSession(); break;
          case 'switchSession':   this.switchSession(String(msg.id || '')); break;
          case 'deleteSession':   this.deleteSession(String(msg.id || '')); break;
          case 'renameSession':   this.renameSession(String(msg.id || ''), String(msg.title || '')); break;
          case 'getSessions':     this.sendSessions(); break;
          case 'setIntent':       this.setIntent(String(msg.intent || 'build')); break;
          case 'setProjectMemory': this.setProjectMemory(String(msg.memory || '')); break;
          case 'getChatSettings': this.sendChatSettings(); break;
          case 'ready':           this.refresh(); break;
        }
      });

      this.usage.onChange(() => this.sendUsage());

      // Send bootstrap data after a short delay so the webview is ready.
      this.bootstrapTimer = setTimeout(() => {
        this.sendFileTree();
        this.sendUsage();
        this.post({ type: 'history', messages: this.getRenderableHistory() });
        this.sendSessions();
        this.sendChatSettings();
      }, 500);
      void this.syncRemotePreferences();
    } catch (err: any) {
      const message = String(err?.message || 'Unknown webview bootstrap error');
      console.error('[DevMind] Failed to resolve webview:', err);
      view.webview.html = `<html><body style="font-family:sans-serif;padding:16px;color:#e2e8f0;background:#0d1117">
        <h3>DevMind failed to open</h3>
        <p>${message.replace(/</g, '&lt;')}</p>
        <p>Try: <code>Developer: Reload Window</code> and reopen chat.</p>
      </body></html>`;
    } finally {
      this.resolving = false;
    }
  }

  refresh() {
    if (!this.view) return;
    setTimeout(() => {
      this.sendFileTree();
      this.sendUsage();
      this.post({ type: 'history', messages: this.getRenderableHistory() });
      this.sendSessions();
      this.sendChatSettings();
    }, 100);
  }

  // ── File tree ──────────────────────────────────────────────────────────────
  private sendFileTree() {
    const indexer = getIndexer();
    if (!indexer) return;
    const files = indexer.getFiles();
    this.post({
      type:  'fileTree',
      files: files.map(f => ({
        path:     f.path,
        name:     f.name,
        language: f.language,
        size:     f.size,
      })),
      rootPath: indexer.getRootPath(),
      summary:  indexer.getTreeSummary(40),
    });
  }

  // ── File search (for @ mention autocomplete) ──────────────────────────────
  private sendFileSearch(query: string) {
    const indexer = getIndexer();
    if (!indexer) { this.post({ type: 'fileSearchResults', results: [] }); return; }
    const results = indexer.searchFiles(query, 15).map(f => ({
      path:     f.path,
      name:     f.name,
      language: f.language,
    }));
    this.post({ type: 'fileSearchResults', results });
  }

  // ── Read file content and send to webview ─────────────────────────────────
  private sendFileContent(relPath: string) {
    const indexer = getIndexer();
    if (!indexer) return;
    const file = indexer.readFile(relPath);
    if (file) {
      this.post({ type: 'fileContent', path: relPath, name: file.name, content: file.content, language: file.language });
    }
  }

  // ── Open file in editor ───────────────────────────────────────────────────
  private async openFileInEditor(relPath: string) {
    const indexer = getIndexer();
    if (!indexer) return;
    const root    = indexer.getRootPath();
    const absPath = path.join(root, relPath);
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(absPath));
      await vscode.window.showTextDocument(doc, { preview: false });
    } catch {}
  }

  // ── Insert with diff (accept/reject) ─────────────────────────────────────
  private async insertCodeWithDiff(code: string, description: string) {
    const diffProvider = getDiffProvider();
    await diffProvider.insertWithDiff(code, description);
  }

  // ── Apply full file content with diff ─────────────────────────────────────
  private async applyToFileWithDiff(filePath: string, content: string, description: string) {
    const diffProvider = getDiffProvider();
    await diffProvider.applyToFileWithDiff(filePath, content, description);
  }

  // ── Slash command router ──────────────────────────────────────────────────
  private async handleSlash(command: string, args: string) {
    const map: Record<string, string> = {
      proposal:    'devmind.proposal.new',
      plan:        'devmind.proposal.open',
      nexttask:    'devmind.proposal.buildNext',
      clientupdate:'devmind.proposal.report',
      explain:     'devmind.explain',
      explainfile: 'devmind.explainFile',
      fix:         'devmind.fix',
      refactor:    'devmind.refactor',
      test:        'devmind.generateTests',
      tests:       'devmind.generateTests',
      scaffold:    'devmind.scaffold',
      verify:      'devmind.verifyWorkspace',
      autoheal:    'devmind.autoHeal',
      pr:          'devmind.prSummary',
      'implement-plan': 'devmind.implementPlan',
      auth:        'devmind.createAuth',
      crud:        'devmind.createCrud',
      api:         'devmind.createApi',
      schema:      'devmind.createSchema',
      admin:       'devmind.createAdmin',
      server:      'devmind.createServer',
      clear:       '',
    };

    if (command === 'clear') { this.clearChat(); return; }
    if (command === 'tree')  { this.sendFileTree(); this.post({ type: 'info', text: 'File tree refreshed.' }); return; }
    if (command === 'index') {
      const indexer = getIndexer();
      if (indexer) {
        await indexer.rebuild();
        this.sendFileTree();
        this.post({ type: 'info', text: 'Codebase re-indexed.' });
      }
      return;
    }

    if (command === 'generate' && args) {
      await this.handleChat(`Generate: ${args}`, [], []);
      return;
    }

    const vsCmd = map[command];
    if (vsCmd) {
      this.post({ type: 'info', text: `Running /${command}…` });
      await vscode.commands.executeCommand(vsCmd);
    } else {
      await this.handleChat(`/${command} ${args}`.trim(), [], []);
    }
  }

  // ── Main chat handler ──────────────────────────────────────────────────────
  private async handleChat(
    text:           string,
    attachments:    Attachment[],
    mentionedFiles: Array<{ path: string }>
  ) {
    const apiKey = getApiKey();
    if (!apiKey) {
      this.post({ type: 'error', text: 'Sign in to DevMind first: click Sign in at the top of this panel.' });
      return;
    }
    if (!this.usage.canComplete()) {
      this.post({ type: 'error', text: `Quota reached (${this.usage.getPlan()}). Upgrade at the DevMind dashboard.` });
      return;
    }

    this.streaming = true;

    const proj   = collectProjectContext();
    const file   = collectFileContext();
    const indexer = getIndexer();

    // Resolve @ mentioned files
    const resolvedMentions: Array<{ name: string; content: string }> = [];
    if (mentionedFiles.length && indexer) {
      for (const m of mentionedFiles.filter((x) => !x.path.endsWith('/')).slice(0, 8)) {
        const rf = indexer.readFile(m.path);
        if (rf) resolvedMentions.push({ name: m.path, content: rf.content });
      }
    }
    for (const m of mentionedFiles.filter((x) => x.path.endsWith('/')).slice(0, 4)) {
      resolvedMentions.push({ name: m.path, content: await this.folderContext(m.path) });
    }

    // Attachment context
    const attContext = attachments
      .filter(a => a.content)
      .map(a => `\n\n[Attached: ${a.name}]\n\`\`\`${a.language || ''}\n${a.content}\n\`\`\``)
      .join('');

    // Plain questions go as typed (Ask mode); slash commands get the expanded task prompt.
    const isCommand = text.trim().startsWith('/') || text.startsWith('Generate: ');
    const optimized = isCommand ? optimizePrompt(text, proj) : text;
    const fullText  = optimized + attContext;

    // Add codebase structure to first message if workspace is indexed
    let systemExtra = '';
    const history = this.getHistory();
    if (history.length === 0 && indexer && indexer.getFiles().length > 0) {
      systemExtra = '\n\n' + buildCodebaseSummary(indexer.getFiles().slice(0, 200), indexer.getRootPath());
    }

    // Auto-retrieve top relevant files when user did not explicitly @mention files.
    if (!resolvedMentions.length && indexer) {
      const localCandidates = indexer.searchRelevantFiles(text, 20)
        .map((f) => {
          const rf = indexer.readFile(f.path);
          return rf?.content ? { path: f.path, content: rf.content.slice(0, 2200) } : null;
        })
        .filter(Boolean) as Array<{ path: string; content: string }>;
      try {
        const ranked = await this.client.retrieveRelevant(text, localCandidates);
        for (const r of ranked.slice(0, 4)) {
          const rf = indexer.readFile(r.path);
          if (rf?.content) {
            resolvedMentions.push({ name: r.path, content: rf.content.slice(0, 5000) });
          }
        }
      } catch {
        for (const c of localCandidates.slice(0, 4)) {
          resolvedMentions.push({
            name: c.path,
            content: c.content.slice(0, 5000),
          });
        }
      }
    }
    const ctxPrompt = buildContextPrompt(proj, file, resolvedMentions);

    if (history.length === 0) {
      history.push({ role: 'user', content: `[CONTEXT]\n${ctxPrompt}${systemExtra}\n\n[QUESTION]\n${fullText}` });
    } else {
      history.push({ role: 'user', content: fullText });
    }
    this.persistSessions();
    this.updateSessionMetadataFromPrompt(text);

    this.post({ type: 'thinking', show: true });

    let reply = '';
    try {
      reply = await this.client.chat(
        history.map(h => ({ role: h.role as 'user' | 'assistant', content: h.content })),
        file?.language || proj.language || 'typescript',
        (token: string) => {
          if (this.streaming) this.post({ type: 'token', text: token });
        },
        this.intent,
        this.projectMemory,
        isCommand ? 'command' : 'ask'
      );
    } catch (err: any) {
      this.post({ type: 'thinking', show: false });
      const msg = String(err?.message || 'Request failed. Check connection and API key.');
      this.post({ type: 'error', text: msg });
      if (msg.toLowerCase().includes('api key is invalid') || msg.toLowerCase().includes('authentication failed')) {
        this.post({ type: 'warning', text: 'Your sign-in expired. Click Sign in to reconnect.' });
      }
      history.pop();
      this.persistSessions();
      this.streaming = false;
      return;
    }

    this.streaming = false;
    const polishedReply = improveAssistantReply(reply);
    history.push({ role: 'assistant', content: polishedReply });
    this.persistSessions();
    this.touchActiveSession();
    this.post({ type: 'done', text: polishedReply });
    this.sendSessions();
    this.usage.record();
    this.sendUsage();
  }

  // ── Helpers ────────────────────────────────────────────────────────────────
  private clearChat() {
    const active = this.getActiveSession();
    active.messages = [];
    active.agent = [];
    void this.checkpoints.clearSession(active.id);
    active.updatedAt = Date.now();
    this.streaming = false;
    this.persistSessions();
    this.sendSessions();
    this.post({ type: 'cleared' });
  }

  private loadSessions() {
    const saved = this.context.workspaceState.get<ChatSession[]>(this.sessionsKey, []);
    const active = this.context.workspaceState.get<string>(this.activeSessionKey, '');
    this.sessions = Array.isArray(saved) ? saved : [];
    if (!this.sessions.length) {
      const first = this.makeSession('New chat');
      this.sessions = [first];
      this.activeSessionId = first.id;
      this.persistSessions();
      return;
    }
    this.activeSessionId = this.sessions.some(s => s.id === active) ? active : this.sessions[0].id;
  }

  private persistSessions() {
    void this.context.workspaceState.update(this.sessionsKey, this.sessions);
    void this.context.workspaceState.update(this.activeSessionKey, this.activeSessionId);
  }

  private makeSession(title: string): ChatSession {
    return {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      title,
      updatedAt: Date.now(),
      messages: [],
    };
  }

  private getActiveSession(): ChatSession {
    const existing = this.sessions.find(s => s.id === this.activeSessionId);
    if (existing) return existing;
    const created = this.makeSession('New chat');
    this.sessions.unshift(created);
    this.activeSessionId = created.id;
    this.persistSessions();
    return created;
  }

  private getHistory(): ChatMsg[] {
    return this.getActiveSession().messages;
  }

  private getRenderableHistory(): ChatMsg[] {
    const maxMessages = 40;
    const maxChars = 12000;
    return this.getHistory().slice(-maxMessages).map((m) => {
      let content = String(m.content || '');
      const qIdx = content.indexOf('[QUESTION]\n');
      if (m.role === 'user' && qIdx >= 0) {
        content = content.slice(qIdx + 11).trim();
      }
      if (content.length > maxChars) {
        content = content.slice(0, maxChars) + '\n\n...truncated for UI performance...';
      }
      return { role: m.role, content, checkpoint: m.checkpoint };
    });
  }

  private createSession() {
    const next = this.makeSession('New chat');
    this.sessions.unshift(next);
    this.activeSessionId = next.id;
    this.persistSessions();
    this.sendSessions();
    this.post({ type: 'cleared' });
  }

  private switchSession(id: string) {
    if (!id || !this.sessions.some(s => s.id === id)) return;
    this.activeSessionId = id;
    this.persistSessions();
    this.sendSessions();
    this.post({ type: 'history', messages: this.getRenderableHistory() });
  }

  private deleteSession(id: string) {
    if (!id) return;
    if (this.sessions.length === 1) {
      this.clearChat();
      return;
    }
    this.sessions = this.sessions.filter(s => s.id !== id);
    if (!this.sessions.some(s => s.id === this.activeSessionId)) {
      this.activeSessionId = this.sessions[0].id;
    }
    this.persistSessions();
    this.sendSessions();
    this.post({ type: 'history', messages: this.getRenderableHistory() });
  }

  private renameSession(id: string, title: string) {
    const clean = title.trim().slice(0, 40);
    if (!clean) return;
    const s = this.sessions.find(x => x.id === id);
    if (!s) return;
    s.title = clean;
    s.updatedAt = Date.now();
    this.persistSessions();
    this.sendSessions();
  }

  private touchActiveSession() {
    const s = this.getActiveSession();
    s.updatedAt = Date.now();
  }

  private updateSessionMetadataFromPrompt(text: string) {
    const s = this.getActiveSession();
    if (s.title === 'New chat') {
      s.title = text.trim().replace(/\s+/g, ' ').slice(0, 34) || 'New chat';
    }
    s.updatedAt = Date.now();
  }

  private sendSessions() {
    const sessions = [...this.sessions]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(s => ({
        id: s.id,
        title: s.title,
        updatedAt: s.updatedAt,
        messageCount: s.messages.length,
      }));
    this.post({ type: 'sessions', sessions, activeId: this.activeSessionId });
  }


  // ── Agent mode (Cursor-style) ─────────────────────────────────────────────

  private async restoreCheckpoint(id: string) {
    if (this.runner) { this.post({ type: 'warning', text: 'Stop the agent before restoring a checkpoint.' }); return; }
    const meta = this.checkpoints.get(id);
    if (!meta) { this.post({ type: 'warning', text: 'That checkpoint is no longer available.' }); return; }
    const later = this.checkpoints.forSession(meta.sessionId).filter((m) => m.createdAt >= meta.createdAt);
    const fileCount = new Set(later.flatMap((m) => m.files)).size;
    const ok = await vscode.window.showWarningMessage(
      `Restore to before "${meta.label.slice(0, 60)}"?`,
      { modal: true, detail: `${fileCount} file${fileCount === 1 ? '' : 's'} go back to how they were, and this message and everything after it is removed from the chat.` },
      'Restore');
    if (ok !== 'Restore') return;
    const res = await this.checkpoints.restore(id);
    if (!res) return;
    const session = this.sessions.find((s) => s.id === meta.sessionId) || this.getActiveSession();
    session.messages = session.messages.slice(0, meta.msgIndex);
    session.agent = (session.agent || []).slice(0, Math.min(meta.agentIndex, (session.agent || []).length));
    this.persistSessions();
    await this.tracker.resync();
    this.post({ type: 'history', messages: this.getRenderableHistory() });
    this.post({ type: 'info', text: `Restored ${res.restored.length} file${res.restored.length === 1 ? '' : 's'} to the checkpoint.` });
    this.post({ type: 'restoreText', text: meta.label });
    this.sendSessions();
  }

  private setMode(mode: string) {
    this.mode = mode === 'ask' ? 'ask' : 'agent';
    void this.context.workspaceState.update(this.modeKey, this.mode);
    this.sendChatSettings();
  }

  private resolveApproval(id: string, ok: boolean) {
    this.approvalMeta.delete(id);
    const fn = this.approvals.get(id);
    if (fn) { this.approvals.delete(id); fn(ok); }
  }

  private scheduleChangesPush() {
    if (this.changeTimer) clearTimeout(this.changeTimer);
    this.changeTimer = setTimeout(async () => {
      this.post({ type: 'agentChanges', files: await this.tracker.summary() });
    }, 120);
  }

  // ── Approvals: commands, browser, MCP tools ─────────────────────────
  private askApproval(req: ApprovalRequest): Promise<boolean> {
    const id = `ap_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    this.approvalMeta.set(id, req);
    this.post({ type: 'agentApproval', id, kind: req.kind, title: req.title, detail: req.detail, key: req.key });
    return new Promise<boolean>((resolve) => this.approvals.set(id, resolve));
  }

  // ── Settings view in the chat ───────────────────────────────────────
  /** DevMind: Open Browser */
  async openBrowser(url?: string) {
    try { await this.extra.openPanel(url); } catch (e: any) { vscode.window.showErrorMessage(String(e?.message || e)); }
  }

  private async sendSettings() {
    const c = vscode.workspace.getConfiguration('devmind');
    this.post({
      type: 'settings',
      data: {
        plan: this.usage.getPlan(), remaining: this.usage.getRemaining(), signedIn: Boolean(getApiKey()),
        commands: commandMode(), browser: browserMode(), mcpMode: mcpMode(),
        allowedCommands: allowedCommands(), allowedTools: allowedTools(),
        browserEnabled: c.get<boolean>('browser.enabled', true), browserView: browserView(),
        voiceLanguage: c.get<string>('voiceLanguage', 'auto'), replyLanguage: c.get<string>('replyLanguage', 'english'),
        inline: c.get<boolean>('enableInline', true),
        mcp: this.mcp.status(),
      },
    });
  }

  private async setSetting(key: string, value: any) {
    const allowed: Record<string, (v: any) => boolean> = {
      'permissions.commands': (v) => ['ask', 'safe', 'always'].includes(v),
      'permissions.browser': (v) => ['ask', 'always'].includes(v),
      'permissions.mcp': (v) => ['ask', 'always'].includes(v),
      'browser.enabled': (v) => typeof v === 'boolean',
      'browser.view': (v) => ['tab', 'window', 'background'].includes(v),
      'voiceLanguage': (v) => ['auto', 'en', 'hi'].includes(v),
      'replyLanguage': (v) => ['english', 'hindi', 'hinglish'].includes(v),
      'enableInline': (v) => typeof v === 'boolean',
    };
    if (!allowed[key]?.(value)) return;
    await vscode.workspace.getConfiguration('devmind').update(key, value, vscode.ConfigurationTarget.Global);
    await this.sendSettings();
  }

  private async removeAllowed(list: string, value: string) {
    const key = list === 'tools' ? 'permissions.allowedTools' : 'permissions.allowedCommands';
    const cur = vscode.workspace.getConfiguration('devmind').get<string[]>(key, []) || [];
    await vscode.workspace.getConfiguration('devmind').update(key, cur.filter((x) => x !== value), vscode.ConfigurationTarget.Global);
    await this.sendSettings();
  }

  private async openMcpConfig() {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!root) { await vscode.commands.executeCommand('workbench.action.openSettingsJson'); return; }
    const uri = vscode.Uri.joinPath(root, '.devmind', 'mcp.json');
    try { await vscode.workspace.fs.stat(uri); } catch {
      const sample = { mcpServers: { github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_PERSONAL_ACCESS_TOKEN: '${env:GITHUB_TOKEN}' } } } };
      await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(JSON.stringify(sample, null, 2) + '\n'));
    }
    await vscode.window.showTextDocument(uri);
  }

  /** Opens checkout for a plan on the website; the plan updates here when you come back. */
  private openUpgrade(plan: string) {
    const p = ['solo', 'pro', 'team'].includes(plan) ? plan : 'pro';
    void vscode.env.openExternal(vscode.Uri.parse(`${this.dashboardUrl.replace(/\/$/, '')}/billing?plan=${p}&from=editor`));
    const sub = vscode.window.onDidChangeWindowState((st) => {
      if (st.focused) { sub.dispose(); void vscode.commands.executeCommand('devmind.syncPlan').then(() => this.sendSettings(), () => undefined); }
    });
  }

  // ── Rating prompt ──────────────────────────────────────────────────
  // Asked once after DevMind has finished several real tasks, never mid-task. "Not now" asks once more much later.
  private async maybeAskForRating(final: string) {
    if (!final || final.startsWith('_Stopped')) return;
    const st = this.context.globalState;
    const done = (st.get<number>('devmind.rating.tasks', 0) || 0) + 1;
    await st.update('devmind.rating.tasks', done);
    const stage = st.get<string>('devmind.rating.stage', 'new');
    if (stage === 'done' || (stage === 'new' && done < 6) || (stage === 'later' && done < 40)) return;
    await st.update('devmind.rating.stage', stage === 'new' ? 'later' : 'done');
    const pick = await vscode.window.showInformationMessage(
      'Is DevMind helping? A quick rating helps other developers find it.', 'Rate DevMind', 'Not now');
    if (pick !== 'Rate DevMind') return;
    await st.update('devmind.rating.stage', 'done');
    // Cursor, Windsurf and other forks install from Open VSX; VS Code installs from the Marketplace.
    const vsCode = /visual studio code/i.test(vscode.env.appName);
    const url = vsCode
      ? 'https://marketplace.visualstudio.com/items?itemName=singhji-tech.devmind-agent&ssr=false#review-details'
      : 'https://open-vsx.org/extension/singhji-tech/devmind-agent/reviews';
    void vscode.env.openExternal(vscode.Uri.parse(url));
  }

  // ── Voice input, recorded on this computer ─────────────────────────
  private async voiceStart() {
    if (!getApiKey()) { this.post({ type: 'voiceState', state: 'error', message: 'Sign in to use voice input.' }); return; }
    try {
      await this.recorder.start(() => void this.voiceStop());
      this.post({ type: 'voiceState', state: 'recording' });
    } catch (e: any) {
      this.post({ type: 'voiceState', state: 'error', message: e?.message || 'Couldn\'t start recording.', browser: e instanceof NoRecorderError });
    }
  }

  private async voiceStop() {
    if (!this.recorder.recording) return;
    this.post({ type: 'voiceState', state: 'transcribing' });
    try {
      const rec = await this.recorder.stop();
      if (!rec) { this.post({ type: 'voiceState', state: 'error', message: 'Nothing was recorded. Check your microphone and try again.' }); return; }
      if (rec.wav.length > 9_500_000) { this.post({ type: 'voiceState', state: 'error', message: 'That recording is too long. Keep it under 3 minutes.' }); return; }
      const lang = vscode.workspace.getConfiguration('devmind').get<string>('voiceLanguage', 'auto');
      const r = await this.client.transcribe(rec.wav.toString('base64'), 'audio/wav', lang === 'auto' ? undefined : lang);
      if (!r.text) { this.post({ type: 'voiceState', state: 'error', message: 'No speech was heard. Try again a little closer to the mic.' }); return; }
      this.post({ type: 'voiceText', text: r.text });
      this.post({ type: 'voiceState', state: 'idle' });
    } catch (e: any) {
      this.post({ type: 'voiceState', state: 'error', message: e?.message || 'Couldn\'t turn the recording into text.' });
    }
  }

  // ── Drag and drop: files and folders become context ─────────────────
  private async handleDrop(uris: string[]) {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    const mentions: Array<{ path: string; name: string }> = [];
    const attachments: Array<{ type: string; name: string; content: string }> = [];
    let skipped = 0;
    for (const raw of uris.slice(0, 40)) {
      let uri: vscode.Uri;
      try { uri = vscode.Uri.parse(raw.trim(), true); } catch { continue; }
      if (uri.scheme !== 'file' && uri.scheme !== 'vscode-remote') continue;
      let stat: vscode.FileStat;
      try { stat = await vscode.workspace.fs.stat(uri); } catch { continue; }
      const isDir = (stat.type & vscode.FileType.Directory) !== 0;
      const rel = root ? path.relative(root.fsPath, uri.fsPath).replace(/\\/g, '/') : '..';
      const inside = root && !rel.startsWith('..') && !path.isAbsolute(rel);
      if (inside) {
        mentions.push({ path: isDir ? (rel ? rel + '/' : './') : rel, name: path.basename(uri.fsPath) + (isDir ? '/' : '') });
        continue;
      }
      // Outside the project: read text files in as attachments.
      const files = isDir ? await this.listFolder(uri, 25) : [uri];
      for (const f of files) {
        if (attachments.length >= 25) { skipped++; continue; }
        try {
          const st = await vscode.workspace.fs.stat(f);
          if (st.size > 300_000) { skipped++; continue; }
          const text = new TextDecoder().decode(await vscode.workspace.fs.readFile(f));
          if (text.includes('\u0000')) { skipped++; continue; }
          attachments.push({ type: 'file', name: isDir ? path.relative(path.dirname(uri.fsPath), f.fsPath).replace(/\\/g, '/') : path.basename(f.fsPath), content: text });
        } catch { skipped++; }
      }
    }
    this.post({ type: 'addContext', mentions, attachments, skipped });
  }

  private async listFolder(dir: vscode.Uri, limit: number): Promise<vscode.Uri[]> {
    const out: vscode.Uri[] = [];
    const skip = new Set(['node_modules', '.git', 'dist', 'out', 'build', '.next', 'coverage', '__pycache__', '.venv', 'venv', 'vendor']);
    const walk = async (d: vscode.Uri, depth: number) => {
      if (out.length >= limit || depth > 6) return;
      let entries: [string, vscode.FileType][] = [];
      try { entries = await vscode.workspace.fs.readDirectory(d); } catch { return; }
      for (const [n, t] of entries) {
        if (out.length >= limit) return;
        if (skip.has(n) || n.startsWith('.')) continue;
        const u = vscode.Uri.joinPath(d, n);
        if (t & vscode.FileType.Directory) await walk(u, depth + 1); else out.push(u);
      }
    };
    await walk(dir, 0);
    return out;
  }

  /** A dropped or @-mentioned folder: list its files so the agent can open what it needs. */
  private async folderContext(rel: string): Promise<string> {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!root) return '';
    const clean = rel.replace(/\/+$/, '');
    const files = await this.listFolder(clean && clean !== '.' ? vscode.Uri.joinPath(root, clean) : root, 300);
    const list = files.map((f) => path.relative(root.fsPath, f.fsPath).replace(/\\/g, '/'));
    return `\n<folder path="${clean || '.'}" files="${list.length}">\n${list.join('\n')}\n</folder>`;
  }

  private async buildAgentRequest(text: string, attachments: Attachment[], mentionedFiles: Array<{ path: string }>, firstTurn: boolean) {
    const root = vscode.workspace.workspaceFolders![0];
    const parts: string[] = [text];
    if (firstTurn) {
      let listing = '';
      try {
        const entries = await vscode.workspace.fs.readDirectory(root.uri);
        listing = entries
          .filter(([n]) => !['node_modules', '.git', 'dist', 'out'].includes(n))
          .slice(0, 80).map(([n, t]) => (t & vscode.FileType.Directory ? n + '/' : n)).join(', ');
      } catch { /* ignore */ }
      parts.push(`\n\n<workspace>\nName: ${root.name}\nPlatform: ${process.platform}\nTop level: ${listing}\n</workspace>`);
    }
    const ed = vscode.window.activeTextEditor;
    if (ed && ed.document.uri.scheme === 'file') {
      const rel = vscode.workspace.asRelativePath(ed.document.uri, false);
      const sel = ed.selection;
      const selected = sel.isEmpty ? '' : ed.document.getText(sel).slice(0, 12000);
      parts.push(`\n<active_file path="${rel}" cursor_line="${sel.active.line + 1}">${selected ? `\nSelected lines ${sel.start.line + 1}-${sel.end.line + 1}:\n${selected}\n` : ''}</active_file>`);
    }
    const indexer = getIndexer();
    for (const m of mentionedFiles.filter((x) => x.path.endsWith('/')).slice(0, 6)) parts.push(await this.folderContext(m.path));
    for (const m of mentionedFiles.filter((x) => !x.path.endsWith('/')).slice(0, 12)) {
      const rf = indexer?.readFile(m.path);
      if (rf) parts.push(`\n<file path="${m.path}">\n${rf.content.slice(0, 40000)}\n</file>`);
    }
    for (const a of attachments.filter((x) => x.content && x.type !== 'image').slice(0, 8)) {
      parts.push(`\n<attachment name="${a.name}">\n${a.content.slice(0, 40000)}\n</attachment>`);
    }
    const images = attachments.filter((x) => x.type === 'image' && /^data:image\/(png|jpeg|webp|gif);base64,/.test(x.content)).slice(0, 4);
    if (!images.length) return parts.join('');
    return [{ type: 'text' as const, text: parts.join('') + `\n(${images.length} image${images.length > 1 ? 's' : ''} attached: ${images.map((i) => i.name).join(', ')})` },
      ...images.map((i) => ({ type: 'image_url' as const, image_url: { url: i.content } }))];
  }

  private async handleAgent(text: string, attachments: Attachment[], mentionedFiles: Array<{ path: string }>) {
    if (!getApiKey()) {
      this.post({ type: 'error', text: 'Sign in to DevMind first: click Sign in at the top of this panel.' });
      return;
    }
    const root = vscode.workspace.workspaceFolders?.[0];
    if (!root) {
      this.post({ type: 'error', text: 'Open a folder first. Agent mode works on a workspace folder (or switch to Ask mode).' });
      return;
    }
    if (this.runner) {
      // Sent while the agent is working: hand it to the agent as guidance for its next step.
      this.runner.addNote(text);
      const s0 = this.getActiveSession();
      s0.messages.push({ role: 'user', content: text });
      this.persistSessions();
      this.post({ type: 'agentNoteQueued' });
      return;
    }

    const session = this.getActiveSession();
    const history: AgentMessage[] = session.agent ? [...session.agent] : [];
    const snapshot = history.length;
    const cp = this.checkpoints.begin(session.id, text, session.messages.length, snapshot);
    this.openedThisTurn.clear();
    session.messages.push({ role: 'user', content: text, checkpoint: cp.id });
    this.updateSessionMetadataFromPrompt(text);
    this.persistSessions();

    const content = await this.buildAgentRequest(text, attachments, mentionedFiles, snapshot === 0);
    this.post({ type: 'agentStart', checkpoint: cp.id });
    const rules = await this.memory.rulesPrompt(root.uri);
    if (rules.files.length && snapshot === 0) this.post({ type: 'info', text: `Following project rules from ${rules.files.join(', ')}` });
    this.runner = new AgentRunner(this.client, this.tracker, root.uri, {
      text: (md) => this.post({ type: 'agentText', text: md }),
      step: (id, title, status, detail) => this.post({ type: 'agentStep', id, title, status, detail }),
      changes: (files) => this.post({ type: 'agentChanges', files }),
      remember: async (t, s) => { await this.memory.add(t, s); this.sendChatSettings(); },
      paused: (p) => this.post({ type: 'agentPaused', paused: p }),
      todos: (list) => this.post({ type: 'agentTodos', list }),
      fileEdited: (rel) => {
        if (!rel || this.openedThisTurn.size >= 3 || this.openedThisTurn.has(rel)) return;
        this.openedThisTurn.add(rel);
        const uri = vscode.Uri.joinPath(root.uri, rel);
        void vscode.window.showTextDocument(uri, { preview: true, preserveFocus: true, viewColumn: vscode.ViewColumn.One }).then(undefined, () => undefined);
      },
      approveCommand: (command, cwd) => {
        if (commandAllowed(command)) return Promise.resolve(true);
        return this.askApproval({ kind: 'command', key: commandKey(command), title: 'Run this command?', detail: command + (cwd && cwd !== '.' ? `\n(in ${cwd})` : '') });
      },
      image: (stepId, url) => this.post({ type: 'agentImage', id: stepId, url }),
    });

    try {
      void this.extra.index.ensure();
      await Promise.race([this.mcp.ensure(true), new Promise((r) => setTimeout(r, 20_000))]);
      const final = await this.runner.run(history, content, {
        intent: this.intent, projectMemory: this.projectMemory, rules: rules.text, memories: this.memory.memoriesPrompt(), extra: this.extra,
        deep: this.context.globalState.get<boolean>('devmind.deep', false),
      });
      session.agent = compactHistory(history);
      session.messages.push({ role: 'assistant', content: final });
      this.post({ type: 'agentFinal', text: final });
      this.usage.record();
      void this.maybeAskForRating(final);
    } catch (err: any) {
      session.agent = compactHistory(history.slice(0, snapshot));
      const msg = String(err?.message || 'Agent request failed.');
      this.post({ type: 'agentFinal', text: '' });
      this.post({ type: 'error', text: msg });
    } finally {
      this.checkpoints.end();
      this.runner = undefined;
      for (const id of [...this.approvals.keys()]) this.resolveApproval(id, false);
      this.touchActiveSession();
      this.persistSessions();
      this.sendSessions();
      this.sendUsage();
      this.scheduleChangesPush();
    }
  }

  private setIntent(intent: string) {
    const allowed = new Set(['build', 'debug', 'refactor', 'optimize', 'secure']);
    const next = allowed.has(intent) ? intent as typeof this.intent : 'build';
    this.intent = next;
    void this.context.workspaceState.update(this.intentKey, this.intent);
    this.sendChatSettings();
  }

  private setProjectMemory(memory: string) {
    this.projectMemory = memory.slice(0, 12000);
    void this.context.workspaceState.update(this.memoryKey, this.projectMemory);
  }

  private sendChatSettings() {
    this.post({ type: 'deepState', deep: this.context.globalState.get<boolean>('devmind.deep', false) });
    this.post({
      type: 'chatSettings',
      intent: this.intent,
      mode: this.mode,
      memoryCount: this.memory.list().length,
      hasProjectMemory: Boolean(this.projectMemory.trim()),
    });
  }

  private async syncRemotePreferences() {
    try {
      const pref = await this.client.getPreferences();
      if (pref?.defaultIntent) {
        this.intent = pref.defaultIntent;
        void this.context.workspaceState.update(this.intentKey, this.intent);
      }
      if (typeof pref?.projectMemory === 'string') {
        this.projectMemory = pref.projectMemory.slice(0, 12000);
        void this.context.workspaceState.update(this.memoryKey, this.projectMemory);
      }
      this.sendChatSettings();
    } catch {
      // Keep local settings when server prefs are unavailable.
    }
  }

  private sendUsage() {
    const apiKey = getApiKey();
    let proj;
    try { proj = collectProjectContext(); } catch { proj = { framework: '', language: 'typescript', database: 'none', authSystem: 'none' } as any; }
    const indexer = getIndexer();
    this.post({
      type:        'usage',
      remaining:   this.usage.getRemaining(),
      plan:        this.usage.getPlan(),
      hasApiKey:   Boolean(apiKey),
      language:    proj.language,
      framework:   proj.framework,
      database:    proj.database,
      authSystem:  proj.authSystem,
      fileCount:   indexer?.getFiles().length || 0,
    });
  }

  private post(msg: object) { this.view?.webview.postMessage(msg); }

  /** Open the panel and send a prompt to Agent mode as if the user typed it. */
  public async runAgentTask(text: string) {
    await vscode.commands.executeCommand('devmind.chatView.focus');
    for (let i = 0; i < 40 && !this.view; i++) await new Promise(r => setTimeout(r, 100));
    if (!this.view) { vscode.window.showWarningMessage('Open the DevMind panel and try again.'); return; }
    await new Promise(r => setTimeout(r, 300));
    this.post({ type: 'runPrompt', text, mode: 'agent' });
  }

  /** Put text into the chat box without sending it. Used by voice input and links. */
  public async fillPrompt(text: string) {
    await vscode.commands.executeCommand('devmind.chatView.focus');
    for (let i = 0; i < 40 && !this.view; i++) await new Promise(r => setTimeout(r, 100));
    if (!this.view) { vscode.window.showWarningMessage('Open the DevMind panel and try again.'); return; }
    await new Promise(r => setTimeout(r, 300));
    this.post({ type: 'fillPrompt', text });
  }

  // ── Build HTML ─────────────────────────────────────────────────────────────
  private buildHtml(webview: vscode.Webview): string {
    const logoUri   = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'assets', 'logo.png')).toString();
    const apiKey    = getApiKey();
    const cspSource = webview.cspSource;

    const candidates = [
      path.join(this.extensionUri.fsPath, 'src',  'webview', 'chat.html'),
      path.join(this.extensionUri.fsPath, 'dist', 'webview', 'chat.html'),
    ];
    let html = '';
    for (const p of candidates) {
      if (fs.existsSync(p)) { html = fs.readFileSync(p, 'utf8'); break; }
    }
    if (!html) {
      return `<html><body style="color:#e2e8f0;font-family:sans-serif;padding:20px">
        <h3>DevMind chat failed to load</h3>
        <p>Run <code>npm run build</code> in the extension folder and reload VS Code.</p>
      </body></html>`;
    }
    return html
      .replace(/__HAS_API_KEY__/g, Boolean(apiKey) ? 'true' : 'false')
      .replace(/__CSP_SOURCE__/g,  cspSource)
      .replace(/__LOGO_URI__/g,    logoUri);
  }
}
