import fs from 'node:fs';
import path from 'node:path';
import type { DownloadSpec } from '../voice/downloader';
import { LLAMA_RUNTIME, LOCAL_MODELS, type LocalModel, type RuntimeKey, modelUrl } from './catalog';
import type { Hardware } from './hardware';
import { type Recommendation, type Runtime, recommend } from './recommend';

/**
 * The managed local model (spec 2026-12-10): which models fit this machine, download one (llama.cpp runtime + a GGUF, SHA-256 checked),
 * and run ONE llama-server on 127.0.0.1. Everything outside (network, disk space, processes, clock) is injected, so the whole
 * state machine is tested with fakes. Nothing here starts by itself: `download` and `start` are called from a click (or, for `start`,
 * at app start when the local model is already the active brain).
 */
export const LOCAL_CTX = 16384;
/** The model name the Jarbas brain uses against the managed server (llama-server `-a`). */
export const LOCAL_MODEL_ALIAS = 'jarbas-local';
export const HEALTH_TIMEOUT_MS = 180_000;
const HEALTH_POLL_MS = 500;
const START_TRIES = 3;
const GIB = 1024 ** 3;
const LINES_KEPT = 6;
const LINE_MAX = 200;
const CANCELLED = 'Início do modelo cancelado.';
const BIND_FAILED = /couldn't bind|address already in use|only one usage|port.{0,20}in use|bind.{0,20}fail/i;

export type ServerStatus = 'stopped' | 'starting' | 'ready' | 'failed';

export interface LocalModelState {
  hardware?: Hardware;
  recommendations: Recommendation[];
  installed: { runtime: Runtime[]; models: string[] };
  download?: { id: string; receivedBytes: number; totalBytes: number };
  server: ServerStatus;
  serverDetail?: string;
  port?: number;
  modelId?: string;
  includeUnfiltered: boolean;
  refreshing: boolean;
  /** The last download/remove/refresh failure, PT-BR, cleared by the next action. */
  error?: string;
}

/** The running llama-server as the service sees it. */
export interface ServerProc {
  onExit(cb: (code: number | null) => void): void;
  /** One stdout/stderr line at a time. */
  onLine(cb: (line: string) => void): void;
  kill(): void;
}

export interface LocalModelDeps {
  /** `<dataDir>/local-model`: runtime/, models/, downloads/, prefs.json. */
  dir: string;
  models?: readonly LocalModel[];
  runtime?: typeof LLAMA_RUNTIME;
  /** The download URL of a model (default: the pinned Hugging Face revision; the e2e fixture serves its own). */
  urlOf?(m: LocalModel): string;
  detect(): Promise<Hardware>;
  /** MiB the voice engine keeps on the GPU right now (0 when it is on the CPU or unknown). */
  voiceOnGpuMb(): number;
  /** Downloads one pinned file under `dir` (`spec.dest` is relative to it), SHA-256 and size checked; rejects with `{code}`. */
  download(spec: DownloadSpec, o: { signal: AbortSignal; onProgress(received: number, total: number): void }): Promise<void>;
  extract(archive: string, into: string, signal: AbortSignal): Promise<void>;
  freeBytes(dir: string): Promise<number>;
  /** The runtime folder holds a launchable server. */
  serverExists(runtimeDir: string): boolean;
  /** Starts the server process; `args` are llama-server's. */
  launch(runtimeDir: string, args: string[]): ServerProc;
  /** GET /health on 127.0.0.1:<port>: the HTTP status, or a rejection while nothing listens. */
  health(port: number, signal?: AbortSignal): Promise<number>;
  freePort(): Promise<number>;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  now(): number;
  audit?(detail: { includeUnfiltered: boolean }): void;
}

const MESSAGES: Record<string, string> = {
  hash: 'O arquivo baixado não confere com o SHA-256 esperado; nada foi instalado.',
  size: 'O arquivo baixado tem tamanho diferente do esperado; nada foi instalado.',
  status: 'O servidor de download não respondeu como esperado; nada foi instalado.',
  host: 'O endereço do download não é um dos permitidos; nada foi instalado.',
  scheme: 'O endereço do download não é seguro; nada foi instalado.',
  redirects: 'O download foi redirecionado para um lugar não permitido; nada foi instalado.',
  io: 'Não foi possível gravar o arquivo no disco; nada foi instalado.',
};
const downloadMessage = (e: unknown): string => {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && MESSAGES[code] !== undefined) return MESSAGES[code]!;
  return `Falha no download: ${e instanceof Error ? e.message.slice(0, 160) : 'erro desconhecido'}.`;
};
const gb = (bytes: number): string => (bytes / GIB).toFixed(1).replace('.', ',');
const isAbort = (e: unknown): boolean => (e as { code?: unknown } | null)?.code === 'aborted';

const assetsFor = (flavor: Runtime): RuntimeKey[] => (flavor === 'cuda-12.4' ? ['cuda-12.4', 'cudart-12.4'] : [flavor]);

type Run = { modelId: string; ctl: AbortController; promise: Promise<{ port: number }>; child?: ServerProc };
type Prefs = { includeUnfiltered?: boolean; lastModelId?: string };

export class LocalModelService {
  readonly #d: LocalModelDeps;
  readonly #models: readonly LocalModel[];
  readonly #runtime: typeof LLAMA_RUNTIME;
  readonly #subs = new Set<(s: LocalModelState) => void>();
  #hw: Hardware | undefined;
  #recs: Recommendation[] = [];
  #installed: LocalModelState['installed'] = { runtime: [], models: [] };
  #prefs: Prefs = {};
  #prefsLoaded = false;
  #refreshing: Promise<void> | undefined;
  #error: string | undefined;
  #dl: { id: string; ctl: AbortController; received: number; total: number } | undefined;
  #server: { status: ServerStatus; detail?: string; port?: number; modelId?: string } = { status: 'stopped' };
  #run: Run | undefined;
  #child: { proc: ServerProc; lines: string[] } | undefined;

  constructor(deps: LocalModelDeps) {
    this.#d = deps;
    this.#models = deps.models ?? LOCAL_MODELS;
    this.#runtime = deps.runtime ?? LLAMA_RUNTIME;
  }

  state(): LocalModelState {
    const s: LocalModelState = {
      recommendations: [...this.#recs],
      installed: { runtime: [...this.#installed.runtime], models: [...this.#installed.models] },
      server: this.#server.status,
      includeUnfiltered: this.#prefs.includeUnfiltered === true,
      refreshing: this.#refreshing !== undefined,
    };
    if (this.#hw) s.hardware = this.#hw;
    if (this.#dl) s.download = { id: this.#dl.id, receivedBytes: this.#dl.received, totalBytes: this.#dl.total };
    if (this.#server.detail !== undefined) s.serverDetail = this.#server.detail;
    if (this.#server.port !== undefined) s.port = this.#server.port;
    if (this.#server.modelId !== undefined) s.modelId = this.#server.modelId;
    if (this.#error !== undefined) s.error = this.#error;
    return s;
  }

  onChange(cb: (s: LocalModelState) => void): () => void {
    this.#subs.add(cb);
    return () => this.#subs.delete(cb);
  }

  #emit(): void {
    const s = this.state();
    for (const cb of [...this.#subs]) {
      try {
        cb(s);
      } catch {
        // a subscriber's failure never breaks the service
      }
    }
  }

  /** The model last started successfully (kept across runs, for the start at app launch). */
  lastUsed(): string | undefined {
    return this.#prefs.lastModelId;
  }

  // ---- hardware, recommendations, what is installed ----

  refresh(): Promise<void> {
    if (this.#refreshing) return this.#refreshing;
    const run = (async () => {
      this.#error = undefined;
      await this.#loadPrefs();
      // while our own server holds the model the free VRAM reads as almost none: keep what was read before it started
      const ours = this.#server.status === 'starting' || this.#server.status === 'ready';
      if (!(ours && this.#hw)) {
        try {
          this.#hw = await this.#d.detect();
        } catch {
          this.#error = 'Não foi possível ler o hardware desta máquina.';
        }
      }
      this.#recompute();
      await this.#scanInstalled();
    })().finally(() => {
      this.#refreshing = undefined;
      this.#emit();
    });
    this.#refreshing = run;
    this.#emit();
    return run;
  }

  #recompute(): void {
    this.#recs = this.#hw ? recommend(this.#hw, this.#models, { ctx: LOCAL_CTX, voiceOnGpuMb: this.#d.voiceOnGpuMb(), includeUnfiltered: this.#prefs.includeUnfiltered === true, installed: this.#installed.models }) : [];
  }

  async setIncludeUnfiltered(on: boolean): Promise<void> {
    await this.#loadPrefs();
    this.#prefs = { ...this.#prefs, includeUnfiltered: on };
    await this.#savePrefs();
    this.#d.audit?.({ includeUnfiltered: on });
    this.#recompute();
    this.#emit();
  }

  async #loadPrefs(): Promise<void> {
    if (this.#prefsLoaded) return;
    this.#prefsLoaded = true;
    try {
      const raw = JSON.parse(await fs.promises.readFile(path.join(this.#d.dir, 'prefs.json'), 'utf8')) as Record<string, unknown>;
      this.#prefs = { ...(typeof raw.includeUnfiltered === 'boolean' ? { includeUnfiltered: raw.includeUnfiltered } : {}), ...(typeof raw.lastModelId === 'string' ? { lastModelId: raw.lastModelId } : {}) };
    } catch {
      this.#prefs = {};
    }
  }

  async #savePrefs(): Promise<void> {
    try {
      await fs.promises.mkdir(this.#d.dir, { recursive: true });
      await fs.promises.writeFile(path.join(this.#d.dir, 'prefs.json'), JSON.stringify(this.#prefs));
    } catch {
      // a preference that cannot be saved is lost at the next run; nothing else depends on it
    }
  }

  #runtimeDir(flavor: Runtime): string {
    return path.join(this.#d.dir, 'runtime', `${this.#runtime.tag}-${flavor}`);
  }
  #modelPath(m: LocalModel): string {
    return path.join(this.#d.dir, 'models', m.file);
  }

  /** A model counts only as a whole file of the catalog's size (the downloader moves it into place after the hash check; a partial copy lives in tmp/). */
  async #scanInstalled(): Promise<void> {
    const models: string[] = [];
    for (const m of this.#models) {
      const st = await fs.promises.stat(this.#modelPath(m)).catch(() => undefined);
      if (st?.isFile() && st.size === m.bytes) models.push(m.id);
    }
    const runtime = (['cuda-12.4', 'vulkan', 'cpu'] as const).filter((f) => this.#d.serverExists(this.#runtimeDir(f)));
    this.#installed = { runtime, models };
    this.#recompute(); // an installed model is always listed
  }

  #modelOf(id: string): LocalModel {
    const m = this.#models.find((x) => x.id === id);
    if (!m) throw new Error('Modelo desconhecido.');
    return m;
  }

  // ---- download ----

  cancelDownload(): void {
    this.#dl?.ctl.abort();
  }

  async download(modelId: string): Promise<void> {
    if (this.#dl) throw new Error('Já há um download em andamento.');
    if (!this.#hw) await this.refresh();
    const model = this.#modelOf(modelId);
    const rec = this.#recs.find((r) => r.model.id === model.id);
    if (!rec) throw new Error('Este modelo não está entre os recomendados para esta máquina.');
    if (this.#dl) throw new Error('Já há um download em andamento.');
    const needRuntime = !this.#installed.runtime.includes(rec.runtime);
    const needModel = !this.#installed.models.includes(model.id);
    if (!needRuntime && !needModel) return;
    const assets = needRuntime ? assetsFor(rec.runtime).map((k) => this.#runtime.assets[k]) : [];
    const runtimeBytes = assets.reduce((n, a) => n + a.bytes, 0);
    const modelBytes = needModel ? model.bytes : 0;
    const ctl = new AbortController();
    this.#dl = { id: model.id, ctl, received: 0, total: runtimeBytes + modelBytes };
    this.#error = undefined;
    this.#emit();
    const dl = this.#dl;
    try {
      await fs.promises.mkdir(this.#d.dir, { recursive: true });
      // the runtime zips are unpacked next to themselves, so they count twice
      const required = modelBytes + 2 * runtimeBytes + GIB;
      const free = await this.#d.freeBytes(this.#d.dir);
      if (free < required) throw new Error(`Espaço insuficiente em disco: o download precisa de ${gb(required)} GB livres e há ${gb(free)} GB.`);
      let done = 0;
      const fetchFile = async (spec: DownloadSpec) => {
        await this.#d.download(spec, {
          signal: ctl.signal,
          onProgress: (received) => {
            dl.received = done + received;
            this.#emit();
          },
        });
        done += spec.bytes;
        dl.received = done;
        this.#emit();
      };
      if (needRuntime) await this.#installRuntime(rec.runtime, assets, fetchFile, ctl.signal);
      if (needModel) await fetchFile({ id: model.id, url: (this.#d.urlOf ?? modelUrl)(model), bytes: model.bytes, sha256: model.sha256, kind: 'file', dest: `models/${model.file}` });
    } catch (e) {
      await this.#scanInstalled();
      if (isAbort(e) || ctl.signal.aborted) return;
      this.#error = e instanceof Error && /^(Espaço|O pacote)/.test(e.message) ? e.message : downloadMessage(e);
      throw new Error(this.#error);
    } finally {
      this.#dl = undefined;
      await fs.promises.rm(path.join(this.#d.dir, 'downloads'), { recursive: true, force: true }).catch(() => undefined);
      await this.#scanInstalled();
      this.#emit();
    }
  }

  async #installRuntime(flavor: Runtime, assets: { name: string; bytes: number; sha256: string; url: string }[], fetchFile: (s: DownloadSpec) => Promise<void>, signal: AbortSignal): Promise<void> {
    for (const a of assets) await fetchFile({ id: a.name, url: a.url, bytes: a.bytes, sha256: a.sha256, kind: 'file', dest: `downloads/${a.name}` });
    const final = this.#runtimeDir(flavor);
    const stage = `${final}.x`;
    await fs.promises.rm(stage, { recursive: true, force: true });
    try {
      await fs.promises.mkdir(stage, { recursive: true });
      for (const a of assets) {
        if (signal.aborted) throw Object.assign(new Error('cancelado'), { code: 'aborted' });
        await this.#d.extract(path.join(this.#d.dir, 'downloads', a.name), stage, signal);
      }
      if (!this.#d.serverExists(stage)) throw new Error('O pacote do motor não trouxe o llama-server; nada foi instalado.');
      await fs.promises.rm(final, { recursive: true, force: true });
      await fs.promises.rename(stage, final);
    } catch (e) {
      await fs.promises.rm(stage, { recursive: true, force: true }).catch(() => undefined);
      throw e;
    }
  }

  async remove(modelId: string): Promise<void> {
    const model = this.#modelOf(modelId);
    if (this.#server.modelId === model.id && (this.#server.status === 'starting' || this.#server.status === 'ready')) throw new Error('Este modelo está em uso: pare-o antes de remover.');
    if (this.#dl?.id === model.id) throw new Error('Este modelo está sendo baixado: cancele antes de remover.');
    await fs.promises.rm(this.#modelPath(model), { force: true });
    if (this.#prefs.lastModelId === model.id) {
      const { lastModelId: _gone, ...rest } = this.#prefs;
      this.#prefs = rest;
      await this.#savePrefs();
    }
    this.#error = undefined;
    await this.#scanInstalled();
    this.#emit();
  }

  // ---- server ----

  start(modelId: string): Promise<{ port: number }> {
    const cur = this.#run;
    if (cur && cur.modelId === modelId) return cur.promise;
    if (!cur && this.#child && this.#server.status === 'ready' && this.#server.modelId === modelId && this.#server.port !== undefined) return Promise.resolve({ port: this.#server.port });
    const run: Run = { modelId, ctl: new AbortController(), promise: undefined as unknown as Run['promise'] };
    run.promise = (async () => {
      if (cur) await this.#halt(cur);
      else if (this.#child) await this.stop();
      return this.#startNow(run);
    })().finally(() => {
      if (this.#run === run) this.#run = undefined;
    });
    this.#run = run;
    // a caller that never awaits (the app-start restore) must not leave an unhandled rejection
    run.promise.catch(() => undefined);
    return run.promise;
  }

  async #halt(run: Run): Promise<void> {
    run.ctl.abort();
    try {
      run.child?.kill();
    } catch {
      // already gone
    }
    await run.promise.catch(() => undefined);
  }

  async stop(): Promise<void> {
    const cur = this.#run;
    if (cur) await this.#halt(cur);
    this.#killChild();
    this.#server = { status: 'stopped' };
    this.#emit();
  }

  /** Synchronous kill for the app quit (no await possible). */
  stopNow(): void {
    this.#run?.ctl.abort();
    try {
      this.#run?.child?.kill();
    } catch {
      // gone
    }
    this.#killChild();
    this.#server = { status: 'stopped' };
  }

  #killChild(): void {
    const c = this.#child;
    this.#child = undefined;
    try {
      c?.proc.kill();
    } catch {
      // already gone
    }
  }

  #fail(detail: string): void {
    this.#server = { status: 'failed', detail, ...(this.#server.modelId !== undefined ? { modelId: this.#server.modelId } : {}) };
    this.#emit();
  }

  async #startNow(run: Run): Promise<{ port: number }> {
    const model = this.#modelOf(run.modelId);
    if (!this.#installed.models.includes(model.id)) await this.#scanInstalled();
    if (!this.#installed.models.includes(model.id)) throw new Error('Este modelo não está baixado.');
    if (!this.#hw) await this.refresh();
    const rec = this.#recs.find((r) => r.model.id === model.id);
    if (!rec) throw new Error('Este modelo não está entre os recomendados para esta máquina.');
    if (!this.#installed.runtime.includes(rec.runtime)) throw new Error('Falta o motor (llama.cpp) deste modelo: baixe o modelo de novo.');
    const runtimeDir = this.#runtimeDir(rec.runtime);
    this.#error = undefined;
    this.#server = { status: 'starting', modelId: model.id };
    this.#emit();
    let detail = '';
    for (let attempt = 1; attempt <= START_TRIES; attempt++) {
      const port = await this.#d.freePort();
      if (run.ctl.signal.aborted) throw new Error(CANCELLED);
      const args = ['-m', this.#modelPath(model), '-a', LOCAL_MODEL_ALIAS, '-c', String(LOCAL_CTX), '-np', '1', '-ngl', rec.fit === 'cpu' ? '0' : 'all', '--jinja', '--reasoning', 'off', '--temp', '0.3', '--host', '127.0.0.1', '--port', String(port)];
      const lines: string[] = [];
      const att: { exited?: { code: number | null } } = {};
      const proc = this.#d.launch(runtimeDir, args);
      run.child = proc;
      proc.onLine((l) => {
        lines.push(l.slice(0, LINE_MAX));
        if (lines.length > LINES_KEPT) lines.shift();
      });
      proc.onExit((code) => {
        att.exited = { code };
        // after the server was ready: it died by itself (a stop or a replacement clears #child first)
        if (this.#child?.proc === proc) {
          this.#child = undefined;
          this.#fail(`O servidor local parou (${code === null ? 'encerrado' : `código ${code}`}).${lines.length ? `\n${lines.join('\n')}` : ''}`);
        }
      });
      const abortIfAsked = () => {
        if (!run.ctl.signal.aborted) return;
        try {
          proc.kill();
        } catch {
          // gone
        }
        throw new Error(CANCELLED);
      };
      const deadline = this.#d.now() + HEALTH_TIMEOUT_MS;
      let ready = false;
      for (;;) {
        abortIfAsked();
        if (att.exited) break;
        let status = 0;
        try {
          status = await this.#d.health(port, run.ctl.signal);
        } catch {
          status = 0;
        }
        abortIfAsked();
        if (att.exited) break;
        if (status === 200) {
          ready = true;
          break;
        }
        if (this.#d.now() >= deadline) break;
        await this.#d.sleep(HEALTH_POLL_MS, run.ctl.signal);
      }
      if (ready) {
        this.#child = { proc, lines };
        run.child = undefined;
        this.#server = { status: 'ready', port, modelId: model.id };
        this.#prefs = { ...this.#prefs, lastModelId: model.id };
        await this.#savePrefs();
        this.#emit();
        return { port };
      }
      const tail = lines.length ? `\n${lines.join('\n')}` : '';
      if (att.exited) {
        const code = att.exited.code;
        detail = `O servidor local saiu antes de ficar pronto (${code === null ? 'encerrado' : `código ${code}`}).${tail}`;
        if (BIND_FAILED.test(lines.join('\n')) && attempt < START_TRIES) continue;
      } else {
        try {
          proc.kill();
        } catch {
          // gone
        }
        detail = `O modelo não carregou em ${HEALTH_TIMEOUT_MS / 1000} s.${tail}`;
      }
      break;
    }
    run.child = undefined;
    this.#fail(detail);
    throw new Error(detail);
  }
}
