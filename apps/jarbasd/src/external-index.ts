import fs from 'node:fs';
import { type ExternalIndexRepo, type IndexRow, type ScannedProvider, type Store, stripControl } from '@jarbas/core';
import {
  EXTERNAL_INDEX_EVERY_MS,
  EXTERNAL_INDEX_FOLDERS_MAX,
  EXTERNAL_INDEX_MAX,
  EXTERNAL_INDEX_ROUND_MS,
  EXTERNAL_LIST_MAX,
  type ExternalCode,
  ExternalIndexMode,
  type ExternalIndexStatus,
  type ExternalSession,
  RECENT_ACTIVE_MS,
  SESSION_NAME_MAX,
} from '@jarbas/protocol';
import { cwdExists, type ExternalSessions, fromRel, type IndexSource, isUncPath } from './external-sessions';
import type { Logger } from './server';

/*
 * Item 0 §2 — the persistent index of the sessions the user has in other tools. Only with the user's consent (the scope
 * is `off` until the first run, or the dialog, says otherwise): `all` or `folders`. Metadata only (title, folder, dates,
 * size, the file relative to the home) — never a message. Incremental: a file with an unchanged (mtime, size) is not read
 * again; each round has a time budget and continues where it stopped; it runs at start and every few minutes.
 */
const PROVIDERS: readonly ScannedProvider[] = ['claude', 'codex', 'opencode'];
const SCOPE_KEY = 'external_index:scope';
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;

export interface Scope {
  mode: ExternalIndexMode;
  folders: string[];
}
export interface ScopeStore {
  get(): Scope;
  set(v: Scope): void;
}
function parseScope(raw: unknown): Scope | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { mode, folders } = raw as { mode?: unknown; folders?: unknown };
  const m = ExternalIndexMode.safeParse(mode);
  if (!m.success || !Array.isArray(folders) || folders.length > EXTERNAL_INDEX_FOLDERS_MAX) return undefined;
  if (!folders.every((f) => typeof f === 'string' && f.length >= 1 && f.length <= 1024)) return undefined;
  return { mode: m.data, folders: folders as string[] };
}

/** The scope in `kv`: absent or invalid reads as `off` (no consent, nothing persisted). */
export function kvScope(store: Store): ScopeStore {
  return {
    get: () => {
      const row = store.db.prepare('SELECT value FROM kv WHERE key = ?').get(SCOPE_KEY) as { value: string } | undefined;
      if (row) {
        try {
          const r = parseScope(JSON.parse(row.value));
          if (r) return r;
        } catch {
          // invalid: off
        }
      }
      return { mode: 'off', folders: [] };
    },
    set: (v) => {
      store.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(SCOPE_KEY, JSON.stringify(v));
    },
  };
}

/** What the brain and the directory need to know about an indexed session. */
export interface IndexedFacts {
  provider: ScannedProvider;
  externalId: string;
  /** The name it answers to: the user's alias, else the tool's title. */
  name: string;
  /** The tool's own title. */
  title: string;
  alias?: string;
  cwd?: string;
  updatedAt: number;
  bytes: number;
  /** The file was touched in the last RECENT_ACTIVE_MS: it may be open in another terminal. */
  recentlyActive: boolean;
  resumable: boolean;
  reason?: ExternalCode;
  /** The session file (absolute, rebuilt from the stored relative path). */
  file: string;
}

export interface ExternalIndexerOptions {
  repo: ExternalIndexRepo;
  scanner: ExternalSessions;
  scope: ScopeStore;
  homeDir: string | undefined;
  everyMs?: number;
  roundMs?: number;
  maxRows?: number;
  now?: () => number;
  log: Logger;
  /** Codes and counts only. */
  audit(action: string, detail: Record<string, unknown>): void;
}

/** Slashes unified, no trailing slash, lowercase on Windows: the scope's folders compare as the same place. */
const foldPath = (p: string): string => {
  const s = p.replace(/[\\/]+/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
};

/** Pause between the rounds that read a long history for the first time. */
const FOLLOW_UP_MS = 1000;

export class ExternalIndexer implements IndexSource {
  readonly #o: ExternalIndexerOptions;
  #timer: NodeJS.Timeout | undefined;
  #inflight: Promise<void> | undefined;
  /** The last round ran out of time: the next one follows shortly instead of in five minutes. */
  #more: NodeJS.Timeout | undefined;
  #scannedAt: number | undefined;
  readonly #changed: (() => void)[] = [];
  readonly #narrowed: ((kept: ReadonlySet<string>) => void)[] = [];
  readonly #aliased: ((provider: ScannedProvider, id: string, alias: string | undefined) => void)[] = [];

  constructor(o: ExternalIndexerOptions) {
    this.#o = o;
  }

  #now(): number {
    return (this.#o.now ?? Date.now)();
  }

  /** Session board: the listing may have changed (a round ended, or the scope did). */
  onChange(listener: () => void): void {
    this.#changed.push(listener);
  }

  /** Session board: the user turned the index off or limited it to folders; `kept` (`provider:id`) is what stays in scope. */
  onNarrow(listener: (kept: ReadonlySet<string>) => void): void {
    this.#narrowed.push(listener);
  }

  /** Session board: the user (or the brain for the user) named a session of another tool, or cleared the name. */
  onAlias(listener: (provider: ScannedProvider, id: string, alias: string | undefined) => void): void {
    this.#aliased.push(listener);
  }

  /** A history too long for one round is still being read. */
  filling(): boolean {
    return this.active() && (this.#more !== undefined || (this.#inflight !== undefined && this.#scannedAt === undefined));
  }

  active(): boolean {
    return this.#o.scope.get().mode !== 'off';
  }

  /** Scans now (when the index is on) and then every `everyMs`; idempotent. */
  start(): void {
    if (this.#timer) return;
    if (this.active()) void this.scanNow().catch((err: unknown) => this.#o.log('external index: scan failed', { error: err instanceof Error ? err.message : String(err) }));
    this.#timer = setInterval(() => {
      if (this.active()) void this.scanNow().catch((err: unknown) => this.#o.log('external index: scan failed', { error: err instanceof Error ? err.message : String(err) }));
    }, this.#o.everyMs ?? EXTERNAL_INDEX_EVERY_MS);
    this.#timer.unref();
  }

  stopSync(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    this.#forgetMore();
  }

  #forgetMore(): void {
    if (this.#more) clearTimeout(this.#more);
    this.#more = undefined;
  }

  async stop(): Promise<void> {
    this.stopSync();
    await this.#inflight?.catch(() => {});
  }

  /** One round (single flight: a call while one runs waits for that one). Does nothing while the index is off. */
  scanNow(): Promise<void> {
    if (!this.active()) return Promise.resolve();
    this.#inflight ??= this.#round().finally(() => {
      this.#inflight = undefined;
    });
    return this.#inflight;
  }

  async #round(): Promise<void> {
    const started = this.#now();
    const deadline = started + (this.#o.roundMs ?? EXTERNAL_INDEX_ROUND_MS);
    const scope = this.#o.scope.get();
    const wanted = scope.folders.map(foldPath);
    const inScope = (cwd: string | undefined): boolean => scope.mode === 'all' || (cwd !== undefined && wanted.includes(foldPath(cwd)));
    const max = this.#o.maxRows ?? EXTERNAL_INDEX_MAX;
    let partial = false;
    let progress = false;
    this.#forgetMore();
    for (const provider of PROVIDERS) {
      const counts = this.#o.repo.counts();
      const others = counts.total - counts.byProvider[provider];
      const r = await this.#o.scanner.scanAll(provider, {
        budgetMs: Math.max(0, deadline - this.#now()),
        now: () => this.#now(),
        known: this.#o.repo.verdicts(provider),
        inScope,
        maxRows: Math.max(0, max - others),
      });
      this.#o.repo.upsertMany(r.rows, this.#now());
      for (const s of r.skips) this.#o.repo.markSkip(provider, s.fileRel, s.mtime, s.size);
      this.#o.repo.removeMissing(provider, r.seen);
      if (!r.complete) partial = true;
      if (r.reads > 0) progress = true;
    }
    // the scope may have been turned off meanwhile; a round that read nothing would only repeat itself
    if (partial && progress && this.#timer && this.active()) {
      this.#more = setTimeout(() => {
        this.#more = undefined;
        void this.scanNow().catch((err: unknown) => this.#o.log('external index: scan failed', { error: err instanceof Error ? err.message : String(err) }));
      }, FOLLOW_UP_MS);
      this.#more.unref();
    }
    this.#scannedAt = this.#more ? undefined : this.#now();
    for (const l of this.#changed) l();
    this.#o.audit('external_index_scan', { sessions: this.#o.repo.counts().total, ms: this.#now() - started, partial });
  }

  /** The consented scope. Any change drops the persisted rows and verdicts (never the user's aliases) and, if on, rescans. */
  async setScope(mode: ExternalIndexMode, folders?: readonly string[]): Promise<ExternalIndexStatus> {
    const list = [...(folders ?? [])];
    if (mode === 'folders') {
      if (list.length < 1 || list.length > EXTERNAL_INDEX_FOLDERS_MAX || list.some((f) => typeof f !== 'string' || f.length < 1 || f.length > 1024 || CONTROL.test(f))) throw new Error('pastas inválidas');
    } else if (list.length > 0) {
      throw new Error('pastas inválidas');
    }
    const before = this.#o.scope.get();
    const next: Scope = { mode, folders: mode === 'folders' ? list : [] };
    const changed = before.mode !== next.mode || before.folders.length !== next.folders.length || before.folders.some((f, i) => f !== next.folders[i]);
    // what stays is read before the purge: a row not known to be in the new folders counts as outside them
    const kept = new Set<string>();
    if (mode === 'folders' && changed) {
      const wanted = new Set(next.folders.map(foldPath));
      for (const r of this.#o.repo.list()) if (r.cwd !== undefined && wanted.has(foldPath(r.cwd))) kept.add(`${r.provider}:${r.externalId}`);
    }
    if (changed) this.#o.repo.purge();
    this.#o.scope.set(next);
    if (mode === 'off' || (mode === 'folders' && changed)) for (const l of this.#narrowed) l(kept);
    for (const l of this.#changed) l();
    this.#scannedAt = changed ? undefined : this.#scannedAt;
    this.#o.audit('external_index_mode', { mode, folders: next.folders.length });
    if (this.active()) void this.scanNow().catch((err: unknown) => this.#o.log('external index: scan failed', { error: err instanceof Error ? err.message : String(err) }));
    return this.status();
  }

  async status(): Promise<ExternalIndexStatus> {
    const scope = this.#o.scope.get();
    if (scope.mode !== 'off') {
      const c = this.#o.repo.counts();
      return {
        mode: scope.mode,
        scanning: this.#inflight !== undefined || this.#more !== undefined,
        persisted: true,
        ...(this.#scannedAt !== undefined ? { scannedAt: this.#scannedAt } : {}),
        total: c.total,
        byProvider: c.byProvider,
        folders: this.#o.repo.folders(200),
        scopeFolders: scope.folders,
      };
    }
    // off: a live preview of what the index would hold (at least; the live scan keeps the 500 most recent per tool)
    const byProvider = { claude: 0, codex: 0, opencode: 0 };
    const byCwd = new Map<string, number>();
    let total = 0;
    for (const s of await this.#o.scanner.list()) {
      if (s.provider !== 'claude' && s.provider !== 'codex' && s.provider !== 'opencode') continue;
      byProvider[s.provider]++;
      total++;
      if (s.cwd !== undefined) byCwd.set(s.cwd, (byCwd.get(s.cwd) ?? 0) + 1);
    }
    const folders = [...byCwd.entries()]
      .map(([cwd, count]) => ({ cwd, count }))
      .sort((a, b) => b.count - a.count || (a.cwd < b.cwd ? -1 : 1))
      .slice(0, 200);
    return { mode: 'off', scanning: false, persisted: false, total, byProvider, folders, scopeFolders: [] };
  }

  get(provider: ScannedProvider, id: string): IndexRow | undefined {
    return this.#o.repo.get(provider, id);
  }

  /** The persisted sessions of one tool as listing entries (the most recent EXTERNAL_LIST_MAX), most recent first. */
  async list(provider: ScannedProvider): Promise<ExternalSession[]> {
    const can = this.#o.scanner.resumableNow();
    const cwdCache = new Map<string, boolean>();
    const out: ExternalSession[] = [];
    const now = this.#now();
    for (const r of this.#o.repo.list({ provider, limit: EXTERNAL_LIST_MAX })) {
      const resumableTool = provider === 'claude' ? can.claude : provider === 'codex' ? can.codex : false;
      let cwdFine = false;
      if (r.cwd !== undefined) {
        const hit = cwdCache.get(r.cwd);
        cwdFine = hit ?? (await cwdExists(r.cwd));
        cwdCache.set(r.cwd, cwdFine);
      }
      const reason: ExternalCode | undefined = !resumableTool ? 'provider_unavailable' : !cwdFine ? 'cwd_missing' : undefined;
      out.push({
        provider,
        externalId: r.externalId,
        title: r.title,
        ...(r.cwd !== undefined ? { cwd: r.cwd } : {}),
        startedAt: r.startedAt,
        updatedAt: r.updatedAt,
        messages: 0,
        ...(provider !== 'opencode' ? { bytes: r.bytes } : {}),
        resumable: reason === undefined,
        ...(reason !== undefined ? { reason } : {}),
        ...(r.alias !== undefined ? { alias: r.alias } : {}),
        ...(now - r.updatedAt < RECENT_ACTIVE_MS ? { recentlyActive: true } : {}),
      });
    }
    return out;
  }

  #facts(r: IndexRow, fresh: boolean): IndexedFacts | undefined {
    const home = this.#o.homeDir;
    const file = home !== undefined ? fromRel(home, r.fileRel) : undefined;
    if (file === undefined) return undefined;
    const now = this.#now();
    let updated = r.updatedAt;
    let resumableCwd = r.cwd !== undefined && !isUncPath(r.cwd);
    if (fresh) {
      // the file as it is NOW (cheap): never a link, a regular file; its mtime says whether another terminal is using it
      try {
        const st = fs.lstatSync(file);
        if (st.isSymbolicLink() || !st.isFile()) return undefined;
        updated = Math.round(st.mtimeMs);
      } catch {
        return undefined;
      }
      try {
        resumableCwd = resumableCwd && r.cwd !== undefined && fs.statSync(r.cwd).isDirectory();
      } catch {
        resumableCwd = false;
      }
    }
    const can = this.#o.scanner.resumableNow();
    const tool = r.provider === 'claude' ? can.claude : r.provider === 'codex' ? can.codex : false;
    const reason: ExternalCode | undefined = !tool ? 'provider_unavailable' : !resumableCwd ? 'cwd_missing' : undefined;
    return {
      provider: r.provider,
      externalId: r.externalId,
      name: r.alias ?? r.title,
      title: r.title,
      ...(r.alias !== undefined ? { alias: r.alias } : {}),
      ...(r.cwd !== undefined ? { cwd: r.cwd } : {}),
      updatedAt: updated,
      bytes: r.bytes,
      recentlyActive: now - updated < RECENT_ACTIVE_MS,
      resumable: reason === undefined,
      ...(reason !== undefined ? { reason } : {}),
      file,
    };
  }

  /** Synchronous and fresh (an lstat of the file, a stat of the folder): used at the moment a session is about to be resumed. */
  facts(provider: ScannedProvider, id: string): IndexedFacts | undefined {
    const row = this.#o.repo.get(provider, id);
    return row ? this.#facts(row, true) : undefined;
  }

  /** Every indexed session (most recent first) from what the index stored — no file system access. */
  all(limit: number): IndexedFacts[] {
    const out: IndexedFacts[] = [];
    for (const r of this.#o.repo.list({ limit })) {
      const f = this.#facts(r, false);
      if (f) out.push(f);
    }
    return out;
  }

  /** The user's own name for a session of another tool (no scope needed). Empty clears it. Returns the stored alias. */
  setAlias(provider: ScannedProvider, id: string, name: string): string | undefined {
    const clean = stripControl(name).replace(/\s+/g, ' ').trim();
    if (clean.length > SESSION_NAME_MAX) throw new Error('nome inválido');
    if (clean === '') {
      this.#o.repo.setAlias(provider, id, null, this.#now());
      for (const l of this.#aliased) l(provider, id, undefined);
      return undefined;
    }
    this.#o.repo.setAlias(provider, id, clean, this.#now());
    for (const l of this.#aliased) l(provider, id, clean);
    return clean;
  }
}
