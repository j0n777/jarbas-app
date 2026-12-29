import { type ChildProcess, spawn as nodeSpawn } from 'node:child_process';
import path from 'node:path';
import { minimalEnv } from './env';
import { system32 } from './process';

/** The notification text (and tag/group/expiry) reach the fixed scripts below only through these variables. */
export const NOTIFY_TITLE_ENV = 'JARBAS_NOTIFY_TITLE';
export const NOTIFY_BODY_ENV = 'JARBAS_NOTIFY_BODY';
export const NOTIFY_TAG_ENV = 'JARBAS_NOTIFY_TAG';
export const NOTIFY_GROUP_ENV = 'JARBAS_NOTIFY_GROUP';
export const NOTIFY_EXPIRES_ENV = 'JARBAS_NOTIFY_EXPIRES_MS';

const MAX_TITLE = 100;
const MAX_BODY = 500;
const NOTIFY_TIMEOUT_MS = 15_000;
/** Toast tags/groups: short and plain (Windows 10 before 1703 caps them at 16 characters). */
const SAFE_TAG = /^[A-Za-z0-9_-]{1,16}$/;
/** Windows PowerShell's own AppUserModelID: lets an unpackaged process show a toast. */
const POWERSHELL_APP_ID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';
const LOAD_WINRT = '[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]';

/**
 * Fixed script: reads everything from the environment and builds the toast with CreateTextNode (escaped by the
 * XML DOM), so no notification text is ever parsed as PowerShell or as XML. Optional tag/group (so the toast can be
 * withdrawn from the history later) and expiration (the toast leaves the Action Center by itself).
 */
const WINDOWS_SHOW_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  LOAD_WINRT,
  '$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)',
  "$texts = $xml.GetElementsByTagName('text')",
  `[void]$texts.Item(0).AppendChild($xml.CreateTextNode([string]$env:${NOTIFY_TITLE_ENV}))`,
  `[void]$texts.Item(1).AppendChild($xml.CreateTextNode([string]$env:${NOTIFY_BODY_ENV}))`,
  '$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)',
  `$tag = [string]$env:${NOTIFY_TAG_ENV}`,
  'if ($tag) { $toast.Tag = $tag }',
  `$group = [string]$env:${NOTIFY_GROUP_ENV}`,
  'if ($group) { $toast.Group = $group }',
  '$ms = 0',
  `if ([int]::TryParse([string]$env:${NOTIFY_EXPIRES_ENV}, [ref]$ms) -and $ms -gt 0) { $toast.ExpirationTime = [DateTimeOffset]::Now.AddMilliseconds($ms) }`,
  `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${POWERSHELL_APP_ID}').Show($toast)`,
].join('\n');

/** Second fixed script: removes a toast (by tag and group) from the notification history. */
const WINDOWS_WITHDRAW_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  LOAD_WINRT,
  `[Windows.UI.Notifications.ToastNotificationManager]::History.Remove([string]$env:${NOTIFY_TAG_ENV}, [string]$env:${NOTIFY_GROUP_ENV}, '${POWERSHELL_APP_ID}')`,
].join('\n');

const encode = (script: string) => Buffer.from(script, 'utf16le').toString('base64');
const WINDOWS_SHOW_ENCODED = encode(WINDOWS_SHOW_SCRIPT);
const WINDOWS_WITHDRAW_ENCODED = encode(WINDOWS_WITHDRAW_SCRIPT);

const DARWIN_SCRIPT = `display notification (system attribute "${NOTIFY_BODY_ENV}") with title (system attribute "${NOTIFY_TITLE_ENV}")`;

export interface Notification {
  title: string;
  body: string;
  /** Windows: identifies the toast so `withdrawNotification` can remove it ([A-Za-z0-9_-]{1,16}). */
  tag?: string;
  group?: string;
  /** Windows: the toast leaves the Action Center after this long. */
  expiresInMs?: number;
}

export type NotifySpawn = (
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; shell: false; windowsHide: true; stdio: 'ignore' },
) => Pick<ChildProcess, 'on' | 'kill'>;

export interface NotifyDeps {
  /** Default: `child_process.spawn`. Tests inject a spy (no real notification). */
  spawn?: NotifySpawn;
  osName?: NodeJS.Platform;
  /** Windows only; default: the daemon's own SystemRoot (see `system32`). */
  systemRoot?: string;
  /** Default: `process.env`. Only the platform's minimal allowlist is passed on. */
  baseEnv?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

/** Control characters (C0, DEL, C1) and bidi/zero-width formatting characters. */
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

/** Strips unsafe characters and bounds the length without leaving half of a surrogate pair at the end. */
function clean(text: string, max: number): string {
  let out = text.replace(UNSAFE_CHARS, '').slice(0, max);
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return out;
}

function windowsPowerShell(systemRoot: string | undefined): string {
  if (systemRoot === undefined) return system32(path.win32.join('WindowsPowerShell', 'v1.0', 'powershell.exe'));
  if (!/^[A-Za-z]:[\\/]/.test(systemRoot)) throw new Error('SystemRoot is not set to an absolute local Windows path');
  return path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function checkTag(value: string | undefined, what: string): void {
  if (value !== undefined && !SAFE_TAG.test(value)) throw new Error(`${what} de notificação inválido`);
}

function run(command: string, args: string[], env: NodeJS.ProcessEnv, deps: NotifyDeps): Promise<void> {
  const spawn: NotifySpawn = deps.spawn ?? ((c, a, o) => nodeSpawn(c, a, o));
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };
    const child = spawn(command, args, { env, shell: false, windowsHide: true, stdio: 'ignore' });
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error('a notificação não terminou a tempo'));
    }, deps.timeoutMs ?? NOTIFY_TIMEOUT_MS);
    timer.unref?.();
    child.on('error', (err: Error) => finish(err));
    child.on('exit', (code: number | null) => finish(code === 0 ? undefined : new Error(`a notificação falhou (código ${code})`)));
  });
}

const POWERSHELL_FLAGS = ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand'];

/**
 * Shows a native OS notification. Windows: a toast through the absolute System32 `powershell.exe`
 * (`-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand <fixed script>`); macOS: `/usr/bin/osascript`
 * with a fixed script. The text is passed only through environment variables, stripped of control characters and
 * bounded. Rejects on failure (the caller decides what to do); other systems are not supported.
 */
export function notify(n: Notification, deps: NotifyDeps = {}): Promise<void> {
  const osName = deps.osName ?? process.platform;
  let command: string;
  let args: string[];
  try {
    checkTag(n.tag, 'tag');
    checkTag(n.group, 'grupo');
    if (osName === 'win32') {
      command = windowsPowerShell(deps.systemRoot);
      args = [...POWERSHELL_FLAGS, WINDOWS_SHOW_ENCODED];
    } else if (osName === 'darwin') {
      command = '/usr/bin/osascript';
      args = ['-e', DARWIN_SCRIPT];
    } else {
      throw new Error(`notificações não suportadas em ${osName}`);
    }
  } catch (err) {
    return Promise.reject(err);
  }
  const env: NodeJS.ProcessEnv = {
    ...minimalEnv(deps.baseEnv ?? process.env, [], osName),
    [NOTIFY_TITLE_ENV]: clean(n.title, MAX_TITLE),
    [NOTIFY_BODY_ENV]: clean(n.body, MAX_BODY),
    ...(n.tag !== undefined ? { [NOTIFY_TAG_ENV]: n.tag } : {}),
    ...(n.group !== undefined ? { [NOTIFY_GROUP_ENV]: n.group } : {}),
    ...(n.expiresInMs !== undefined && Number.isInteger(n.expiresInMs) && n.expiresInMs > 0
      ? { [NOTIFY_EXPIRES_ENV]: String(n.expiresInMs) }
      : {}),
  };
  return run(command, args, env, deps);
}

/**
 * Best effort removal of a shown notification from the OS history (Windows: `ToastNotificationManager.History.Remove`
 * through a second fixed script, tag and group via the environment). A no-op elsewhere.
 */
export function withdrawNotification(id: { tag: string; group: string }, deps: NotifyDeps = {}): Promise<void> {
  const osName = deps.osName ?? process.platform;
  if (osName !== 'win32') return Promise.resolve();
  let command: string;
  try {
    checkTag(id.tag, 'tag');
    checkTag(id.group, 'grupo');
    command = windowsPowerShell(deps.systemRoot);
  } catch (err) {
    return Promise.reject(err);
  }
  const env = { ...minimalEnv(deps.baseEnv ?? process.env, [], osName), [NOTIFY_TAG_ENV]: id.tag, [NOTIFY_GROUP_ENV]: id.group };
  return run(command, [...POWERSHELL_FLAGS, WINDOWS_WITHDRAW_ENCODED], env, deps);
}
