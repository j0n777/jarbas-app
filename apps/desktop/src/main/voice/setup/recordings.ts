import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SETUP_CLIP_MAX, SetupPhrase } from '@jarbas/protocol';
import { z } from 'zod';
import { insideOrSame, realLocation } from '../fake-gate';
import { clipWav, readClipWav } from './wav';

/**
 * The ONLY place audio is ever written to disk (spec 3B.1 §4, the explicit exception to "audio never on disk"):
 * `<home>/jarbas-wakeword-recordings/<AAAAMMDD-HHMMSS>/NN.wav` + `index.json`, only the clips the user kept in step ③.
 * Never inside the repository nor the data dir (create() refuses such a root); deletable from the app.
 */
export const RECORDINGS_DIR = 'jarbas-wakeword-recordings';
const SESSION = /^\d{8}-\d{6}$/;
const CLIP_FILE = /^\d{2}\.wav$/;
const INDEX = 'index.json';
const TMP_FILE = /^(\d{2}\.wav|index\.json)\.[0-9a-f]{12}\.tmp$/;
/** Owner-only where the OS honours POSIX modes (on Windows the folder inherits the user profile's ACL). */
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
/** run_pipeline.py marks tools/wakeword/data when generate.py derived clips from the recordings. */
export const USER_DERIVED_MARKER = '.user-derived';
/** What "apagar todos" removes from tools/wakeword/data when marked (the marker last). */
export const USER_DERIVED_FILES = ['clips.npz', 'manifest.jsonl', 'features-train.npz', 'features-test.npz', USER_DERIVED_MARKER] as const;

export const ClipEntry = z
  .object({ n: z.number().int().min(1).max(99), file: z.string().regex(CLIP_FILE), phrase: SetupPhrase, recordedAt: z.number().int().nonnegative() })
  .strict();
export type ClipEntry = z.infer<typeof ClipEntry>;
export const ClipIndex = z.object({ version: z.literal(1), clips: z.array(ClipEntry).max(SETUP_CLIP_MAX) }).strict();
export type ClipIndex = z.infer<typeof ClipIndex>;

export const recordingsRoot = (home: string): string => path.join(home, RECORDINGS_DIR);

/** `20261005-143012` (local time): one folder per assistant session. */
export function sessionName(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function writeAtomic(file: string, data: Uint8Array | string): Promise<void> {
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await fs.promises.writeFile(tmp, data, { mode: FILE_MODE, flag: 'wx' });
    await fs.promises.rename(tmp, file);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

export class RecordingStore {
  readonly root: string;
  readonly #now: () => number;
  #session: string | undefined;
  #clips: ClipEntry[] = [];
  /** The highest clip number used in this session. */
  #lastN = 0;

  /**
   * undefined (recording unavailable) for a relative root or one inside a forbidden folder — the repository, the data
   * dir — judged by real locations (links resolved, also for folders not created yet).
   */
  static create(o: { root: string; forbidden: readonly string[]; now?(): number }): RecordingStore | undefined {
    if (!path.isAbsolute(o.root)) return undefined;
    const root = realLocation(o.root);
    if (!root) return undefined;
    for (const f of o.forbidden) {
      const real = realLocation(f);
      // neither inside a forbidden folder nor holding one (a root at the home that contains the repo/data dir)
      if (!real || insideOrSame(real, root) || insideOrSame(root, real)) return undefined;
    }
    return new RecordingStore(root, o.now ?? Date.now);
  }

  private constructor(root: string, now: () => number) {
    this.root = root;
    this.#now = now;
  }

  /** The session folder clips go to: resumed at startup (resume), else created by the first kept clip. */
  get session(): string | undefined {
    return this.#session;
  }

  get clips(): readonly ClipEntry[] {
    return this.#clips;
  }

  /** The highest clip number used in the session (numbers are never reused; 99 is the last). */
  get lastNumber(): number {
    return this.#lastN;
  }

  /**
   * After a restart (spec 3B.1 §2 ③, "as gravações continuam"): the MOST RECENT session folder this app wrote (by its
   * AAAAMMDD-HHMMSS name; a real folder directly in the root, never a link; an index.json that passes the strict
   * schema, with one entry per number and NN.wav matching it) becomes this store's session again. Its clips whose WAV is
   * still a plain file are listed; new clips append to that folder, numbered after the highest number listed in the
   * index or left there as an NN.wav (a number deleted before the restart is gone from both, so it may come back). A folder with an invalid index is skipped (the next most recent is tried); older
   * sessions are not counted (they stay on disk until "apagar todos"). Only while this store has no session yet.
   * Returns whether a session was resumed.
   */
  async resume(): Promise<boolean> {
    if (this.#session) return false;
    const dirs = await this.#sessionDirs();
    dirs.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
    for (const { dir } of dirs) {
      let index: ClipIndex;
      try {
        const raw = await fs.promises.readFile(this.#confine(path.join(dir, INDEX)), 'utf8');
        index = ClipIndex.parse(JSON.parse(raw));
      } catch {
        continue;
      }
      const numbers = index.clips.map((c) => c.n);
      if (new Set(numbers).size !== numbers.length) continue;
      if (index.clips.some((c) => c.file !== `${String(c.n).padStart(2, '0')}.wav`)) continue;
      let files: string[];
      try {
        files = await fs.promises.readdir(dir);
      } catch {
        continue;
      }
      const clips: ClipEntry[] = [];
      for (const c of index.clips) {
        const st = await fs.promises.lstat(path.join(dir, c.file)).catch(() => undefined);
        if (st?.isFile()) clips.push(c);
      }
      const leftover = files.filter((f) => CLIP_FILE.test(f)).map((f) => Number(f.slice(0, 2)));
      this.#session = this.#confine(dir);
      this.#clips = clips;
      this.#lastN = Math.max(0, ...numbers, ...leftover);
      return true;
    }
    return false;
  }

  async keep(pcm: Int16Array, phrase: SetupPhrase): Promise<ClipEntry> {
    if (this.#clips.length >= SETUP_CLIP_MAX) throw new Error('clipes demais nesta sessão');
    const kept = SetupPhrase.parse(phrase);
    const wav = clipWav(pcm);
    // numbers are never reused within a session (a deleted 02.wav is not replaced by a new 02.wav)
    const n = this.#lastN + 1;
    if (n > 99) throw new Error('numeração de clipes esgotada');
    if (!this.#session) {
      // judged before anything is created, and again once it exists (a link planted in between)
      const dir = this.#confine(path.join(this.root, sessionName(this.#now())));
      await fs.promises.mkdir(dir, { recursive: true, mode: DIR_MODE });
      this.#session = this.#confine(dir);
    }
    const entry: ClipEntry = { n, file: `${String(n).padStart(2, '0')}.wav`, phrase: kept, recordedAt: this.#now() };
    const next = [...this.#clips, entry];
    const file = this.#confine(path.join(this.#session, entry.file));
    await writeAtomic(file, wav);
    // the number is spent once its file existed, even if the index fails below (numbers are never reused)
    this.#lastN = n;
    // published only once index.json lists it: a failed index write rolls the WAV back and leaves the count as it was
    try {
      await this.#writeIndex(next);
    } catch (e) {
      await fs.promises.rm(file, { force: true }).catch(() => {});
      throw e;
    }
    this.#clips = next;
    return entry;
  }

  async read(n: number): Promise<Int16Array | undefined> {
    const c = this.#clips.find((x) => x.n === n);
    if (!c || !this.#session) return undefined;
    try {
      return readClipWav(await fs.promises.readFile(this.#confine(path.join(this.#session, c.file))));
    } catch {
      return undefined;
    }
  }

  async remove(n: number): Promise<boolean> {
    const c = this.#clips.find((x) => x.n === n);
    if (!c || !this.#session) return false;
    await fs.promises.rm(this.#confine(path.join(this.#session, c.file)), { force: true });
    this.#clips = this.#clips.filter((x) => x.n !== n);
    await this.#writeIndex();
    return true;
  }

  /**
   * "Apagar todos": every session folder this app writes (name AAAAMMDD-HHMMSS, holding an index.json, a real folder —
   * never a link — whose real location is inside the root) loses its clips, its index and leftover temporary files; the
   * folder goes when empty. Anything else — record.py's files, a folder of the user's, a file the user put in a session —
   * stays. Returns how many clips were removed.
   */
  async removeAll(): Promise<number> {
    let removed = 0;
    for (const { dir } of await this.#sessionDirs()) {
      let files: string[];
      try {
        files = await fs.promises.readdir(dir);
      } catch {
        continue;
      }
      if (!files.includes(INDEX)) continue;
      for (const f of files) {
        if (!CLIP_FILE.test(f) && f !== INDEX && !TMP_FILE.test(f)) continue;
        const fst = await fs.promises.lstat(path.join(dir, f)).catch(() => undefined);
        if (!fst?.isFile()) continue;
        await fs.promises.rm(path.join(dir, f), { force: true });
        if (CLIP_FILE.test(f)) removed++;
      }
      await fs.promises.rmdir(dir).catch(() => {});
    }
    this.#session = undefined;
    this.#clips = [];
    this.#lastN = 0;
    return removed;
  }

  /** The folders named like a session that are real folders (never links) directly inside the root, really located. */
  async #sessionDirs(): Promise<{ name: string; dir: string }[]> {
    if (realLocation(this.root) !== this.root) return [];
    let names: string[];
    try {
      names = await fs.promises.readdir(this.root);
    } catch {
      return [];
    }
    const out: { name: string; dir: string }[] = [];
    for (const name of names) {
      if (!SESSION.test(name)) continue;
      const dir = path.join(this.root, name);
      const st = await fs.promises.lstat(dir).catch(() => undefined);
      if (!st?.isDirectory() || st.isSymbolicLink()) continue;
      const real = realLocation(dir);
      if (!real || !insideOrSame(this.root, real) || path.dirname(real) !== this.root) continue;
      out.push({ name, dir });
    }
    return out;
  }

  /** A path the store is about to touch: inside the root both as written and as really located, or a throw. */
  #confine(p: string): string {
    const real = realLocation(p);
    if (!insideOrSame(this.root, p) || !real || !insideOrSame(this.root, real) || real === this.root) throw new Error('caminho fora da pasta de gravações');
    return p;
  }

  async #writeIndex(clips: readonly ClipEntry[] = this.#clips): Promise<void> {
    if (!this.#session) return;
    const index: ClipIndex = ClipIndex.parse({ version: 1, clips });
    await writeAtomic(this.#confine(path.join(this.#session, INDEX)), `${JSON.stringify(index, null, 2)}\n`);
  }
}

/**
 * The training data run_pipeline.py derived from the user's clips (tools/wakeword/data), only when it marked it. Only
 * the fixed file names, only plain files directly in that folder (never a link).
 */
export async function removeUserDerived(dataDir: string): Promise<boolean> {
  if (!path.isAbsolute(dataDir)) return false;
  const marker = await fs.promises.lstat(path.join(dataDir, USER_DERIVED_MARKER)).catch(() => undefined);
  if (!marker?.isFile()) return false;
  for (const f of USER_DERIVED_FILES) {
    const file = path.join(dataDir, f);
    const st = await fs.promises.lstat(file).catch(() => undefined);
    if (!st || st.isDirectory()) continue;
    await fs.promises.rm(file, { force: true });
  }
  return true;
}
