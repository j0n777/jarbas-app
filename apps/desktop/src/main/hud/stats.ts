import type { HudStats } from '../../shared/ipc';
import type { RunCommand } from '../local-model/hardware';

/** The slice of Node's `os` the stats read (injected so the tests need no real machine). */
export interface OsLike {
  cpus(): { times: { user: number; nice: number; sys: number; idle: number; irq: number } }[];
  totalmem(): number;
  freemem(): number;
}

export const HUD_STATS_MS = 2000;
/** The GPU costs a process (nvidia-smi): asked once every this many periods. */
export const HUD_GPU_EVERY = 3;

const GPU_ARGS = ['--query-gpu=utilization.gpu', '--format=csv,noheader,nounits'];

/** The busiest NVIDIA card's use in %, through the local model's command runner (absolute path, time limit, hidden window); no nvidia-smi or nothing readable: undefined. */
export function nvidiaGpuUtil(run: RunCommand): () => Promise<number | undefined> {
  return async () => {
    const r = await run('nvidia-smi', GPU_ARGS);
    if (r.code !== 0) return undefined;
    const values = r.stdout.split(/\r?\n/).flatMap((l) => (/^\d{1,3}$/.test(l.trim()) && Number(l) <= 100 ? [Number(l)] : []));
    return values.length > 0 ? Math.max(...values) : undefined;
  };
}
type Times = { busy: number; total: number };

const sumTimes = (os: OsLike): Times => {
  let busy = 0;
  let total = 0;
  for (const c of os.cpus()) {
    const t = c.times;
    const all = t.user + t.nice + t.sys + t.idle + t.irq;
    total += all;
    busy += all - t.idle;
  }
  return { busy, total };
};

/** One reading: CPU is the share of busy time since `prev` (0 on the first reading), memory is used/total. The GPU is the service's (it costs a process). */
export function readStats(os: OsLike, prev: Times | undefined): { stats: HudStats; times: Times } {
  const times = sumTimes(os);
  const dBusy = prev ? times.busy - prev.busy : 0;
  const dTotal = prev ? times.total - prev.total : 0;
  const cpu = dTotal > 0 ? Math.min(100, Math.max(0, (dBusy / dTotal) * 100)) : 0;
  const total = os.totalmem();
  const used = Math.max(0, total - os.freemem());
  const MB = 1024 * 1024;
  return {
    stats: { cpu: Math.round(cpu), memUsedPct: total > 0 ? Math.round((used / total) * 100) : 0, memUsedMb: Math.round(used / MB), memTotalMb: Math.round(total / MB) },
    times,
  };
}

export interface HudStatsOptions {
  os: OsLike;
  push(stats: HudStats): void;
  setInterval?(fn: () => void, ms: number): () => void;
  /** GPU use in %; undefined or a rejection = no source: the field is left out and it is not asked again until the next start. */
  gpu?(): Promise<number | undefined>;
}

/** Pushes the stats every 2 s, and only between `start()` and `stop()` (the manager calls them as the HUD window shows and hides): no timer exists while the HUD is not on screen. */
export class HudStatsService {
  readonly #o: HudStatsOptions;
  #stop: (() => void) | undefined;
  #prev: Times | undefined;
  #gpu: number | undefined;
  #gpuBusy = false;
  #gpuAbsent = false;
  #ticks = 0;

  constructor(o: HudStatsOptions) {
    this.#o = o;
  }

  get running(): boolean {
    return this.#stop !== undefined;
  }

  start(): void {
    if (this.#stop) return;
    this.#prev = sumTimes(this.#o.os);
    this.#gpu = undefined;
    this.#gpuAbsent = false;
    this.#ticks = 0;
    const every =
      this.#o.setInterval ??
      ((fn: () => void, ms: number) => {
        const t = setInterval(fn, ms);
        return () => clearInterval(t);
      });
    this.#stop = every(() => this.#tick(), HUD_STATS_MS);
    // a first reading right away would have no CPU delta: the first one lands after one period, memory only until then
    const first = readStats(this.#o.os, undefined);
    this.#o.push(first.stats);
    this.#askGpu();
  }

  /** One query at a time; its answer rides on the next pushes. */
  #askGpu(): void {
    const gpu = this.#o.gpu;
    if (!gpu || this.#gpuAbsent || this.#gpuBusy) return;
    this.#gpuBusy = true;
    void Promise.resolve()
      .then(gpu)
      .then(
        (v) => v,
        () => undefined,
      )
      .then((v) => {
        this.#gpuBusy = false;
        this.#gpu = v;
        this.#gpuAbsent = v === undefined;
      });
  }

  stop(): void {
    this.#stop?.();
    this.#stop = undefined;
    this.#prev = undefined;
  }

  #tick(): void {
    const r = readStats(this.#o.os, this.#prev);
    this.#prev = r.times;
    this.#o.push(this.#gpu === undefined ? r.stats : { ...r.stats, gpu: this.#gpu });
    if (++this.#ticks % HUD_GPU_EVERY === 0) this.#askGpu();
  }
}
