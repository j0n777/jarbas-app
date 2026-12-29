import { spawn } from 'node:child_process';
import path from 'node:path';
import { type BrainMediaPort, cleanMediaText, MEDIA_KEY_ACTIONS, type MediaKeyAction, MEDIA_VOLUME_STEPS_MAX } from '@jarbas/brain';
import type { AuditActor } from '@jarbas/core';
import { minimalEnv } from '@jarbas/platform';

/*
 * What the brain may do with the music of this machine: press a system media key (play/pause, next, previous, volume,
 * mute) or open the Spotify app at a search. Nothing is installed, no account, no network, no API.
 *
 * Windows only. A key is pressed by a fixed PowerShell script (passed as -EncodedCommand, so no character of it is ever
 * seen by a shell) that compiles a `keybd_event` import with Add-Type; the ONLY variables in it are a key code taken from
 * the closed table below and a repeat count (1–10): never text from the model. The Spotify search is the URI
 * `spotify:search:<encoded text>` handed to the system's protocol handler (rundll32 url.dll,FileProtocolHandler) as ONE
 * argument, with no shell; the text is cleaned (control characters out, ≤ 120 characters) and percent-encoded down to the
 * unreserved set, so nothing but [A-Za-z0-9-_.~%:] can reach the process.
 * The audit records the action name and the outcome only — never the search text.
 */

export const MEDIA_UNSUPPORTED = 'não suportado neste sistema';
export const MEDIA_REASON = {
  key: 'não consegui enviar a tecla de mídia',
  spotify: 'não consegui abrir o Spotify',
  invalid: 'pedido de mídia inválido',
} as const;

/** Windows virtual-key codes: VK_MEDIA_PLAY_PAUSE, VK_MEDIA_NEXT_TRACK, VK_MEDIA_PREV_TRACK, VK_VOLUME_UP, VK_VOLUME_DOWN, VK_VOLUME_MUTE. */
export const MEDIA_KEY_CODES: Readonly<Record<MediaKeyAction, number>> = Object.freeze({
  tocar_pausar: 0xb3,
  proxima: 0xb0,
  anterior: 0xb1,
  volume_mais: 0xaf,
  volume_menos: 0xae,
  mudo: 0xad,
});

const SAFE_ROOT = /^[A-Za-z]:\\[A-Za-z0-9_.\\-]*$/;
const DEFAULT_ROOT = 'C:\\Windows';
const RUN_TIMEOUT_MS = 15_000;

export interface MediaCommand {
  file: string;
  args: string[];
}
export type MediaRunner = (cmd: MediaCommand) => Promise<void>;

function systemRoot(env: NodeJS.ProcessEnv | undefined): string {
  const root = env?.SystemRoot ?? env?.SYSTEMROOT ?? DEFAULT_ROOT;
  if (!SAFE_ROOT.test(root)) throw new Error(MEDIA_REASON.invalid);
  return root;
}

/** The PowerShell command for one media key. Anything outside the closed table or the 1–10 range is refused. */
export function buildKeyCommand(action: string, times: number, env?: NodeJS.ProcessEnv): MediaCommand & { script: string } {
  if (!(MEDIA_KEY_ACTIONS as readonly string[]).includes(action)) throw new Error(MEDIA_REASON.invalid);
  if (!Number.isInteger(times) || times < 1 || times > MEDIA_VOLUME_STEPS_MAX) throw new Error(MEDIA_REASON.invalid);
  const code = MEDIA_KEY_CODES[action as MediaKeyAction];
  const hex = `0x${code.toString(16).toUpperCase()}`;
  const script =
    `$ErrorActionPreference = 'Stop'; ` +
    `Add-Type -Namespace Jarbas -Name Media -MemberDefinition '[DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);'; ` +
    `1..${times} | ForEach-Object { [Jarbas.Media]::keybd_event(${hex}, 0, 0, [UIntPtr]::Zero); [Jarbas.Media]::keybd_event(${hex}, 0, 2, [UIntPtr]::Zero); Start-Sleep -Milliseconds 30 }`;
  return {
    file: path.win32.join(systemRoot(env), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    script,
  };
}

/** `spotify:search:<text>` with the text cleaned and percent-encoded down to [A-Za-z0-9-_.~%] (RFC 3986 unreserved + `%`). */
export function spotifySearchUri(text: string): string {
  const clean = cleanMediaText(text);
  if (clean === '') throw new Error(MEDIA_REASON.invalid);
  let encoded: string;
  try {
    encoded = encodeURIComponent(clean);
  } catch {
    throw new Error(MEDIA_REASON.invalid);
  }
  // encodeURIComponent leaves ! ' ( ) * alone: encode them too
  encoded = encoded.replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `spotify:search:${encoded}`;
}

/** The OS opener for the URI: rundll32 gets it as a single argument (no shell, no quoting layer). */
export function buildSpotifyCommand(text: string, env?: NodeJS.ProcessEnv): MediaCommand & { uri: string } {
  const uri = spotifySearchUri(text);
  return { file: path.win32.join(systemRoot(env), 'System32', 'rundll32.exe'), args: ['url.dll,FileProtocolHandler', uri], uri };
}

/** Spawns without a shell, ignores every stream, kills the process on timeout; resolves on exit code 0. */
export const defaultMediaRun: MediaRunner = (cmd) =>
  new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd.file, cmd.args, { stdio: 'ignore', windowsHide: true, shell: false });
    } catch {
      reject(new Error(MEDIA_REASON.key));
      return;
    }
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      child.kill();
      done(() => reject(new Error(MEDIA_REASON.key)));
    }, RUN_TIMEOUT_MS);
    timer.unref();
    child.once('error', () => done(() => reject(new Error(MEDIA_REASON.key))));
    child.once('close', (code) => done(() => (code === 0 ? resolve() : reject(new Error(MEDIA_REASON.key)))));
  });

export interface BrainMediaPortOptions {
  audit(actor: AuditActor, action: string, detail: Record<string, unknown>): void;
  /** Runs a command (default: a real spawn). Tests inject a fake: no key is ever pressed in a test. */
  run?: MediaRunner;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

/** What a host may set (the audit is the daemon's own). */
export type BrainMediaOptions = Pick<BrainMediaPortOptions, 'run' | 'platform' | 'env'>;

export function createBrainMediaPort(o: BrainMediaPortOptions): BrainMediaPort {
  const run = o.run ?? defaultMediaRun;
  const env = o.env ?? process.env;
  const supported = (): boolean => (o.platform ?? process.platform) === 'win32';
  const record = (acao: string, detail: Record<string, unknown>) => o.audit('brain', 'brain_midia', { acao, ...detail });
  const exec = async (acao: string, build: () => MediaCommand, failReason: string): Promise<void> => {
    if (!supported()) {
      record(acao, { ok: false, code: 'unsupported' });
      throw new Error(MEDIA_UNSUPPORTED);
    }
    let cmd: MediaCommand;
    try {
      cmd = build();
    } catch (err) {
      record(acao, { ok: false, code: 'invalid' });
      throw err;
    }
    try {
      await run({ file: cmd.file, args: cmd.args });
    } catch {
      record(acao, { ok: false, code: 'failed' });
      throw new Error(failReason);
    }
    record(acao, { ok: true });
  };
  return {
    key: (action, times) => exec(action, () => buildKeyCommand(action, times, env), MEDIA_REASON.key),
    spotifySearch: (text) => exec('spotify_buscar', () => buildSpotifyCommand(text, env), MEDIA_REASON.spotify),
  };
}
