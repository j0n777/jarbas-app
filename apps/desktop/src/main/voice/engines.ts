import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { EngineState, VoiceSettings } from '@jarbas/protocol';
import { type GgmlModel, type PiperVoiceName, type TreeEntry, type VoiceItemSpec, isPinnedSha, treeDigestInput } from '@jarbas/voice';
import type { TinyAsrFiles } from './tinyasr';

export const voiceDirOf = (dataDir: string): string => path.join(dataDir, 'voice');

/** `<voiceDir>/<rel>` for a table destination (forward slashes, relative, no `..`): anything else throws. */
export function itemPath(voiceDir: string, rel: string): string {
  const parts = rel.split('/');
  if (rel.length === 0 || rel.includes('\\') || rel.includes(':') || rel.startsWith('/') || parts.some((p) => p === '' || p === '.' || p === '..')) {
    throw new Error(`destino inválido na tabela de motores: ${rel}`);
  }
  return path.join(voiceDir, ...parts);
}

export async function sha256File(file: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) h.update(chunk as Buffer);
  return h.digest('hex');
}

const shaText = (s: string) => createHash('sha256').update(s).digest('hex');

/**
 * The digest of an extracted tree (spec §5): every file by relative path, size and content; links by their target
 * text (never followed); empty directories do not count. Deterministic: entries are sorted by treeDigestInput. Any
 * other kind of entry (socket, device…) throws. An aborted `signal` stops the walk (throws).
 */
export async function treeDigest(dir: string, signal?: AbortSignal): Promise<string> {
  const entries: TreeEntry[] = [];
  const walk = async (rel: string): Promise<void> => {
    for (const d of await fs.promises.readdir(rel ? path.join(dir, rel) : dir, { withFileTypes: true })) {
      signal?.throwIfAborted();
      const r = rel ? `${rel}/${d.name}` : d.name;
      const abs = path.join(dir, r);
      if (d.isSymbolicLink()) {
        const target = await fs.promises.readlink(abs);
        entries.push({ path: r, kind: 'link', size: Buffer.byteLength(target), sha256: shaText(target) });
      } else if (d.isDirectory()) await walk(r);
      else if (d.isFile()) entries.push({ path: r, kind: 'file', size: (await fs.promises.lstat(abs)).size, sha256: await sha256File(abs) });
      else throw new Error(`entrada inesperada no pacote extraído: ${r}`);
    }
  };
  await walk('');
  return shaText(treeDigestInput(entries));
}

/** Cheap fingerprint of a tree (every entry's path, kind, size, times and inode): any added, removed or touched entry changes it. */
async function treeFingerprint(dir: string): Promise<string> {
  const h = createHash('sha256');
  const lines: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    for (const d of await fs.promises.readdir(rel ? path.join(dir, rel) : dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      const st = await fs.promises.lstat(path.join(dir, r));
      lines.push(`${r}\0${st.mode}\0${st.size}\0${st.mtimeMs}\0${st.ctimeMs}\0${st.ino}`);
      if (d.isDirectory() && !d.isSymbolicLink()) await walk(r);
    }
  };
  await walk('');
  for (const l of lines.sort()) h.update(`${l}\n`);
  return h.digest('hex');
}

export type ItemCheck = 'ready' | 'missing' | 'mismatch' | 'unverified';

/**
 * Hashes computed in this app session, keyed by path + size + times (+ inode): a changed file — or, for a tree, any
 * added, removed or changed entry — is hashed again.
 *
 * Accepted limit (TOCTOU, review of Task 6): a check proves the bytes at check time only. Whoever can write to the
 * data dir between the check and the spawn — or rewrite a file keeping its size and restoring its times, which ctime
 * and inode make hard but not impossible — can still swap it; the data dir is the user's own (secureDir), and the
 * spec's model is "verify at every engine start", not continuous integrity.
 */
export class VerifyCache {
  readonly #m = new Map<string, string>();
  async hash(key: string, compute: () => Promise<string>): Promise<string> {
    const hit = this.#m.get(key);
    if (hit !== undefined) return hit;
    const v = await compute();
    this.#m.set(key, v);
    return v;
  }
}

const stat = async (p: string) => {
  try {
    return await fs.promises.stat(p);
  } catch {
    return undefined;
  }
};

/** Whether an item is in place and matches the fixed table (spec §5: checked before every engine start). */
export async function checkItem(voiceDir: string, spec: VoiceItemSpec, cache?: VerifyCache): Promise<ItemCheck> {
  const dest = itemPath(voiceDir, spec.dest);
  const st = await stat(dest);
  if (!st) return 'missing';
  try {
    if (spec.kind === 'file') {
      if (!st.isFile() || st.size !== spec.bytes) return 'mismatch';
      const run = () => sha256File(dest);
      const got = cache ? await cache.hash(`${dest}|${st.size}|${st.mtimeMs}|${st.ctimeMs}|${st.ino}`, run) : await run();
      return got === spec.sha256 ? 'ready' : 'mismatch';
    }
    if (!st.isDirectory()) return 'mismatch';
    if (!isPinnedSha(spec.treeSha256)) return 'unverified';
    const exe = spec.exe ? await stat(itemPath(dest, spec.exe)) : undefined;
    if (!exe?.isFile()) return 'mismatch';
    const run = () => treeDigest(dest);
    const got = cache ? await cache.hash(`${dest}|tree|${await treeFingerprint(dest)}`, run) : await run();
    return got === spec.treeSha256 ? 'ready' : 'mismatch';
  } catch {
    // unreadable, an odd entry, a name that cannot be hashed canonically: never "ready"
    return 'mismatch';
  }
}

export interface WhisperVariant {
  command: string;
  argsPrefix: string[];
  variant: 'cuda' | 'cpu';
  extraEnv: Record<string, string>;
}
export interface PiperCommand {
  command: string;
  argsPrefix: string[];
  extraEnv: Record<string, string>;
}
export interface EngineSet {
  /** In the order to try: CUDA first when present. */
  whisper: WhisperVariant[];
  models: Partial<Record<GgmlModel, string>>;
  piper?: PiperCommand;
  /** Kokoro: the worker run by this binary as Node, with the verified runtime and model directories (ready only when all three items are). */
  kokoro?: PiperCommand;
  voices: Partial<Record<PiperVoiceName, { model: string; sampleRate: number }>>;
  /** The fast recognition engine: only when every one of its files is verified. */
  tinyasr?: TinyAsrFiles;
}

/** Per engine, when any of its files on disk failed verification (mismatch): the engine is `error`, code `verify_failed`. */
export type EngineErrors = Partial<Record<'whisper' | 'piper' | 'kokoro' | 'tinyasr', 'verify_failed'>>;

/** The only entries the voice root may hold (directories), plus the status file written by the desktop. */
/** `wake`: Plan 3B.1, the user's wake model, its results, the training log and the trainer's --out folders. */
/** `cache`: fix voz-real, the CUDA driver's compiled-kernel cache (CUDA_CACHE_DIR). */
export const VOICE_ROOT_DIRS: readonly string[] = ['engines', 'models', 'voices', 'tmp', 'run', 'wake', 'cache'];

/**
 * Fix voz-real: where the CUDA build's driver keeps the kernels it JIT-compiles (`CUDA_CACHE_PATH`, under the voice
 * root). The child's sanitized environment has no APPDATA, so the driver's default cache (APPDATA/NVIDIA/ComputeCache)
 * was unreachable and EVERY whisper call recompiled the PTX: 15–25 s per transcription on a GTX 1080 (whichever the
 * model) instead of ~1.1 s (small) / ~2.5 s (medium). Not under run/ (wiped at every start).
 */
export const CUDA_CACHE_DIR: readonly string[] = ['cache', 'cuda'];
export const VOICE_ROOT_FILES: readonly string[] = ['status.json'];

/**
 * Whether the voice root holds only the known entries (real directories, not links; the status file as a regular
 * file). Anything else — e.g. a planted `nvcuda.dll` or `ggml-cuda.dll` — means someone wrote where the engines live:
 * both engines fail verification. A voice root that does not exist yet is clean.
 */
export async function voiceRootClean(voiceDir: string): Promise<boolean> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(voiceDir, { withFileTypes: true });
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT';
  }
  return entries.every((d) => (VOICE_ROOT_DIRS.includes(d.name) && d.isDirectory()) || (VOICE_ROOT_FILES.includes(d.name) && d.isFile()));
}

/**
 * Only items that are `ready` make it into the set: nothing unverified or tampered ever runs. A voice root with any
 * unknown entry fails every item (`mismatch`) and both engines (`verify_failed`): the set is empty.
 */
export async function resolveEngines(
  voiceDir: string,
  specs: readonly VoiceItemSpec[],
  cache?: VerifyCache,
  /** The Kokoro worker script shipped with the app (absent: Kokoro is never offered). */
  o: { kokoroWorker?: string } = {},
): Promise<{ set: EngineSet; checks: Record<string, ItemCheck>; errors: EngineErrors }> {
  const checks: Record<string, ItemCheck> = {};
  const errors: EngineErrors = {};
  if (!(await voiceRootClean(voiceDir))) {
    for (const s of specs) checks[s.id] = 'mismatch';
    return { set: { whisper: [], models: {}, voices: {} }, checks, errors: { whisper: 'verify_failed', piper: 'verify_failed', ...(specs.some((s) => s.engine === 'tinyasr') ? { tinyasr: 'verify_failed' as const } : {}), ...(specs.some((s) => s.engine === 'kokoro') ? { kokoro: 'verify_failed' as const } : {}) } };
  }
  for (const s of specs) {
    checks[s.id] = await checkItem(voiceDir, s, cache);
    if (checks[s.id] === 'mismatch') errors[s.engine] = 'verify_failed';
  }
  const ready = (s: VoiceItemSpec) => checks[s.id] === 'ready';
  const exeOf = (s: VoiceItemSpec) => itemPath(itemPath(voiceDir, s.dest), s.exe ?? '');
  const set: EngineSet = { whisper: [], models: {}, voices: {} };
  for (const role of ['whisper-cuda', 'whisper-cpu'] as const) {
    const s = specs.find((x) => x.role === role);
    if (!s?.exe || !ready(s)) continue;
    if (role === 'whisper-cpu') {
      set.whisper.push({ command: exeOf(s), argsPrefix: [], variant: 'cpu', extraEnv: {} });
      continue;
    }
    const cacheDir = path.join(voiceDir, ...CUDA_CACHE_DIR);
    // best effort: without it the build still runs (it only compiles again)
    await fs.promises.mkdir(cacheDir, { recursive: true }).catch(() => {});
    set.whisper.push({ command: exeOf(s), argsPrefix: [], variant: 'cuda', extraEnv: { CUDA_CACHE_PATH: cacheDir } });
  }
  for (const s of specs) if (s.role === 'model' && s.model && ready(s)) set.models[s.model] = itemPath(voiceDir, s.dest);
  const piper = specs.find((x) => x.role === 'piper');
  if (piper?.exe && ready(piper)) set.piper = { command: exeOf(piper), argsPrefix: [], extraEnv: {} };
  const k = (id: string) => specs.find((x) => x.id === id && x.role === 'kokoro');
  const [kNode, kAddon, kEspeak, kModel, kVoices, kTokens] = ['kokoro-node', 'kokoro-addon', 'kokoro-espeak', 'kokoro-model', 'kokoro-voices', 'kokoro-tokens'].map(k);
  if (o.kokoroWorker && kNode && kAddon && kEspeak && kModel && kVoices && kTokens && [kNode, kAddon, kEspeak, kModel, kVoices, kTokens].every(ready)) {
    // the two npm packages sit side by side under engines/kokoro-rt (the wrapper finds the .node as ../sherpa-onnx-win-x64)
    const dest = (s: VoiceItemSpec) => itemPath(voiceDir, s.dest);
    set.kokoro = {
      command: process.execPath,
      argsPrefix: [
        o.kokoroWorker,
        '--rt',
        path.dirname(dest(kNode)),
        '--addon',
        itemPath(dest(kAddon), 'sherpa-onnx.node'),
        '--model',
        dest(kModel),
        '--voices',
        dest(kVoices),
        '--tokens',
        dest(kTokens),
        '--espeak-data',
        itemPath(dest(kEspeak), 'espeakng_loader/espeak-ng-data'),
      ],
      extraEnv: { ELECTRON_RUN_AS_NODE: '1' },
    };
  }
  const tiny = tinyAsrFiles(voiceDir, specs, checks);
  if (tiny) set.tinyasr = tiny;
  for (const v of specs) {
    if (v.role !== 'voice' || !v.voice || !ready(v)) continue;
    const cfg = specs.find((x) => x.role === 'voice-config' && x.voice === v.voice);
    if (cfg && ready(cfg)) set.voices[v.voice] = { model: itemPath(voiceDir, v.dest), sampleRate: v.sampleRate ?? 22_050 };
  }
  return { set, checks, errors };
}

/** The fast engine's verified files, or undefined while any is missing or wrong. */
export function tinyAsrFiles(voiceDir: string, specs: readonly VoiceItemSpec[], checks: Readonly<Record<string, ItemCheck>>): TinyAsrFiles | undefined {
  const path_ = (id: string): string | undefined => {
    const s = specs.find((x) => x.id === id && x.role === 'tinyasr');
    return s && checks[id] === 'ready' ? itemPath(voiceDir, s.dest) : undefined;
  };
  const [model, vad, mtRelaxed, mt, stRelaxed, st] = ['tinyasr-model', 'tinyasr-vad', 'tinyasr-mt-relaxed', 'tinyasr-mt', 'tinyasr-st-relaxed', 'tinyasr-st'].map(path_);
  return model && vad && mtRelaxed && mt && stRelaxed && st ? { model, vad, wasm: { 'mt-relaxed': mtRelaxed, mt, 'st-relaxed': stRelaxed, st } } : undefined;
}

/** Needed for the voice with these settings: one whisper build (CPU; CUDA is optional), tiny, the model, Piper, the voice. */
export function isRequired(spec: VoiceItemSpec, settings: VoiceSettings): boolean {
  const fast = settings.sttEngine === 'tinyasr';
  // with the fast engine selected whisper is only its fallback
  if (fast && spec.engine === 'whisper') return false;
  switch (spec.role) {
    case 'tinyasr':
      return fast;
    case 'whisper-cpu':
    case 'piper':
      return true;
    case 'kokoro':
      return settings.speech === 'kokoro';
    case 'whisper-cuda':
      return false;
    case 'model':
      return spec.model === 'tiny' || spec.model === settings.whisperModel;
    case 'voice':
    case 'voice-config':
      return spec.voice === settings.voice;
  }
}

/** Per engine: error (a needed file or any present build is tampered/unverified) > downloading > missing > ready. */
export function engineStates(o: {
  checks: Record<string, ItemCheck>;
  settings: VoiceSettings;
  downloading: ReadonlySet<string>;
  specs: readonly VoiceItemSpec[];
}): { whisper: EngineState; piper: EngineState; kokoro: EngineState } {
  const bad = (c: ItemCheck | undefined) => c === 'mismatch' || c === 'unverified';
  const state = (engine: 'whisper' | 'piper' | 'kokoro' | 'tinyasr'): EngineState => {
    const mine = o.specs.filter((s) => s.engine === engine);
    const binaries = mine.filter((s) => s.role === 'whisper-cpu' || s.role === 'whisper-cuda');
    // Kokoro is optional as a whole: its three items count together, selected or not (never "ready" on an empty set)
    const needed = engine === 'kokoro' ? mine : mine.filter((s) => !binaries.includes(s) && isRequired(s, o.settings));
    const relevant = [...needed, ...binaries];
    if (relevant.some((s) => bad(o.checks[s.id]))) return 'error';
    if (relevant.some((s) => o.downloading.has(s.id))) return 'downloading';
    // whisper needs one build (CPU or CUDA); a platform without any (macOS) stays missing
    const binaryOk = engine !== 'whisper' || binaries.some((s) => o.checks[s.id] === 'ready');
    return binaryOk && needed.length > 0 && needed.every((s) => o.checks[s.id] === 'ready') ? 'ready' : 'missing';
  };
  // `whisper` is the recognizer the user selected
  return { whisper: state(o.settings.sttEngine === 'tinyasr' ? 'tinyasr' : 'whisper'), piper: state('piper'), kokoro: state('kokoro') };
}
