import fs from 'node:fs';
import path from 'node:path';
import {
  CLAUDE_SESSION_FILE_RE,
  CODEX_ROLLOUT_RE,
  encodeClaudeProjectDir,
  type IndexRow,
  isUnderAny,
  OPENCODE_SESSION_FILE_RE,
  opencodeMessageRole,
  opencodePartText,
  type ParsedSession,
  parseClaudeHead,
  parseClaudeTranscript,
  parseCodexHead,
  parseCodexTranscript,
  parseOpencodeSession,
  type ScannedProvider,
  type TranscriptMessage,
  transcriptExcerpt,
} from '@jarbas/core';
import {
  CHAT_EXPORT_MAX,
  type ChatConversation,
  claudeChatUrl,
  EXTERNAL_HEAD_BYTES,
  EXTERNAL_PROVIDER_LABEL,
  externalResumeCommand,
  EXTERNAL_LIST_MAX,
  EXTERNAL_TAIL_BYTES,
  type ExternalCode,
  type ExternalOrigin,
  type ExternalProvider,
  type ExternalSession,
  HANDOFF_FILE_MAX,
  isValidExternalId,
  RECENT_ACTIVE_MS,
} from '@jarbas/protocol';
import type { Logger } from './server';

/*
 * Plan 3S-2 (spec §1, §3): a READ-ONLY view of the user's sessions in other tools. Nothing here ever writes, moves or
 * deletes under the home; links are never followed (neither the folders on the way nor the files); reads are bounded.
 * Per provider the listing keeps the EXTERNAL_LIST_MAX most recent sessions AFTER filtering (Jarbas's own sessions do
 * not eat the cap); every file read is cached by path + mtime + size, including the negative verdicts (ignored or
 * unparseable files are never read again until they change). Scans are async and single-flight per provider.
 * claude.ai conversations are not scanned: the desktop registers them (already parsed) and they live only in memory.
 */
export const EXTERNAL_UNAVAILABLE = 'sessões externas indisponíveis';

/** A refusal: the message IS the code (the client labels it). */
export class ExternalError extends Error {
  constructor(readonly code: ExternalCode) {
    super(code);
    this.name = 'ExternalError';
  }
}

export interface ExternalSessionsOptions {
  /** The home to scan (os.homedir() for a real data dir, the accepted test home, or undefined: nothing is scanned). */
  homeDir: string | undefined;
  /** Sessions whose cwd is under one of these are never listed (the data dir). */
  ignoredRoots: readonly string[];
  /** Read once per listing: whether the claude/codex adapters can resume (boot probes, test gate). */
  resumable(): { claude: boolean; codex: boolean };
  log: Logger;
  /** Item 0: the user's own name for a session (never written to the tool's files); decorates the live entries. */
  aliasOf?(provider: ExternalProvider, externalId: string): string | undefined;
  now?(): number;
}

type Scanned = 'claude' | 'codex' | 'opencode';

/** Item 0: a file's verdict as the persistent index holds it. */
export interface IndexVerdict {
  mtime: number;
  size: number;
  skip: boolean;
}
export interface ScanAllOptions {
  /** Time this round may spend reading files; past it the remaining files are left for the next round. */
  budgetMs: number;
  now(): number;
  /** Verdicts by home-relative file: a file with the same (mtime, size) is never read again. */
  known: ReadonlyMap<string, IndexVerdict>;
  /** The consented scope: false = not indexed (a skip verdict). Absent: everything. */
  inScope?(cwd: string | undefined): boolean;
  /** At most this many sessions (the most recent). */
  maxRows: number;
}
export interface ScanAllResult {
  /** The sessions read in this round (new or changed files only). */
  rows: Omit<IndexRow, 'alias'>[];
  /** Files judged not to be sessions (or out of scope) with their (mtime, size). */
  skips: { fileRel: string; mtime: number; size: number }[];
  /** Every file this round enumerated (read, known or left for later): what is gone from disk is not in it. */
  seen: Set<string>;
  /** False when the time budget ran out before every file was judged. */
  complete: boolean;
  reads: number;
}
/** Item 0: the persistent index behind the listing and the id lookup (set by the daemon; absent in the 3S-2 tests). */
export interface IndexSource {
  active(): boolean;
  get(provider: ScannedProvider, externalId: string): IndexRow | undefined;
  list(provider: ScannedProvider): Promise<ExternalSession[]>;
}

/** The session file relative to the home, with `/` (what the index stores: no absolute path of the user's home). */
export const homeRel = (home: string, file: string): string => path.relative(home, file).split(path.sep).join('/');
/** The absolute file of a stored relative path; undefined for anything that is not a plain path under the home (`..`, absolute, drive, backslash). */
export function fromRel(home: string, rel: string): string | undefined {
  if (rel === '' || rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.includes('\\') || rel.includes('\0')) return undefined;
  const segs = rel.split('/');
  if (segs.some((s) => s === '' || s === '.' || s === '..')) return undefined;
  return path.join(home, ...segs);
}
interface Candidate {
  file: string;
  externalId: string;
  mtime: number;
  size: number;
}
/** A file's verdict for one (mtime, size): `parsed` undefined = skip (ignored cwd, unparseable or unreadable). */
interface Seen {
  mtime: number;
  size: number;
  parsed?: ParsedSession;
}
/** A listed session of the current scan; `cwdOk` is refreshed once per scan. */
interface Kept {
  file: string;
  parsed: ParsedSession;
  /** The file's size (lstat of this scan): shown instead of the head-only message count. */
  bytes: number;
  cwdOk: boolean;
}

/** A path segment that marks a Jarbas-owned folder: its own brain work dir and the e2e temp folders. */
const IGNORED_SEGMENT = /^(?:brain-work|jarbas-e2e-.*)$/;
/** UNC / device paths (`\\server\share`, `\\?\…`, `//server/share`): never stat'ed (a network round trip, or worse). */
const UNC = /^(?:\\\\|\/\/)/;
/** opencode message/part files read for an excerpt (bounded; the most recent messages, since the excerpt is a tail). */
const OPENCODE_MESSAGES_MAX = 200;
const OPENCODE_PARTS_MAX = 50;
const OPENCODE_FILE_MAX = 1024 * 1024;
/** POSIX: open() itself refuses a final symlink. Windows has no such flag (0): the lstat + identity check covers it. */
const O_NOFOLLOW: number = fs.constants.O_NOFOLLOW ?? 0;
const fold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
const errCode = (err: unknown): string => {
  const c = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof c === 'string' && /^[A-Z0-9_]{1,32}$/.test(c) ? c : 'external_fs_error';
};
const fsError = (code: string, msg: string) => Object.assign(new Error(msg), { code });

export const isUncPath = (p: string): boolean => UNC.test(p);

/**
 * The task note that keeps a hand-off's origin (one line, ≤ ~260 chars): the tool, the title there and how to get back
 * to it — the resume command (claude/codex), the claude.ai link, or the id.
 */
export function externalOriginNote(o: ExternalOrigin): string {
  const cmd = externalResumeCommand(o.provider, o.externalId);
  const back = cmd !== undefined ? `retomar: ${cmd}` : o.url !== undefined ? `link: ${o.url}` : `id: ${o.externalId}`;
  const title = o.title.length > 0 ? ` — “${o.title}”` : '';
  return `Origem: ${EXTERNAL_PROVIDER_LABEL[o.provider]}${title} — ${back}`;
}

/** Lexical containment (no filesystem access). */
function lexicallyInside(parent: string, child: string): boolean {
  const rel = path.relative(fold(path.resolve(parent)), fold(path.resolve(child)));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * True for a cwd Jarbas owns: under an ignored root, or with a brain-work / jarbas-e2e-* segment. A UNC/device cwd is
 * compared lexically only (never resolved on the network). Fails closed.
 */
export function ignoredCwd(cwd: string, ignoredRoots: readonly string[]): boolean {
  if (cwd.split(/[\\/]+/).some((seg) => IGNORED_SEGMENT.test(seg))) return true;
  if (isUncPath(cwd)) return ignoredRoots.some((r) => lexicallyInside(r, cwd));
  try {
    return isUnderAny(cwd, ignoredRoots);
  } catch {
    return true;
  }
}

/**
 * Opens a regular, never-linked file read-only: lstat refuses a link, O_NOFOLLOW (POSIX) refuses one swapped in since,
 * and the opened file's identity (bigint dev + ino) must equal the lstat's. A filesystem without file ids (ino 0: FAT,
 * some SMB) is refused — the identity check is never a no-op.
 */
async function openRegular(file: string): Promise<{ fh: fs.promises.FileHandle; size: number }> {
  const before = await fs.promises.lstat(file, { bigint: true });
  if (before.isSymbolicLink() || !before.isFile()) throw fsError('ENOTREG', 'not a regular file');
  if (before.ino === 0n) throw fsError('ENOINO', 'no file id');
  const fh = await fs.promises.open(file, fs.constants.O_RDONLY | O_NOFOLLOW);
  try {
    const st = await fh.stat({ bigint: true });
    if (!st.isFile() || st.ino === 0n || st.ino !== before.ino || st.dev !== before.dev) throw fsError('ECHANGED', 'file changed');
    return { fh, size: Number(st.size) };
  } catch (err) {
    await fh.close();
    throw err;
  }
}

async function readExactly(fh: fs.promises.FileHandle, len: number): Promise<Buffer> {
  const buf = Buffer.alloc(len);
  let n = 0;
  while (n < len) {
    const { bytesRead } = await fh.read(buf, n, len - n, n);
    if (bytesRead === 0) break;
    n += bytesRead;
  }
  return buf.subarray(0, n);
}

/** The first `max` bytes of a regular file (never a link), as UTF-8. */
export async function readHead(file: string, max: number): Promise<string> {
  const { fh, size } = await openRegular(file);
  try {
    return (await readExactly(fh, Math.min(max, size))).toString('utf8');
  } finally {
    await fh.close();
  }
}

/**
 * The first `headMax` bytes of a regular file (never a link) and, when the file is larger, its last `tailMax` bytes
 * (never overlapping the head): one open, two bounded reads, never the whole file. The tail is whole lines only: a
 * line (or UTF-8 sequence) the chunk starts inside is dropped. The size is the opened file's (fstat).
 */
export async function readHeadTail(file: string, headMax: number, tailMax: number): Promise<{ head: string; tail?: string; size: number }> {
  const { fh, size } = await openRegular(file);
  try {
    const head = (await readExactly(fh, Math.min(headMax, size))).toString('utf8');
    if (size <= headMax || tailMax <= 0) return { head, size };
    const start = Math.max(headMax, size - tailMax);
    // one byte before the chunk tells whether it starts on a line boundary (that byte is a newline)
    const buf = Buffer.alloc(size - start + 1);
    let n = 0;
    while (n < buf.length) {
      const { bytesRead } = await fh.read(buf, n, buf.length - n, start - 1 + n);
      if (bytesRead === 0) break;
      n += bytesRead;
    }
    const chunk = buf.subarray(0, n);
    // from the last newline at or before `start`: whole lines only (a line cut by the start, or a UTF-8 sequence, is dropped)
    const nl = chunk.indexOf(0x0a);
    return { head, tail: nl === -1 ? '' : chunk.subarray(nl + 1).toString('utf8'), size };
  } finally {
    await fh.close();
  }
}

/** A whole regular file (never a link) of at most `max` bytes; larger: ExternalError too_large (checked before reading). */
async function readBounded(file: string, max: number): Promise<string> {
  const { fh, size } = await openRegular(file);
  try {
    if (size > max) throw new ExternalError('too_large');
    const buf = await readExactly(fh, size + 1);
    if (buf.length > max) throw new ExternalError('too_large'); // grew since the fstat
    return buf.toString('utf8');
  } finally {
    await fh.close();
  }
}

const lstat = async (p: string): Promise<fs.Stats | undefined> => {
  try {
    return await fs.promises.lstat(p);
  } catch {
    return undefined;
  }
};

/** `base/seg1/seg2/…` when every segment is a real (never linked) directory; undefined otherwise. `base` itself is taken as given. */
async function realDir(base: string, ...segments: string[]): Promise<string | undefined> {
  let cur = base;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    const st = await lstat(cur);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return undefined;
  }
  return cur;
}

interface Entry {
  name: string;
  st: fs.Stats;
}
/**
 * Real (never linked) directories or files directly under `dir` with their lstat, sorted by name; [] when unreadable.
 * The dirent's own type AND each entry's lstat are checked (a junction/symlink is never entered nor read).
 */
async function entries(dir: string, kind: 'dir' | 'file', accept: (name: string) => boolean = () => true): Promise<Entry[]> {
  let list: fs.Dirent[];
  try {
    list = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: Entry[] = [];
  for (const d of list) {
    if (d.isSymbolicLink() || !(kind === 'dir' ? d.isDirectory() : d.isFile()) || !accept(d.name)) continue;
    const st = await lstat(path.join(dir, d.name));
    if (st && !st.isSymbolicLink() && (kind === 'dir' ? st.isDirectory() : st.isFile())) out.push({ name: d.name, st });
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
/** Whole milliseconds (as Stats.mtime): NTFS keeps 100 ns ticks that a Date-based utimes or a copy tool drops; size guards the rest. */
const candidate = (dir: string, e: Entry, externalId: string): Candidate => ({
  file: path.join(dir, e.name),
  externalId,
  mtime: Math.round(e.st.mtimeMs),
  size: e.st.size,
});
const newestFirst = (a: Candidate, b: Candidate) => b.mtime - a.mtime;

/** The cwd exists as a directory; UNC/device paths are never stat'ed (cwd_missing). */
async function cwdOk(cwd: string | undefined): Promise<boolean> {
  if (cwd === undefined || isUncPath(cwd)) return false;
  try {
    return (await fs.promises.stat(cwd)).isDirectory();
  } catch {
    return false;
  }
}
export const cwdExists = cwdOk;

export class ExternalSessions {
  readonly #o: ExternalSessionsOptions;
  /** Per provider, every file read so far (by path) with its verdict for that mtime + size. */
  readonly #seen = new Map<Scanned, Map<string, Seen>>();
  /** Single flight: concurrent listings of a provider share one scan. */
  readonly #inflight = new Map<Scanned, Promise<Map<string, Kept>>>();
  /** claude.ai conversations registered by the desktop (insertion order; replace clears). */
  readonly #chats = new Map<string, ChatConversation>();

  #index: IndexSource | undefined;

  /** The scanned home (undefined: nothing is scanned). */
  get homeDir(): string | undefined {
    return this.#o.homeDir;
  }

  constructor(o: ExternalSessionsOptions) {
    this.#o = o;
  }

  /** Item 0: the persistent index behind the listing (when active) and the id lookup fallback. */
  setIndexSource(src: IndexSource): void {
    this.#index = src;
  }

  /** What the adapters can resume right now (boot probes / test gate). */
  resumableNow(): { claude: boolean; codex: boolean } {
    return this.#o.resumable();
  }

  /** The sessions of `provider` (or all), most recently updated first. Each call rescans (lstat + cache). */
  async list(provider?: ExternalProvider): Promise<ExternalSession[]> {
    const providers: ExternalProvider[] = provider ? [provider] : ['claude', 'codex', 'opencode', 'claude-chat'];
    const can = this.#o.resumable();
    const out: ExternalSession[] = [];
    for (const p of providers) {
      if (p === 'claude-chat') {
        for (const c of this.#chats.values()) out.push(this.#chatEntry(c));
        continue;
      }
      // Item 0: with the index on, the listing is the index's (persistent, beyond the live cap)
      if (this.#index?.active()) {
        out.push(...(await this.#index.list(p)));
        continue;
      }
      for (const k of (await this.#scan(p)).values()) out.push(this.#entry(p, k, can));
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /**
   * Item 0: ONE full pass over a provider's files for the persistent index — no list cap, bounded by a time budget. Files
   * whose (mtime, size) verdict is already known are not read; the rest are read in order (newest first) until the budget
   * ends; a file left for later still counts as seen. Read-only, never follows a link, same bounded reads as the live scan.
   */
  async scanAll(provider: Scanned, o: ScanAllOptions): Promise<ScanAllResult> {
    const result: ScanAllResult = { rows: [], skips: [], seen: new Set<string>(), complete: true, reads: 0 };
    const home = this.#o.homeDir;
    if (home === undefined) return result;
    const deadline = o.now() + o.budgetMs;
    const ids = new Set<string>();
    let kept = 0; // sessions the index holds after this round: known ones plus the rows added here
    outer: for await (const batch of this.#batches(provider)) {
      for (const c of batch) {
        if (kept >= o.maxRows) break outer; // the rest is older
        const rel = homeRel(home, c.file);
        result.seen.add(rel);
        const prior = o.known.get(rel);
        if (prior && prior.mtime === c.mtime && prior.size === c.size) {
          if (!prior.skip) kept++;
          continue;
        }
        if (o.now() >= deadline) {
          result.complete = false;
          continue;
        }
        result.reads++;
        const seen = await this.#read(provider, c);
        const skip = () => result.skips.push({ fileRel: rel, mtime: c.mtime, size: c.size });
        const parsed = seen.parsed;
        if (!parsed || o.inScope?.(parsed.cwd) === false || ids.has(c.externalId)) {
          skip();
          continue;
        }
        ids.add(c.externalId);
        kept++;
        result.rows.push({
          provider,
          externalId: c.externalId,
          title: parsed.title,
          ...(parsed.cwd !== undefined ? { cwd: parsed.cwd } : {}),
          startedAt: parsed.startedAt,
          updatedAt: parsed.updatedAt,
          bytes: c.size,
          fileRel: rel,
          fileMtime: c.mtime,
          fileSize: c.size,
        });
      }
    }
    return result;
  }

  /** The file (scanned providers) and current entry of one session; `not_found` for an unknown or malformed id. */
  async resolve(provider: ExternalProvider, externalId: string): Promise<{ file?: string; entry: ExternalSession }> {
    if (!isValidExternalId(provider, externalId)) throw new ExternalError('not_found');
    if (provider === 'claude-chat') {
      const c = this.#chats.get(externalId);
      if (!c) throw new ExternalError('not_found');
      return { entry: this.#chatEntry(c) };
    }
    const key = provider === 'opencode' ? externalId : externalId.toLowerCase();
    const kept = (await this.#scan(provider)).get(key);
    if (!kept) return this.#resolveIndexed(provider, key);
    return { file: kept.file, entry: this.#entry(provider, kept, this.#o.resumable()) };
  }

  /** Item 0: a session the live top-N no longer holds, from the index; the file is re-checked (a regular, unlinked file under the home) now. */
  async #resolveIndexed(provider: Scanned, id: string): Promise<{ file?: string; entry: ExternalSession }> {
    const row = this.#index?.get(provider, id);
    const home = this.#o.homeDir;
    const file = row !== undefined && home !== undefined ? fromRel(home, row.fileRel) : undefined;
    if (row === undefined || file === undefined) throw new ExternalError('not_found');
    try {
      const { fh } = await openRegular(file);
      await fh.close();
    } catch {
      throw new ExternalError('not_found');
    }
    const can = this.#o.resumable();
    const resumable = provider === 'claude' ? can.claude : provider === 'codex' ? can.codex : false;
    const cwdFine = await cwdOk(row.cwd);
    const reason: ExternalCode | undefined = !resumable ? 'provider_unavailable' : !cwdFine ? 'cwd_missing' : undefined;
    const now = (this.#o.now ?? Date.now)();
    const alias = row.alias ?? this.#o.aliasOf?.(provider, row.externalId);
    return {
      file,
      entry: {
        provider,
        externalId: row.externalId,
        title: row.title,
        ...(row.cwd !== undefined ? { cwd: row.cwd } : {}),
        startedAt: row.startedAt,
        updatedAt: row.updatedAt,
        messages: 0,
        ...(provider !== 'opencode' ? { bytes: row.bytes } : {}),
        resumable: reason === undefined,
        ...(reason !== undefined ? { reason } : {}),
        ...(alias !== undefined ? { alias } : {}),
        ...(now - row.updatedAt < RECENT_ACTIVE_MS ? { recentlyActive: true } : {}),
      },
    };
  }

  /** The hand-off excerpt (tools omitted, the tail within HANDOFF_EXCERPT_MAX). Reads the whole file, bounded. */
  async excerpt(provider: ExternalProvider, externalId: string): Promise<{ entry: ExternalSession; excerpt: string }> {
    const r = await this.resolve(provider, externalId);
    if (provider === 'claude-chat') return { entry: r.entry, excerpt: this.#chats.get(externalId)!.excerpt };
    let messages: TranscriptMessage[];
    if (provider === 'opencode') messages = await this.#opencodeMessages(r.entry.externalId);
    else {
      let text: string;
      try {
        text = await readBounded(r.file!, HANDOFF_FILE_MAX);
      } catch (err) {
        if (err instanceof ExternalError) throw err;
        this.#o.log('external: could not read a session file', { provider, code: errCode(err) });
        throw new ExternalError('not_found');
      }
      messages = provider === 'claude' ? parseClaudeTranscript(text) : parseCodexTranscript(text);
    }
    const excerpt = messages.length > 0 ? transcriptExcerpt(messages) : transcriptExcerpt([{ role: 'user', text: r.entry.title }]);
    return { entry: r.entry, excerpt };
  }

  /** Registers (or replaces) the desktop's parsed claude.ai conversations; returns how many this call kept (≤ CHAT_EXPORT_MAX in all). */
  registerChat(replace: boolean, conversations: readonly ChatConversation[]): number {
    if (replace) this.#chats.clear();
    let kept = 0;
    for (const c of conversations) {
      if (!this.#chats.has(c.externalId) && this.#chats.size >= CHAT_EXPORT_MAX) continue;
      this.#chats.set(c.externalId, c);
      kept++;
    }
    return kept;
  }

  #chatEntry(c: ChatConversation): ExternalSession {
    // the link only for a UUID id (the export's conversation uuid); an opaque id gets none
    const url = claudeChatUrl(c.externalId);
    return {
      provider: 'claude-chat',
      externalId: c.externalId,
      title: c.title,
      startedAt: c.startedAt,
      updatedAt: c.updatedAt,
      messages: c.messages,
      ...(url !== undefined ? { url } : {}),
      resumable: false,
      reason: 'provider_unavailable',
    };
  }

  /**
   * Where a Jarbas session (or task) comes from, re-resolved from this listing (never the client's word): the tool,
   * the id (the resume key), the title there and, for claude.ai, the link. `not_found` for an unknown id.
   */
  async origin(provider: ExternalProvider, externalId: string): Promise<ExternalOrigin> {
    const { entry } = await this.resolve(provider, externalId);
    return { provider, externalId: entry.externalId, title: entry.title, ...(entry.url !== undefined ? { url: entry.url } : {}) };
  }

  #entry(provider: Scanned, k: Kept, can: { claude: boolean; codex: boolean }): ExternalSession {
    const p = k.parsed;
    const resumable = provider === 'claude' ? can.claude : provider === 'codex' ? can.codex : false;
    const reason: ExternalCode | undefined = !resumable ? 'provider_unavailable' : !k.cwdOk ? 'cwd_missing' : undefined;
    const alias = this.#o.aliasOf?.(provider, p.externalId);
    const now = (this.#o.now ?? Date.now)();
    return {
      provider,
      externalId: p.externalId,
      title: p.title,
      ...(p.cwd !== undefined ? { cwd: p.cwd } : {}),
      startedAt: p.startedAt,
      updatedAt: p.updatedAt,
      messages: p.messages,
      // the session file's size: the honest "how big" (the head-only count is a lower bound); not for opencode's metadata file
      ...(provider !== 'opencode' ? { bytes: k.bytes } : {}),
      resumable: reason === undefined,
      ...(reason !== undefined ? { reason } : {}),
      ...(alias !== undefined ? { alias } : {}),
      // a file touched in the last two minutes may be open in another terminal
      ...(now - p.updatedAt < RECENT_ACTIVE_MS ? { recentlyActive: true } : {}),
    };
  }

  /** Claude project folders that hold Jarbas's own sessions (the brain's `claude -p` under <dataDir>/brain/work). */
  #ownClaudeFolder(name: string): boolean {
    return this.#o.ignoredRoots.some((root) => {
      const prefix = fold(encodeClaudeProjectDir(path.resolve(root)));
      const n = fold(name);
      return n === prefix || n.startsWith(`${prefix}-`);
    });
  }

  /**
   * Candidate session files in batches, each newest first (never links; subfolders never entered beyond the layout).
   * Claude and opencode: one batch with every file (lstat only). Codex: one batch per day folder, newest day first,
   * so the scan can stop walking once it has kept EXTERNAL_LIST_MAX sessions.
   */
  async *#batches(provider: Scanned): AsyncGenerator<Candidate[]> {
    const home = this.#o.homeDir;
    if (home === undefined) return;
    if (provider === 'claude') {
      const root = await realDir(home, '.claude', 'projects');
      if (root === undefined) return;
      const out: Candidate[] = [];
      for (const proj of await entries(root, 'dir', (n) => !this.#ownClaudeFolder(n))) {
        const dir = path.join(root, proj.name);
        for (const e of await entries(dir, 'file', (n) => CLAUDE_SESSION_FILE_RE.test(n))) {
          out.push(candidate(dir, e, CLAUDE_SESSION_FILE_RE.exec(e.name)![1]!.toLowerCase()));
        }
      }
      yield out.sort(newestFirst);
    } else if (provider === 'codex') {
      const root = await realDir(home, '.codex', 'sessions');
      if (root === undefined) return;
      const desc = (es: Entry[]) => es.reverse();
      for (const y of desc(await entries(root, 'dir', (n) => /^\d{4}$/.test(n)))) {
        for (const mo of desc(await entries(path.join(root, y.name), 'dir', (n) => /^\d{2}$/.test(n)))) {
          for (const d of desc(await entries(path.join(root, y.name, mo.name), 'dir', (n) => /^\d{2}$/.test(n)))) {
            const dir = path.join(root, y.name, mo.name, d.name);
            const files = await entries(dir, 'file', (n) => CODEX_ROLLOUT_RE.test(n));
            yield files.map((e) => candidate(dir, e, CODEX_ROLLOUT_RE.exec(e.name)![2]!.toLowerCase())).sort(newestFirst);
          }
        }
      }
    } else {
      const root = await realDir(home, '.local', 'share', 'opencode', 'storage', 'session');
      if (root === undefined) return;
      const out: Candidate[] = [];
      for (const hash of await entries(root, 'dir')) {
        const dir = path.join(root, hash.name);
        for (const e of await entries(dir, 'file', (n) => OPENCODE_SESSION_FILE_RE.test(n))) {
          out.push(candidate(dir, e, OPENCODE_SESSION_FILE_RE.exec(e.name)![1]!));
        }
      }
      yield out.sort(newestFirst);
    }
  }

  #scan(provider: Scanned): Promise<Map<string, Kept>> {
    const running = this.#inflight.get(provider);
    if (running) return running;
    const p = this.#doScan(provider).finally(() => this.#inflight.delete(provider));
    this.#inflight.set(provider, p);
    return p;
  }

  /**
   * Rescans one provider: files whose (path, mtime, size) were seen keep their verdict — positive or negative — and are
   * never read again; the rest are read (64 KB of head; for Claude also 64 KB of tail). Stops at EXTERNAL_LIST_MAX kept sessions (the cap counts only listed ones).
   */
  async #doScan(provider: Scanned): Promise<Map<string, Kept>> {
    const prev = this.#seen.get(provider) ?? new Map<string, Seen>();
    const next = new Map<string, Seen>();
    const kept = new Map<string, Kept>();
    for await (const batch of this.#batches(provider)) {
      for (const c of batch) {
        if (kept.size >= EXTERNAL_LIST_MAX) break;
        let seen = prev.get(c.file);
        if (!seen || seen.mtime !== c.mtime || seen.size !== c.size) seen = await this.#read(provider, c);
        next.set(c.file, seen);
        if (!seen.parsed || kept.has(c.externalId)) continue; // a skip; or the same id twice (the newest wins)
        kept.set(c.externalId, { file: c.file, parsed: seen.parsed, bytes: c.size, cwdOk: await cwdOk(seen.parsed.cwd) });
      }
      if (kept.size >= EXTERNAL_LIST_MAX) break;
    }
    this.#seen.set(provider, next);
    return kept;
  }

  /** One file's verdict: its parsed head, or a skip (unreadable, unparseable, or a cwd Jarbas owns). */
  async #read(provider: Scanned, c: Candidate): Promise<Seen> {
    const skip: Seen = { mtime: c.mtime, size: c.size };
    let head: string;
    let tail: string | undefined;
    try {
      // Claude Code appends its title entries as the session goes: a long file's title is near its end (bounded tail)
      if (provider === 'claude') ({ head, tail } = await readHeadTail(c.file, EXTERNAL_HEAD_BYTES, EXTERNAL_TAIL_BYTES));
      else head = await readHead(c.file, EXTERNAL_HEAD_BYTES);
    } catch (err) {
      this.#o.log('external: could not read a session file', { provider, code: errCode(err) });
      return skip;
    }
    const facts = { externalId: c.externalId, mtime: c.mtime };
    const parsed = provider === 'claude' ? parseClaudeHead(head, facts, tail) : provider === 'codex' ? parseCodexHead(head, facts) : parseOpencodeSession(head, facts);
    if (!parsed) return skip;
    if (parsed.cwd !== undefined && ignoredCwd(parsed.cwd, this.#o.ignoredRoots)) return skip;
    // the id is always the file's (the parsers may read one from inside; the file name is what we resolve by)
    return { mtime: c.mtime, size: c.size, parsed: { ...parsed, externalId: c.externalId } };
  }

  /**
   * opencode: storage/message/<session>/<msg>.json (role) + storage/part/<msg>/<part>.json (text parts), bounded: the
   * most recent OPENCODE_MESSAGES_MAX messages, OPENCODE_PARTS_MAX parts each, files ≤ OPENCODE_FILE_MAX, and at most
   * HANDOFF_FILE_MAX bytes read in all (beyond: too_large, like a big Claude/Codex file).
   */
  async #opencodeMessages(sessionId: string): Promise<TranscriptMessage[]> {
    const home = this.#o.homeDir;
    if (home === undefined) return [];
    const storage = await realDir(home, '.local', 'share', 'opencode', 'storage');
    if (storage === undefined) return [];
    const msgDir = await realDir(storage, 'message', sessionId);
    if (msgDir === undefined) return [];
    let budget = HANDOFF_FILE_MAX;
    const take = (e: Entry): boolean => {
      if (e.st.size > OPENCODE_FILE_MAX) return false;
      budget -= e.st.size;
      if (budget < 0) throw new ExternalError('too_large');
      return true;
    };
    const out: TranscriptMessage[] = [];
    for (const m of (await entries(msgDir, 'file')).slice(-OPENCODE_MESSAGES_MAX)) {
      if (!take(m)) continue;
      let role: ReturnType<typeof opencodeMessageRole>;
      try {
        role = opencodeMessageRole(await readHead(path.join(msgDir, m.name), OPENCODE_FILE_MAX));
      } catch {
        continue;
      }
      if (!role) continue;
      const partDir = await realDir(storage, 'part', role.id);
      if (partDir === undefined) continue;
      const texts: string[] = [];
      for (const part of (await entries(partDir, 'file')).slice(0, OPENCODE_PARTS_MAX)) {
        if (!take(part)) continue;
        try {
          const t = opencodePartText(await readHead(path.join(partDir, part.name), OPENCODE_FILE_MAX));
          if (t !== undefined) texts.push(t);
        } catch {
          // skipped
        }
      }
      const text = texts.join('\n').trim();
      if (text.length > 0) out.push({ role: role.role, text });
    }
    return out;
  }
}
