import { type ExecFileException, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { toSpawnCommand } from '@jarbas/adapter-pty';
import { minimalEnv } from '@jarbas/platform';
import { type AccountCode, type AccountProvider, AccountState, AccountStatus, AccountsState } from '@jarbas/protocol';
import type { Logger } from './server';

/*
 * Item 0 §1 — which of claude / codex / opencode are installed and logged in. READ-ONLY and secret-free: only
 * `--version` and the tools' own status commands run (no shell, 10 s, 64 KB), the output is reduced to a state and a
 * short version and then dropped — never stored, logged or audited. The login itself happens in the tool's own
 * terminal, outside Jarbas (login-launcher.ts).
 */
export type AccountProbe = (provider: AccountProvider) => Promise<AccountStatus>;

export const ACCOUNT_COMMANDS: Readonly<Record<AccountProvider, { binary: string; version: readonly string[]; status?: readonly string[] }>> = {
  claude: { binary: 'claude', version: ['--version'], status: ['auth', 'status'] },
  codex: { binary: 'codex', version: ['--version'], status: ['login', 'status'] },
  // no reliable status command: installed → "unknown" (the UI says the login is checked by the tool itself)
  opencode: { binary: 'opencode', version: ['--version'] },
};

const PROVIDERS: readonly AccountProvider[] = ['claude', 'codex', 'opencode'];
const RUN_TIMEOUT_MS = 10_000;
const RUN_MAX_BUFFER = 64 * 1024;

/** Thrown for a refused/failed login launch; the message IS the code. */
export class AccountError extends Error {
  constructor(readonly code: AccountCode) {
    super(code);
    this.name = 'AccountError';
  }
}

/**
 * The state from a status command's result. claude prints JSON with a boolean `loggedIn`: that wins; otherwise (and for
 * codex) exit code 0 = logged in, 1 = logged out, anything else unknown. NOTHING else of the output is read.
 */
export function parseStatus(provider: AccountProvider, r: { code: number | null; stdout: string }): AccountState {
  if (provider === 'claude') {
    try {
      const j: unknown = JSON.parse(r.stdout);
      if (typeof j === 'object' && j !== null && typeof (j as { loggedIn?: unknown }).loggedIn === 'boolean') {
        return (j as { loggedIn: boolean }).loggedIn ? 'logged_in' : 'logged_out';
      }
    } catch {
      // not JSON: the exit code decides
    }
  }
  if (r.code === 0) return 'logged_in';
  if (r.code === 1) return 'logged_out';
  return 'unknown';
}

export interface RealProbeDeps {
  resolve(name: string): Promise<string | undefined>;
  run(file: string, args: readonly string[]): Promise<{ code: number | null; stdout: string }>;
  log: Logger;
}

// not `\b`: OpenCode prints "v2.7.0"
const VERSION_RE = /(?<![\d.])(\d{1,6}\.\d{1,6}\.\d{1,9})\b/;

export function realAccountProbe(deps: RealProbeDeps): AccountProbe {
  return async (provider) => {
    const cmd = ACCOUNT_COMMANDS[provider];
    const file = await deps.resolve(cmd.binary);
    if (!file) return { provider, state: 'not_installed' };
    let version: string | undefined;
    try {
      const v = await deps.run(file, cmd.version);
      version = VERSION_RE.exec(v.stdout)?.[1];
    } catch {
      deps.log('conta: falha ao executar', { provider, code: 'run_failed' });
      return { provider, state: 'unknown' };
    }
    const base = { provider, ...(version !== undefined ? { version } : {}) } as const;
    if (!cmd.status) return { ...base, state: 'unknown' };
    try {
      const r = await deps.run(file, cmd.status);
      return { ...base, state: parseStatus(provider, r) };
    } catch {
      deps.log('conta: falha ao conferir o estado', { provider, code: 'run_failed' });
      return { ...base, state: 'unknown' };
    }
  };
}

/** execFile of an absolute executable: no shell, minimal env, 10 s, 64 KB. A failing status resolves with its code and NO output. */
export function defaultAccountRun(file: string, args: readonly string[]): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const cb = (err: ExecFileException | null, stdout: string | Buffer): void => {
      if (!err) return resolve({ code: 0, stdout: String(stdout) });
      // a non-zero exit is an answer (its output is dropped); a timeout or a launch failure is not (a fixed message)
      if (typeof err.code === 'number' && err.killed !== true) return resolve({ code: err.code, stdout: '' });
      reject(new Error('account_run_failed'));
    };
    try {
      const cmd = toSpawnCommand(file, [...args]);
      const opts = { env: minimalEnv(process.env, ['CLAUDE_CONFIG_DIR', 'CODEX_HOME']), cwd: os.tmpdir(), timeout: RUN_TIMEOUT_MS, windowsHide: true, maxBuffer: RUN_MAX_BUFFER };
      if (typeof cmd.args === 'string') execFile(cmd.file, [cmd.args], { ...opts, windowsVerbatimArguments: true }, cb);
      else execFile(cmd.file, cmd.args, opts, cb);
    } catch {
      reject(new Error('account_run_failed'));
    }
  });
}

/** TEST ONLY: states read from a JSON file `{claude?, codex?, opencode?}` (the e2e's stand-in for the real tools). */
export function fakeAccountProbe(file: string): AccountProbe {
  return async (provider) => {
    let state: AccountState = 'unknown';
    try {
      const j: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      const v = typeof j === 'object' && j !== null ? (j as Record<string, unknown>)[provider] : undefined;
      const parsed = v !== undefined ? AccountState.safeParse(v) : undefined;
      if (parsed?.success) state = parsed.data;
    } catch {
      // missing or invalid file: unknown
    }
    return state === 'not_installed' || state === 'unknown' ? { provider, state } : { provider, state, version: '0.0.0-fake' };
  };
}

export interface AccountsServiceOptions {
  probe: AccountProbe;
  now?: () => number;
  ttlMs?: number;
  log: Logger;
  audit?: (action: string, detail: Record<string, unknown>) => void;
}

export class AccountsService {
  #inflight: Promise<AccountsState> | undefined;
  #cache: { at: number; value: AccountsState } | undefined;

  constructor(private readonly o: AccountsServiceOptions) {}

  /** The three accounts in a fixed order; cached for `ttlMs` (default 10 s) unless `refresh`; concurrent calls share one run. */
  async status(refresh = false): Promise<AccountsState> {
    const now = (this.o.now ?? Date.now)();
    if (!refresh && this.#cache && now - this.#cache.at < (this.o.ttlMs ?? 10_000)) return this.#cache.value;
    if (this.#inflight) return this.#inflight;
    const run = (async () => {
      const accounts = await Promise.all(PROVIDERS.map(async (p) => AccountStatus.parse(await this.o.probe(p))));
      // the strict contract is the last guard: nothing but provider / state / version can leave
      const value = AccountsState.parse({ accounts, checkedAt: (this.o.now ?? Date.now)() });
      this.#cache = { at: value.checkedAt, value };
      this.o.audit?.('account_status_checked', { providers: accounts.length, loggedIn: accounts.filter((a) => a.state === 'logged_in').length });
      return value;
    })();
    this.#inflight = run;
    try {
      return await run;
    } finally {
      this.#inflight = undefined;
    }
  }
}
