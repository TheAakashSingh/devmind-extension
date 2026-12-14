import * as vscode from 'vscode';

// The API key lives in VS Code's SecretStorage (OS keychain), not in settings.json,
// so it isn't synced via Settings Sync or readable by other extensions.
const SECRET_ID = 'devmind.apiKey';
let secrets: vscode.SecretStorage | undefined;
let cached = '';
const listeners: Array<(key: string) => void> = [];

export function getApiKey(): string {
  return cached;
}

export function onApiKeyChanged(fn: (key: string) => void) {
  listeners.push(fn);
}

export async function setApiKey(key: string): Promise<void> {
  cached = (key || '').trim();
  if (secrets) {
    if (cached) await secrets.store(SECRET_ID, cached);
    else await secrets.delete(SECRET_ID);
  }
  listeners.forEach((fn) => fn(cached));
}

/** Moves a key typed into settings.json (old versions, or by hand) into SecretStorage. */
export async function migrateKeyFromSettings(): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('devmind');
  const legacy = (cfg.get<string>('apiKey', '') || '').trim();
  if (!legacy) return;
  await setApiKey(legacy);
  const targets = [vscode.ConfigurationTarget.Global, vscode.ConfigurationTarget.Workspace, vscode.ConfigurationTarget.WorkspaceFolder];
  for (const t of targets) {
    try { await cfg.update('apiKey', undefined, t); } catch { /* target not available */ }
  }
}

export async function initApiKeyStore(context: vscode.ExtensionContext): Promise<string> {
  secrets = context.secrets;
  cached = ((await secrets.get(SECRET_ID)) || '').trim();
  await migrateKeyFromSettings();
  context.subscriptions.push(
    secrets.onDidChange(async (e) => {
      if (e.key !== SECRET_ID) return;
      const next = ((await secrets!.get(SECRET_ID)) || '').trim();
      if (next !== cached) { cached = next; listeners.forEach((fn) => fn(cached)); }
    })
  );
  return cached;
}
