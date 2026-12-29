import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type BrainPcPort, checkLink, PC_OUTPUT_CAP, type PcRunOutput, type ProgramOutcome } from '@jarbas/brain';
import type { AuditActor } from '@jarbas/core';
import { killTree, minimalEnv } from '@jarbas/platform';

/*
 * What the brain may do on the user's PC: open an installed program by name, open a link of an allowed scheme, run ONE
 * PowerShell command. Windows only ("não suportado neste sistema" elsewhere). The policy already judged (and, when it
 * asked, the user already confirmed) what reaches here; this file only acts, with no shell between: programs open through
 * explorer.exe with ONE argument (a Start Menu entry path or `shell:AppsFolder\<AppUserModelID>`), links through
 * rundll32 url.dll,FileProtocolHandler with ONE argument (a link `checkLink` judged), and the command through
 * `powershell.exe -EncodedCommand` (base64: no quoting layer) with a minimal environment, never elevated, 60 s, 64 KB.
 * The audit records the program's display name, a link's scheme and host, a command's exit code and flags — never the
 * command, its output, or a program query that matched nothing.
 */

export const PC_UNSUPPORTED = 'não suportado neste sistema';
export const PC_REASON = {
  open: 'não consegui abrir o programa',
  link: 'não consegui abrir o link',
  run: 'não consegui executar o comando',
  folder: 'a pasta pedida não existe',
  invalid: 'pedido inválido',
} as const;
export const RUN_TIMEOUT_MS = 60_000;
export const RUN_MAX_BYTES = 64 * 1024;
const SAFE_ROOT = /^[A-Za-z]:\\[A-Za-z0-9_.\\-]*$/;
const APP_ID = /^[A-Za-z0-9._!{}()\\-]{1,300}$/;
const SCAN_LIMITS = { depth: 5, files: 6000 };
const MANY_MAX = 8;
/** The first Get-StartApps of a session can take a while (PowerShell prepares its modules); a second try is fast. */
export const START_APPS_TIMEOUT_MS = 30_000;
const START_APPS_ATTEMPTS = 2;
/** The Store/desktop app list barely changes: a good answer is reused for this long (an empty one never is). */
export const START_APPS_TTL_MS = 10 * 60_000;

// ── names ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** Lower case, no accents, letters and digits only, one space between words. */
export function foldName(s: string): string {
  return s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function distance(a: string, b: string): number {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length]!;
}

/** 100 exact · 85 every word of the query starts a word of the name · 55 contains · 40/35 a typo away · 0 no. */
export function nameScore(query: string, name: string): number {
  const q = foldName(query);
  const n = foldName(name);
  if (q === '' || n === '') return 0;
  if (n === q) return 100;
  const nt = n.split(' ');
  const qt = q.split(' ');
  if (qt.every((t) => nt.some((w) => w.startsWith(t)))) return 85;
  if (n.includes(q)) return 55;
  const tol = q.length >= 4 ? Math.max(1, Math.floor(q.length / 4)) : 0;
  if (tol > 0 && distance(q, n) <= tol) return 40;
  if (qt.length === 1 && q.length >= 4 && nt.some((w) => distance(q, w) <= 1)) return 35;
  return 0;
}

export interface ProgramEntry {
  /** Display name (the Start Menu entry's file name without its extension, or the app's name). */
  name: string;
  /** A Start Menu file path, or `shell:AppsFolder\<AppUserModelID>`. */
  target: string;
}

const UNINSTALL = /desinstal|uninstall/;

/** The entries that best match the query: one (launch it), several (ask which), or none. Names are compared folded. */
export function matchPrograms(query: string, entries: readonly ProgramEntry[]): { kind: 'one'; entry: ProgramEntry } | { kind: 'many'; entries: ProgramEntry[] } | { kind: 'none' } {
  const wantsUninstall = UNINSTALL.test(foldName(query));
  const seen = new Set<string>();
  let best = 0;
  let top: ProgramEntry[] = [];
  for (const e of entries) {
    const key = foldName(e.name);
    if (key === '' || seen.has(key) || (!wantsUninstall && UNINSTALL.test(key))) continue;
    seen.add(key);
    const s = nameScore(query, e.name);
    if (s === 0 || s < best) continue;
    if (s > best) top = [];
    best = s;
    top.push(e);
  }
  if (top.length === 0) return { kind: 'none' };
  if (top.length === 1 || best === 100) return { kind: 'one', entry: top[0]! };
  return { kind: 'many', entries: top.sort((a, b) => a.name.localeCompare(b.name)).slice(0, MANY_MAX) };
}

/** The .lnk and .url files under the Start Menu folders (bounded; a folder that cannot be read is skipped). */
export function scanStartMenu(roots: readonly string[]): ProgramEntry[] {
  const out: ProgramEntry[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > SCAN_LIMITS.depth || out.length >= SCAN_LIMITS.files) return;
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const it of items) {
      const full = path.join(dir, it.name);
      if (it.isDirectory()) walk(full, depth + 1);
      else if (/\.(lnk|url)$/i.test(it.name)) out.push({ name: it.name.replace(/\.(lnk|url)$/i, ''), target: full });
    }
  };
  for (const r of roots) walk(r, 0);
  return out;
}

/** `Get-StartApps` output (JSON) → entries launched through shell:AppsFolder; an AppID with odd characters is dropped. */
export function parseStartApps(stdout: string): ProgramEntry[] {
  let j: unknown;
  try {
    // PowerShell with an UTF-8 console encoding starts its output with a BOM, which JSON.parse refuses (real run: "not_found")
    j = JSON.parse(stdout.replace(/^﻿/, '').trim());
  } catch {
    // stdout and stderr arrive together: PowerShell's first-use progress record (CLIXML on stderr, "Preparando módulos
    // para primeiro uso") can surround the JSON — keep only the array (real run: Spotify and "Bloco de Notas" not found)
    const a = stdout.indexOf('[{');
    const b = stdout.lastIndexOf('}]');
    try {
      j = a >= 0 && b > a ? JSON.parse(stdout.slice(a, b + 2)) : undefined;
    } catch {
      return [];
    }
  }
  const list = Array.isArray(j) ? j : j && typeof j === 'object' ? [j] : [];
  const out: ProgramEntry[] = [];
  for (const it of list) {
    if (!it || typeof it !== 'object') continue;
    const { Name, AppID } = it as { Name?: unknown; AppID?: unknown };
    if (typeof Name === 'string' && typeof AppID === 'string' && Name.trim() !== '' && APP_ID.test(AppID)) out.push({ name: Name.trim().slice(0, 120), target: `shell:AppsFolder\\${AppID}` });
  }
  return out;
}

// ── running ─────────────────────────────────────────────────────────────────────────────────────────────────────

export interface PcCommand {
  file: string;
  args: string[];
  cwd?: string;
  /** Collect stdout+stderr (up to maxBytes). Otherwise they are ignored. */
  capture: boolean;
  timeoutMs: number;
  maxBytes: number;
}
export interface PcRunResult {
  code: number | null;
  output: string;
  truncated: boolean;
  timedOut: boolean;
}
export type PcRunner = (cmd: PcCommand, env: Record<string, string>) => Promise<PcRunResult>;

/** Spawns without a shell, kills the tree on timeout, caps what it keeps. */
export const defaultPcRun: PcRunner = (cmd, env) =>
  new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd.file, cmd.args, {
        env,
        ...(cmd.cwd !== undefined ? { cwd: cmd.cwd } : {}),
        windowsHide: true,
        shell: false,
        stdio: ['ignore', cmd.capture ? 'pipe' : 'ignore', cmd.capture ? 'pipe' : 'ignore'],
      });
    } catch {
      reject(new Error(PC_REASON.run));
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) void killTree(child.pid).catch(() => {});
    }, cmd.timeoutMs);
    timer.unref();
    const take = (b: Buffer) => {
      const room = cmd.maxBytes - bytes;
      if (room <= 0) {
        truncated = true;
        return;
      }
      chunks.push(b.length > room ? b.subarray(0, room) : b);
      bytes += Math.min(b.length, room);
      if (b.length > room) truncated = true;
    };
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    child.once('error', () => done(() => reject(new Error(PC_REASON.run))));
    child.once('close', (code) => done(() => resolve({ code, output: Buffer.concat(chunks).toString('utf8'), truncated, timedOut })));
  });

function systemRoot(env: NodeJS.ProcessEnv): string {
  const root = env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows';
  if (!SAFE_ROOT.test(root)) throw new Error(PC_REASON.invalid);
  return root;
}

const POWERSHELL = (root: string) => path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const psArgs = (script: string) => ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
/** The one fixed script that lists Store and desktop apps (no variable part). */
export const START_APPS_SCRIPT = "$ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-StartApps | Select-Object Name, AppID | ConvertTo-Json -Compress";

export interface BrainPcPortOptions {
  audit(actor: AuditActor, action: string, detail: Record<string, unknown>): void;
  /** Runs a command (default: a real spawn). Tests inject a fake: nothing is launched and no command is run in a test. */
  run?: PcRunner;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** The Start Menu folders to scan (default: the machine's and the user's). Tests point at fixtures. */
  startMenuRoots?: readonly string[];
  /** Where a command runs when no folder is given (default: the user's home). */
  home?: string;
  /** The clock (default Date.now): tests move it past the app list's cache. */
  now?: () => number;
}
export type BrainPcOptions = Omit<BrainPcPortOptions, 'audit'>;

export function createBrainPcPort(o: BrainPcPortOptions): BrainPcPort {
  const run = o.run ?? defaultPcRun;
  const env = o.env ?? process.env;
  const supported = (): boolean => (o.platform ?? process.platform) === 'win32';
  const childEnv = (): Record<string, string> => minimalEnv(env, []);
  const roots = (): readonly string[] =>
    o.startMenuRoots ??
    [env.ProgramData ?? env.PROGRAMDATA, env.APPDATA]
      .filter((r): r is string => typeof r === 'string' && r !== '')
      .map((r) => path.join(r, 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
  const record = (op: string, detail: Record<string, unknown>) => o.audit('brain', 'brain_pc', { op, ...detail });
  const unsupported = (op: string): never => {
    record(op, { ok: false, code: 'unsupported' });
    throw new Error(PC_UNSUPPORTED);
  };

  // Get-StartApps: Store apps (Spotify, Fotos…) have no Start Menu shortcut, so this list is how they are found. Slow or empty
  // on the first call (real runs: "Não consegui abrir" for Spotify): wait longer, try once more, and keep a good answer.
  let appsCache: { at: number; entries: ProgramEntry[] } | undefined;
  const startApps = async (): Promise<ProgramEntry[]> => {
    const now = (o.now ?? Date.now)();
    if (appsCache && now - appsCache.at < START_APPS_TTL_MS) return appsCache.entries;
    for (let attempt = 0; attempt < START_APPS_ATTEMPTS; attempt++) {
      try {
        const r = await run({ file: POWERSHELL(systemRoot(env)), args: psArgs(START_APPS_SCRIPT), capture: true, timeoutMs: START_APPS_TIMEOUT_MS, maxBytes: RUN_MAX_BYTES }, childEnv());
        const entries = r.timedOut ? [] : parseStartApps(r.output);
        if (entries.length > 0) {
          appsCache = { at: now, entries };
          return entries;
        }
      } catch {
        /* try again, then give up with an empty list */
      }
    }
    return [];
  };

  const launch = async (file: string, args: string[]): Promise<void> => {
    const r = await run({ file, args, capture: false, timeoutMs: 15_000, maxBytes: 0 }, childEnv());
    // explorer.exe answers 1 even when it worked: only a timeout or a spawn error is a failure here
    if (r.timedOut) throw new Error('timeout');
  };

  return {
    async openProgram(name): Promise<ProgramOutcome> {
      if (!supported()) return unsupported('abrir_programa');
      if (typeof name !== 'string' || name.trim() === '' || name.length > 200) {
        record('abrir_programa', { ok: false, code: 'invalid' });
        throw new Error(PC_REASON.invalid);
      }
      let match = matchPrograms(name, scanStartMenu(roots()));
      // not a classic shortcut: the Store/desktop app list (Get-StartApps, one fixed script), launched by its AppUserModelID
      if (match.kind === 'none') match = matchPrograms(name, await startApps());
      if (match.kind === 'none') {
        record('abrir_programa', { ok: false, code: 'not_found', matches: 0 });
        return { status: 'none' };
      }
      if (match.kind === 'many') {
        record('abrir_programa', { ok: false, code: 'ambiguous', matches: match.entries.length });
        return { status: 'many', names: match.entries.map((e) => e.name) };
      }
      const explorer = path.win32.join(systemRoot(env), 'explorer.exe');
      try {
        await launch(explorer, [match.entry.target]);
      } catch {
        // a shortcut that does not start (a stale one): the same program as a Store/desktop app, if the list knows it
        const other = match.entry.target.startsWith('shell:AppsFolder') ? undefined : matchPrograms(name, await startApps());
        if (other?.kind !== 'one') {
          record('abrir_programa', { ok: false, code: 'failed', programa: match.entry.name });
          throw new Error(PC_REASON.open);
        }
        try {
          await launch(explorer, [other.entry.target]);
        } catch {
          record('abrir_programa', { ok: false, code: 'failed', programa: other.entry.name });
          throw new Error(PC_REASON.open);
        }
        record('abrir_programa', { ok: true, programa: other.entry.name });
        return { status: 'opened', name: other.entry.name };
      }
      record('abrir_programa', { ok: true, programa: match.entry.name });
      return { status: 'opened', name: match.entry.name };
    },

    async openLink(href) {
      if (!supported()) return unsupported('abrir_link');
      const link = checkLink(href);
      if (!link.ok) {
        record('abrir_link', { ok: false, code: 'invalid' });
        throw new Error(PC_REASON.invalid);
      }
      try {
        await launch(path.win32.join(systemRoot(env), 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', link.href]);
      } catch {
        record('abrir_link', { ok: false, code: 'failed', scheme: link.scheme, host: link.host });
        throw new Error(PC_REASON.link);
      }
      record('abrir_link', { ok: true, scheme: link.scheme, host: link.host });
    },

    async run(command, folder): Promise<PcRunOutput> {
      if (!supported()) return unsupported('executar_comando');
      const cwd = folder ?? o.home ?? os.homedir();
      let isDir = false;
      try {
        isDir = fs.statSync(cwd).isDirectory();
      } catch {
        isDir = false;
      }
      if (!isDir) {
        record('executar_comando', { ok: false, code: 'no_folder' });
        throw new Error(PC_REASON.folder);
      }
      if (typeof command !== 'string' || command.trim() === '') {
        record('executar_comando', { ok: false, code: 'invalid' });
        throw new Error(PC_REASON.invalid);
      }
      const script = `$ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ${command}`;
      let r: PcRunResult;
      try {
        r = await run({ file: POWERSHELL(systemRoot(env)), args: psArgs(script), cwd, capture: true, timeoutMs: RUN_TIMEOUT_MS, maxBytes: RUN_MAX_BYTES }, childEnv());
      } catch {
        record('executar_comando', { ok: false, code: 'failed' });
        throw new Error(PC_REASON.run);
      }
      record('executar_comando', { ok: !r.timedOut && r.code === 0, exit: r.code, timedOut: r.timedOut, truncated: r.truncated || r.output.length > PC_OUTPUT_CAP });
      return { output: r.output, exitCode: r.code, timedOut: r.timedOut, truncated: r.truncated };
    },
  };
}
