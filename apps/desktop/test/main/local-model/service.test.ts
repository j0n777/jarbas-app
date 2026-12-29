import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalModel, RuntimeAsset } from '../../../src/main/local-model/catalog';
import type { Hardware } from '../../../src/main/local-model/hardware';
import { LocalModelService, type LocalModelDeps, type ServerProc } from '../../../src/main/local-model/service';
import type { DownloadSpec } from '../../../src/main/voice/downloader';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-lm-svc-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const GIB = 1024 ** 3;
const model = (id: string, bytes: number, over: Partial<LocalModel> = {}): LocalModel => ({
  id, label: id.toUpperCase(), repo: `org/${id}`, file: `${id}.gguf`, revision: 'rev', sha256: 'a'.repeat(64), bytes, contextTrain: 32768, kvMbPerToken: 0.03125, params: '4B', license: 'mit', publisher: 'community', unfiltered: false, ...over,
});
const MODELS = [model('m-small', 1000), model('m-big', 3000), model('m-free', 2000, { unfiltered: true })];
const asset = (name: string, bytes: number): RuntimeAsset => ({ name, bytes, sha256: 'b'.repeat(64), url: `https://github.com/x/${name}` });
const RUNTIME = { tag: 'bT', assets: { cpu: asset('cpu.zip', 100), vulkan: asset('vulkan.zip', 110), 'cuda-12.4': asset('cuda.zip', 200), 'cudart-12.4': asset('cudart.zip', 300) } };
const NVIDIA: Hardware = { gpus: [{ name: 'Test GPU', vendor: 'nvidia', vramTotalMb: 8192, vramFreeMb: 7000 }], ramTotalMb: 16384, ramFreeMb: 8000, cpuCores: 8, disks: [] };
const NO_GPU: Hardware = { gpus: [], ramTotalMb: 16384, ramFreeMb: 8000, cpuCores: 8, disks: [] };

class FakeProc implements ServerProc {
  killed = false;
  #exit: ((code: number | null) => void)[] = [];
  #line: ((l: string) => void)[] = [];
  constructor(readonly args: string[]) {}
  onExit(cb: (code: number | null) => void) {
    this.#exit.push(cb);
  }
  onLine(cb: (l: string) => void) {
    this.#line.push(cb);
  }
  kill() {
    if (this.killed) return;
    this.killed = true;
    this.exit(null);
  }
  line(l: string) {
    for (const cb of this.#line) cb(l);
  }
  exit(code: number | null) {
    const cbs = this.#exit;
    this.#exit = [];
    for (const cb of cbs) cb(code);
  }
}

type Over = Partial<Omit<LocalModelDeps, 'health'>> & { hardware?: Hardware; health?: (port: number, n: number) => number | Promise<number>; onSpawn?: (p: FakeProc, n: number) => void };
function setup(over: Over = {}) {
  const dir = fs.mkdtempSync(path.join(root, 'lm-'));
  const t = { now: 1_000_000 };
  const procs: FakeProc[] = [];
  const downloads: DownloadSpec[] = [];
  const extracts: { archive: string; into: string }[] = [];
  let healthCalls = 0;
  let nextPort = 40000;
  const { hardware: _hw, health: overHealth, onSpawn: _on, ...overDeps } = over;
  const deps: LocalModelDeps = {
    dir,
    models: MODELS,
    runtime: RUNTIME,
    detect: async () => over.hardware ?? NVIDIA,
    voiceOnGpuMb: () => 0,
    download: async (spec, o) => {
      downloads.push(spec);
      o.onProgress(spec.bytes / 2, spec.bytes);
      o.onProgress(spec.bytes, spec.bytes);
      const dest = path.join(dir, spec.dest);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, Buffer.alloc(spec.bytes, 1));
    },
    extract: async (archive, into) => {
      extracts.push({ archive, into });
      fs.mkdirSync(into, { recursive: true });
      fs.writeFileSync(path.join(into, path.basename(archive) === 'cudart.zip' ? 'cudart64_12.dll' : 'llama-server.exe'), 'x');
    },
    freeBytes: async () => 100 * GIB,
    serverExists: (runtimeDir) => fs.existsSync(path.join(runtimeDir, 'llama-server.exe')),
    launch: (_runtimeDir, args) => {
      const p = new FakeProc(args);
      procs.push(p);
      over.onSpawn?.(p, procs.length);
      return p;
    },
    health: async (port) => (overHealth ? overHealth(port, healthCalls++) : 200),
    freePort: async () => nextPort++,
    sleep: async (ms) => {
      t.now += ms;
      await new Promise((r) => setImmediate(r));
    },
    now: () => t.now,
    audit: vi.fn(),
    ...overDeps,
  };
  const svc = new LocalModelService(deps);
  return { svc, deps, dir, t, procs, downloads, extracts };
}
const ids = (svc: LocalModelService) => svc.state().recommendations.map((r) => r.model.id);
const modelFile = (dir: string, id: string) => path.join(dir, 'models', `${id}.gguf`);

describe('LocalModelService: refresh and recommendations', () => {
  it('detects the hardware, recommends (ctx 16384) and lists what is installed', async () => {
    const { svc } = setup();
    expect(svc.state()).toMatchObject({ server: 'stopped', recommendations: [], installed: { runtime: [], models: [] }, includeUnfiltered: false });
    await svc.refresh();
    const s = svc.state();
    expect(s.hardware?.gpus[0]?.name).toBe('Test GPU');
    expect(ids(svc)).toEqual(['m-small', 'm-big']);
    expect(s.recommendations[0]).toMatchObject({ tag: 'rapido', fit: 'gpu', runtime: 'cuda-12.4' });
  });

  it('passes the voice GPU use to the recommendation', async () => {
    const { svc } = setup({ voiceOnGpuMb: () => 6800 });
    await svc.refresh();
    expect(svc.state().recommendations.every((r) => r.fit === 'gpu_sem_voz')).toBe(true);
  });

  it('a file with the wrong size (a partial copy) never counts as installed; the right size does', async () => {
    const { svc, dir } = setup();
    fs.mkdirSync(path.join(dir, 'models'), { recursive: true });
    fs.writeFileSync(modelFile(dir, 'm-small'), Buffer.alloc(999));
    fs.writeFileSync(modelFile(dir, 'm-big'), Buffer.alloc(3000));
    await svc.refresh();
    expect(svc.state().installed.models).toEqual(['m-big']);
  });

  it('unfiltered models stay hidden until the checkbox; the choice is audited and kept across instances', async () => {
    const a = setup();
    await a.svc.refresh();
    expect(ids(a.svc)).not.toContain('m-free');
    await a.svc.setIncludeUnfiltered(true);
    expect(a.svc.state().includeUnfiltered).toBe(true);
    expect(ids(a.svc)).toContain('m-free');
    expect(a.deps.audit).toHaveBeenCalledWith({ includeUnfiltered: true });
    const again = new LocalModelService(a.deps);
    await again.refresh();
    expect(again.state().includeUnfiltered).toBe(true);
    await a.svc.setIncludeUnfiltered(false);
    expect(ids(a.svc)).not.toContain('m-free');
    expect(a.deps.audit).toHaveBeenLastCalledWith({ includeUnfiltered: false });
  });

  it('notifies subscribers on every change and stops after unsubscribe', async () => {
    const { svc } = setup();
    const cb = vi.fn();
    const off = svc.onChange(cb);
    await svc.refresh();
    expect(cb).toHaveBeenCalled();
    cb.mockClear();
    off();
    await svc.refresh();
    expect(cb).not.toHaveBeenCalled();
  });
});

describe('LocalModelService: download', () => {
  it('downloads the runtime (cuda + cudart) and then the model, extracts into one folder, reports progress', async () => {
    const { svc, dir, downloads, extracts } = setup();
    await svc.refresh();
    const seen: number[] = [];
    svc.onChange((s) => s.download && seen.push(s.download.receivedBytes));
    await svc.download('m-small');
    expect(downloads.map((d) => d.id)).toEqual(['cuda.zip', 'cudart.zip', 'm-small']);
    expect(downloads.map((d) => d.dest)).toEqual(['downloads/cuda.zip', 'downloads/cudart.zip', 'models/m-small.gguf']);
    expect(downloads.every((d) => d.kind === 'file')).toBe(true);
    expect(extracts.map((e) => path.basename(e.archive))).toEqual(['cuda.zip', 'cudart.zip']);
    expect(new Set(extracts.map((e) => e.into)).size).toBe(1);
    const s = svc.state();
    expect(s.download).toBeUndefined();
    expect(s.error).toBeUndefined();
    expect(s.installed).toEqual({ runtime: ['cuda-12.4'], models: ['m-small'] });
    expect(fs.existsSync(path.join(dir, 'runtime', 'bT-cuda-12.4', 'llama-server.exe'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'runtime', 'bT-cuda-12.4', 'cudart64_12.dll'))).toBe(true);
    expect(fs.readdirSync(path.join(dir, 'runtime'))).toEqual(['bT-cuda-12.4']);
    expect(fs.existsSync(path.join(dir, 'downloads', 'cuda.zip'))).toBe(false);
    // total = runtime zips + model; progress only grows
    expect(seen.length).toBeGreaterThan(0);
    for (let i = 1; i < seen.length; i++) expect(seen[i]!).toBeGreaterThanOrEqual(seen[i - 1]!);
    expect(seen.at(-1)).toBe(200 + 300 + 1000);
  });

  it('a runtime already installed is not downloaded again', async () => {
    const { svc, downloads } = setup();
    await svc.refresh();
    await svc.download('m-small');
    downloads.length = 0;
    await svc.download('m-big');
    expect(downloads.map((d) => d.id)).toEqual(['m-big']);
  });

  it('CPU-only machine: the cpu runtime only', async () => {
    const { svc, downloads } = setup({ hardware: NO_GPU });
    await svc.refresh();
    await svc.download('m-small');
    expect(downloads.map((d) => d.id)).toEqual(['cpu.zip', 'm-small']);
    expect(svc.state().installed.runtime).toEqual(['cpu']);
  });

  it('refuses a model that is not among the recommendations, or unknown, or while another download runs', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { svc } = setup({
      download: async (spec, o) => {
        if (spec.id === 'cuda.zip') await gate;
        o.onProgress(spec.bytes, spec.bytes);
      },
    });
    await svc.refresh();
    await expect(svc.download('nope')).rejects.toThrow(/modelo/i);
    await expect(svc.download('m-free')).rejects.toThrow(/modelo/i);
    const first = svc.download('m-small').catch(() => undefined);
    await expect(svc.download('m-big')).rejects.toThrow(/download em andamento/);
    release();
    await first;
  });

  it('a SHA-256 mismatch is refused: a clear message, nothing installed, no half file', async () => {
    const { svc, dir } = setup({
      download: async (spec) => {
        if (spec.id === 'm-small') throw Object.assign(new Error('x'), { code: 'hash' });
      },
    });
    await svc.refresh();
    await expect(svc.download('m-small')).rejects.toThrow(/SHA-256/);
    const s = svc.state();
    expect(s.error).toMatch(/SHA-256/);
    expect(s.installed.models).toEqual([]);
    expect(s.download).toBeUndefined();
    expect(fs.existsSync(modelFile(dir, 'm-small'))).toBe(false);
  });

  it('not enough disk (needs size + 1 GiB; the runtime counts twice for the unpacked copy): a PT-BR error and nothing is downloaded', async () => {
    const need = 1000 + 2 * (200 + 300) + GIB;
    const a = setup({ freeBytes: async () => need - 1 });
    await a.svc.refresh();
    await expect(a.svc.download('m-small')).rejects.toThrow(/Espaço insuficiente em disco/);
    expect(a.downloads).toEqual([]);
    expect(a.svc.state().error).toMatch(/Espaço insuficiente em disco/);
    const b = setup({ freeBytes: async () => need });
    await b.svc.refresh();
    await b.svc.download('m-small');
    expect(b.svc.state().installed.models).toEqual(['m-small']);
  });

  it('measures free space on the volume of the local-model folder', async () => {
    const asked: string[] = [];
    const { svc, dir } = setup({ freeBytes: async (d) => (asked.push(d), 100 * GIB) });
    await svc.refresh();
    await svc.download('m-small');
    expect(asked[0]).toBe(dir);
  });

  it('cancelling stops the download: no error, nothing registered', async () => {
    const { svc, dir } = setup({
      download: async (spec, o) => {
        if (spec.id !== 'm-small') return;
        o.onProgress(10, spec.bytes);
        await new Promise((_, rej) => o.signal.addEventListener('abort', () => rej(Object.assign(new Error('a'), { code: 'aborted' }))));
      },
    });
    await svc.refresh();
    const p = svc.download('m-small');
    await vi.waitFor(() => expect(svc.state().download?.receivedBytes).toBeGreaterThan(0));
    svc.cancelDownload();
    await p;
    const s = svc.state();
    expect(s.download).toBeUndefined();
    expect(s.error).toBeUndefined();
    expect(s.installed.models).toEqual([]);
    expect(fs.existsSync(modelFile(dir, 'm-small'))).toBe(false);
  });

  it('cancelDownload with nothing running is harmless', () => {
    const { svc } = setup();
    expect(() => svc.cancelDownload()).not.toThrow();
  });

  it('an extraction without llama-server is not installed and says so', async () => {
    const { svc, dir } = setup({
      extract: async (_a, into) => {
        fs.mkdirSync(into, { recursive: true });
        fs.writeFileSync(path.join(into, 'outra-coisa.txt'), 'x');
      },
    });
    await svc.refresh();
    await expect(svc.download('m-small')).rejects.toThrow(/llama-server/);
    expect(svc.state().installed.runtime).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'runtime', 'bT-cuda-12.4'))).toBe(false);
  });
});

describe('LocalModelService: remove', () => {
  it('deletes the model file; refuses to delete the model that is loaded', async () => {
    const { svc, dir } = setup();
    await svc.refresh();
    await svc.download('m-small');
    await svc.start('m-small');
    await expect(svc.remove('m-small')).rejects.toThrow(/em uso/);
    expect(fs.existsSync(modelFile(dir, 'm-small'))).toBe(true);
    await svc.stop();
    await svc.remove('m-small');
    expect(fs.existsSync(modelFile(dir, 'm-small'))).toBe(false);
    expect(svc.state().installed.models).toEqual([]);
  });

  it('refuses an id that is not in the catalog', async () => {
    const { svc } = setup();
    await expect(svc.remove('../x')).rejects.toThrow(/modelo/i);
  });
});

describe('LocalModelService: server', () => {
  const installed = async (over: Over = {}) => {
    const s = setup(over);
    await s.svc.refresh();
    await s.svc.download('m-small');
    return s;
  };

  it('starts llama-server on 127.0.0.1 with the measured command line, waits for /health and is ready', async () => {
    const { svc, procs, dir } = await installed({ health: (_p, n) => (n < 2 ? 503 : 200) });
    const r = await svc.start('m-small');
    expect(r).toEqual({ port: 40000 });
    expect(procs).toHaveLength(1);
    expect(procs[0]!.args).toEqual(['-m', modelFile(dir, 'm-small'), '-a', 'jarbas-local', '-c', '16384', '-np', '1', '-ngl', 'all', '--jinja', '--reasoning', 'off', '--temp', '0.3', '--host', '127.0.0.1', '--port', '40000']);
    expect(svc.state()).toMatchObject({ server: 'ready', port: 40000, modelId: 'm-small' });
    expect(svc.lastUsed()).toBe('m-small');
  });

  it('while the managed server is up the hardware is not read again: its own model fills the VRAM and would turn every card into CPU-only (seen live)', async () => {
    let reads = 0;
    const loaded: Hardware = { ...NVIDIA, gpus: [{ name: 'Test GPU', vendor: 'nvidia', vramTotalMb: 8192, vramFreeMb: 900 }] };
    const { svc } = await installed({ detect: async () => (reads++ === 0 ? NVIDIA : loaded) });
    const before = svc.state().recommendations.map((r) => [r.model.id, r.fit, r.runtime]);
    await svc.start('m-small');
    await svc.refresh();
    expect(svc.state().hardware).toEqual(NVIDIA);
    expect(svc.state().recommendations.map((r) => [r.model.id, r.fit, r.runtime])).toEqual(before);
    await svc.stop();
    await svc.refresh(); // stopped: it reads again
    expect(svc.state().hardware).toEqual(loaded);
  });

  it('the state goes starting -> ready', async () => {
    const { svc } = await installed();
    const seen: string[] = [];
    svc.onChange((s) => seen.push(s.server));
    await svc.start('m-small');
    expect(seen[0]).toBe('starting');
    expect(seen.at(-1)).toBe('ready');
  });

  it('a CPU-only fit runs with -ngl 0', async () => {
    const s = setup({ hardware: NO_GPU });
    await s.svc.refresh();
    await s.svc.download('m-small');
    await s.svc.start('m-small');
    const a = s.procs[0]!.args;
    expect(a[a.indexOf('-ngl') + 1]).toBe('0');
  });

  it('refuses a model that is not installed, or whose runtime is missing', async () => {
    const { svc, dir } = setup();
    await svc.refresh();
    await expect(svc.start('m-small')).rejects.toThrow(/não está baixado/);
    fs.mkdirSync(path.join(dir, 'models'), { recursive: true });
    fs.writeFileSync(modelFile(dir, 'm-small'), Buffer.alloc(1000));
    await svc.refresh();
    await expect(svc.start('m-small')).rejects.toThrow(/motor/);
    expect(svc.state().server).not.toBe('ready');
  });

  it('never healthy: after the timeout the child is killed and the state is failed with the last log lines', async () => {
    const { svc, procs, t } = await installed({
      health: () => 503,
      onSpawn: (p) => queueMicrotask(() => p.line('load_tensors: offloading 32 layers')),
    });
    const t0 = t.now;
    await expect(svc.start('m-small')).rejects.toThrow(/180 s/);
    expect(t.now - t0).toBeGreaterThanOrEqual(180_000);
    expect(procs[0]!.killed).toBe(true);
    const s = svc.state();
    expect(s.server).toBe('failed');
    expect(s.serverDetail).toMatch(/180 s/);
    expect(s.serverDetail).toMatch(/offloading 32 layers/);
    expect(s.port).toBeUndefined();
  });

  it('exits early: the failure carries the exit code and the last stderr lines (at most 6, each cut)', async () => {
    const { svc } = await installed({
      health: () => 503,
      onSpawn: (p) =>
        queueMicrotask(() => {
          for (let i = 0; i < 10; i++) p.line(`linha ${i} ${'x'.repeat(400)}`);
          p.line('ggml_cuda_init: failed to initialize CUDA');
          p.exit(1);
        }),
    });
    await expect(svc.start('m-small')).rejects.toThrow(/código 1/);
    const s = svc.state();
    expect(s.server).toBe('failed');
    expect(s.serverDetail).toMatch(/failed to initialize CUDA/);
    expect(s.serverDetail).toMatch(/código 1/);
    expect(s.serverDetail!.split('\n').length).toBeLessThanOrEqual(7);
    expect(Math.max(...s.serverDetail!.split('\n').map((l) => l.length))).toBeLessThanOrEqual(220);
  });

  it('a start while it is starting (same model) joins the one in flight: a single process', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { svc, procs } = await installed({ health: async () => (await gate, 200) });
    const a = svc.start('m-small');
    const b = svc.start('m-small');
    await vi.waitFor(() => expect(procs).toHaveLength(1));
    release();
    expect(await a).toEqual(await b);
    expect(procs).toHaveLength(1);
  });

  it('starting another model while one is starting stops the first and loads the second', async () => {
    const s = await installed({ sleep: () => new Promise((r) => setTimeout(r, 10)) });
    await s.svc.download('m-big');
    s.deps.health = async (port) => (port === 40000 ? 503 : 200);
    const first = s.svc.start('m-small');
    await vi.waitFor(() => expect(s.procs).toHaveLength(1));
    const second = s.svc.start('m-big');
    await expect(first).rejects.toThrow(/cancelado/);
    expect(await second).toEqual({ port: expect.any(Number) });
    expect(s.procs[0]!.killed).toBe(true);
    expect(s.procs).toHaveLength(2);
    expect(s.svc.state()).toMatchObject({ server: 'ready', modelId: 'm-big' });
  });

  it('stop during the start: the start is cancelled, the child is killed, the state is stopped (not failed)', async () => {
    const { svc, procs } = await installed({ health: () => 503, sleep: () => new Promise((r) => setTimeout(r, 10)) });
    const p = svc.start('m-small');
    await vi.waitFor(() => expect(procs).toHaveLength(1));
    await svc.stop();
    await expect(p).rejects.toThrow(/cancelado/);
    expect(procs[0]!.killed).toBe(true);
    expect(svc.state()).toMatchObject({ server: 'stopped' });
    expect(svc.state().serverDetail).toBeUndefined();
  });

  it('stop when ready kills the process and clears port and model', async () => {
    const { svc, procs } = await installed();
    await svc.start('m-small');
    await svc.stop();
    expect(procs[0]!.killed).toBe(true);
    const s = svc.state();
    expect(s.server).toBe('stopped');
    expect(s.port).toBeUndefined();
    expect(s.modelId).toBeUndefined();
  });

  it('stop with nothing running is harmless', async () => {
    const { svc } = setup();
    await svc.stop();
    expect(svc.state().server).toBe('stopped');
  });

  it('port already in use: the server exits at once complaining about the bind; a new port is tried', async () => {
    const used = new Set<number>([40000]);
    const { svc, procs } = await installed({
      health: () => 200,
      onSpawn: (p, n) => {
        const port = Number(p.args[p.args.indexOf('--port') + 1]);
        if (used.has(port)) {
          queueMicrotask(() => {
            p.line(`couldn't bind HTTP server socket, hostname: 127.0.0.1, port: ${port}`);
            p.exit(1);
          });
        }
        void n;
      },
    });
    const r = await svc.start('m-small');
    expect(procs).toHaveLength(2);
    expect(r.port).toBe(40001);
    expect(svc.state()).toMatchObject({ server: 'ready', port: 40001 });
  });

  it('port in use three times in a row: gives up with the detail', async () => {
    const { svc, procs } = await installed({
      health: () => 503,
      onSpawn: (p) =>
        queueMicrotask(() => {
          p.line("couldn't bind HTTP server socket, hostname: 127.0.0.1");
          p.exit(1);
        }),
    });
    await expect(svc.start('m-small')).rejects.toThrow(/bind/);
    expect(procs).toHaveLength(3);
    expect(svc.state().server).toBe('failed');
  });

  it('the server dying after it was ready turns the state to failed and says so', async () => {
    const { svc, procs } = await installed();
    await svc.start('m-small');
    procs[0]!.line('CUDA error: out of memory');
    procs[0]!.exit(139);
    const s = svc.state();
    expect(s.server).toBe('failed');
    expect(s.serverDetail).toMatch(/parou/);
    expect(s.serverDetail).toMatch(/out of memory/);
    expect(s.port).toBeUndefined();
  });

  it('a failed start can be tried again', async () => {
    let fail = true;
    const { svc } = await installed({ health: () => (fail ? 503 : 200), onSpawn: (p) => fail && queueMicrotask(() => p.exit(2)) });
    await expect(svc.start('m-small')).rejects.toThrow();
    fail = false;
    await svc.start('m-small');
    expect(svc.state().server).toBe('ready');
  });
});
