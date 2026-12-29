import fs from 'node:fs';
import path from 'node:path';
import {
  BRAIN_API_MODEL_RE,
  ROUTER_CAP_MAX_USD,
  ROUTER_DECISIONS_MAX,
  ROUTER_DEFAULT_CAP_USD,
  ROUTER_DEFAULT_THRESHOLD,
  ROUTER_THRESHOLD_MAX,
  ROUTER_THRESHOLD_MIN,
  type RouterDecisionView,
} from '@jarbas/protocol';

type Logger = (msg: string, extra?: Record<string, unknown>) => void;

/** A refused value (a fixed PT-BR text, safe to show). */
export class RouterConfigError extends Error {}

export interface RouterConfig {
  enabled: boolean;
  threshold: number;
  /** A model id for the "rapido" tier; empty = that tier is off. */
  quickModel: string;
  dailyCapUsd: number;
}

interface Spent {
  /** Local day, YYYY-MM-DD. */
  day: string;
  costUsd: number;
  calls: number;
}

export const ROUTER_DEFAULTS: Readonly<RouterConfig> = {
  enabled: false,
  threshold: ROUTER_DEFAULT_THRESHOLD,
  quickModel: '',
  dailyCapUsd: ROUTER_DEFAULT_CAP_USD,
};

const localDay = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const inRange = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const validModel = (m: unknown): m is string => typeof m === 'string' && (m === '' || (m.length <= 100 && BRAIN_API_MODEL_RE.test(m)));

/**
 * The router's settings and the day's spend (Jev and the quick model together), in `router.json`. Only the daemon writes it. A file
 * that cannot be read or has a bad field reads as the defaults for that field; the last decisions live in memory only (codes, no text).
 */
export class RouterStore {
  #config: RouterConfig = { ...ROUTER_DEFAULTS };
  #spent: Spent;
  readonly #ring: RouterDecisionView[] = [];

  constructor(private readonly o: { file: string; now?: () => number; log?: Logger }) {
    this.#spent = { day: localDay(this.#now()), costUsd: 0, calls: 0 };
    this.#load();
  }

  #now(): number {
    return this.o.now ? this.o.now() : Date.now();
  }

  #load(): void {
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(this.o.file, 'utf8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.o.log?.('router: settings unreadable, using the defaults');
      return;
    }
    if (typeof raw !== 'object' || raw === null) return;
    const r = raw as Record<string, unknown>;
    if (typeof r.enabled === 'boolean') this.#config.enabled = r.enabled;
    if (inRange(r.threshold, ROUTER_THRESHOLD_MIN, ROUTER_THRESHOLD_MAX)) this.#config.threshold = r.threshold;
    if (validModel(r.quickModel)) this.#config.quickModel = r.quickModel;
    if (inRange(r.dailyCapUsd, 0, ROUTER_CAP_MAX_USD)) this.#config.dailyCapUsd = r.dailyCapUsd;
    const s = r.spent as Partial<Spent> | undefined;
    if (s && typeof s.day === 'string' && inRange(s.costUsd, 0, Number.MAX_SAFE_INTEGER) && inRange(s.calls ?? 0, 0, Number.MAX_SAFE_INTEGER)) {
      this.#spent = { day: s.day, costUsd: s.costUsd, calls: s.calls ?? 0 };
    }
  }

  #save(): void {
    const tmp = `${this.o.file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.o.file), { recursive: true });
      fs.rmSync(tmp, { force: true });
      fs.writeFileSync(tmp, JSON.stringify({ ...this.#config, spent: this.#spent }), { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, this.o.file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      this.o.log?.('router: could not save the settings', { code: (err as NodeJS.ErrnoException).code });
    }
  }

  /** The day rolled over: the counter starts again. */
  #roll(): void {
    const day = localDay(this.#now());
    if (day !== this.#spent.day) this.#spent = { day, costUsd: 0, calls: 0 };
  }

  config(): Readonly<RouterConfig> {
    return { ...this.#config };
  }

  /** Throws RouterConfigError (PT-BR) for a value out of range; nothing is changed then. */
  set(patch: Partial<RouterConfig>): void {
    const next = { ...this.#config };
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== 'boolean') throw new RouterConfigError('valor inválido');
      next.enabled = patch.enabled;
    }
    if (patch.threshold !== undefined) {
      if (!inRange(patch.threshold, ROUTER_THRESHOLD_MIN, ROUTER_THRESHOLD_MAX)) throw new RouterConfigError('limiar fora da faixa (0,5 a 0,99)');
      next.threshold = patch.threshold;
    }
    if (patch.quickModel !== undefined) {
      if (!validModel(patch.quickModel)) throw new RouterConfigError('modelo inválido');
      next.quickModel = patch.quickModel;
    }
    if (patch.dailyCapUsd !== undefined) {
      if (!inRange(patch.dailyCapUsd, 0, ROUTER_CAP_MAX_USD)) throw new RouterConfigError('teto fora da faixa (0 a 100 dólares)');
      next.dailyCapUsd = patch.dailyCapUsd;
    }
    this.#config = next;
    this.#save();
  }

  spentTodayUsd(): number {
    this.#roll();
    return this.#spent.costUsd;
  }

  /** Adds the cost of one paid call (Jev or the quick model); an unknown or invalid cost only counts the call. */
  add(costUsd: number | undefined): void {
    this.#roll();
    this.#spent.calls += 1;
    if (typeof costUsd === 'number' && Number.isFinite(costUsd) && costUsd > 0) this.#spent.costUsd += costUsd;
    this.#save();
  }

  capReached(): boolean {
    this.#roll();
    return this.#spent.costUsd >= this.#config.dailyCapUsd;
  }

  /** Remembers one decision (codes only), newest last; keeps the last ROUTER_DECISIONS_MAX. */
  record(d: Omit<RouterDecisionView, 'at'>): void {
    this.#ring.push({ ...d, at: this.#now() });
    if (this.#ring.length > ROUTER_DECISIONS_MAX) this.#ring.shift();
  }

  decisions(): RouterDecisionView[] {
    return this.#ring.map((d) => ({ ...d }));
  }
}
