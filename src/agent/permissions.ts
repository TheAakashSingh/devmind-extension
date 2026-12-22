import * as vscode from 'vscode';

// What the agent may do without asking. Read by every tool that touches more than files.
//   commands: 'ask' every time, 'safe' runs read-only checks (tests, builds, lint, git status) without asking, 'always' never asks
//   browser / mcp: 'ask' the first time per site or tool, 'always' never asks
// "Always allow" on an approval card adds an entry to the matching allow list.

export type CommandMode = 'ask' | 'safe' | 'always';
export type ToolMode = 'ask' | 'always';
export type ApprovalKind = 'command' | 'browser' | 'mcp';

const cfg = () => vscode.workspace.getConfiguration('devmind');

export function commandMode(): CommandMode {
  const v = cfg().get<string>('permissions.commands', '');
  if (v === 'ask' || v === 'safe' || v === 'always') return v;
  return cfg().get<boolean>('agent.autoRunCommands', false) ? 'always' : 'ask'; // older setting
}
export const browserMode = (): ToolMode => (cfg().get<string>('permissions.browser', 'ask') === 'always' ? 'always' : 'ask');
export const mcpMode = (): ToolMode => (cfg().get<string>('permissions.mcp', 'ask') === 'always' ? 'always' : 'ask');
export const allowedCommands = (): string[] => cfg().get<string[]>('permissions.allowedCommands', []) || [];
export const allowedTools = (): string[] => cfg().get<string[]>('permissions.allowedTools', []) || [];

// Commands that only read, build or test. Anything chained with these is checked segment by segment.
const SAFE: RegExp[] = [
  /^(npm|pnpm|yarn|bun)\s+(test|run\s+(test|build|lint|typecheck|type-check|check|format:check)|ls|list|outdated|why)\b/,
  /^(npm|pnpm|yarn|bun)\s+(-v|--version)$/,
  /^npx\s+(tsc|eslint|prettier\s+--check|vitest\s+run|jest|playwright\s+test)\b/,
  /^(tsc|eslint|vitest\s+run|jest|pytest|ruff|mypy|flake8|black\s+--check)\b/,
  /^python3?\s+-m\s+(pytest|unittest|mypy|ruff|compileall)\b/,
  /^(go\s+(test|build|vet)|cargo\s+(test|build|check|clippy)|dotnet\s+(build|test)|mvn\s+(-q\s+)?(test|compile)|gradle\s+(test|build)|\.\/gradlew\s+(test|build))\b/,
  /^git\s+(status|diff|log|show|branch|remote\s+-v|rev-parse)\b/,
  /^(ls|pwd|cat|head|tail|wc|grep|rg|find|tree|echo|node\s+-v|python3?\s+--version|which|where)\b/,
];
const DANGER = /(\brm\s|\brmdir\b|\bdel\b|\bsudo\b|\bchmod\b|\bchown\b|\bmkfs\b|\bdd\s|>\s*\/|\bcurl\b.*\|\s*(sh|bash)|\bgit\s+(push|reset|clean|checkout\s+--)|\bnpm\s+publish\b|\bdrop\s+table\b)/i;

function segments(cmd: string): string[] {
  return cmd.split(/&&|\|\||;|\|/).map((s) => s.trim()).filter(Boolean);
}

export function isSafeCommand(cmd: string): boolean {
  if (DANGER.test(cmd) || /[<>`$]\(|`/.test(cmd) || /(^|\s)>{1,2}\s*\S/.test(cmd)) return false;
  return segments(cmd).every((s) => SAFE.some((r) => r.test(s)));
}

function allowListed(cmd: string): boolean {
  const list = allowedCommands();
  if (!list.length || DANGER.test(cmd)) return false;
  return segments(cmd).every((s) => list.some((p) => s === p || s.startsWith(p + ' ')) || SAFE.some((r) => r.test(s)));
}

/** True when the command can run without asking. */
export function commandAllowed(cmd: string): boolean {
  const mode = commandMode();
  if (mode === 'always') return true;
  if (allowListed(cmd)) return true;
  return mode === 'safe' && isSafeCommand(cmd);
}

/** The prefix "Always allow" saves for a command: "npm test", "npm run build", "pytest". */
export function commandKey(cmd: string): string {
  const t = segments(cmd)[0]?.split(/\s+/) || [];
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(t[0]) && t[1] === 'run' && t[2]) return t.slice(0, 3).join(' ');
  if (['npx', 'python', 'python3', 'go', 'cargo', 'dotnet', 'git', 'npm', 'pnpm', 'yarn', 'bun'].includes(t[0]) && t[1]) return t.slice(0, 2).join(' ');
  return t[0] || cmd;
}

export function toolAllowed(kind: 'browser' | 'mcp', key: string): boolean {
  if ((kind === 'browser' ? browserMode() : mcpMode()) === 'always') return true;
  return allowedTools().includes(`${kind}:${key}`);
}

export async function rememberAllow(kind: ApprovalKind, key: string) {
  const target = vscode.ConfigurationTarget.Global;
  if (kind === 'command') {
    const list = allowedCommands();
    if (!list.includes(key)) await cfg().update('permissions.allowedCommands', [...list, key], target);
  } else {
    const list = allowedTools(); const k = `${kind}:${key}`;
    if (!list.includes(k)) await cfg().update('permissions.allowedTools', [...list, k], target);
  }
}
