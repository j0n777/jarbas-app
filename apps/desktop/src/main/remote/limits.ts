import { RemoteError } from './types';

/** Token bucket per key. */
export class Rate {
  readonly #buckets = new Map<string, { tokens: number; at: number }>();
  constructor(
    private readonly burst: number,
    private readonly perSecond: number,
    private readonly now: () => number,
  ) {}

  take(key: string): void {
    const t = this.now();
    const b = this.#buckets.get(key) ?? { tokens: this.burst, at: t };
    b.tokens = Math.min(this.burst, b.tokens + ((t - b.at) / 1000) * this.perSecond);
    b.at = t;
    this.#buckets.set(key, b);
    if (b.tokens < 1) throw new RemoteError('rate');
    b.tokens -= 1;
  }
}

const FREE_FAILS = 5;
const LOCK_MS = 30_000;
const LOCK_MAX_MS = 15 * 60_000;

/** After FREE_FAILS failed logins, each further one locks for twice as long. */
export class Lockout {
  #fails = 0;
  #until = 0;
  constructor(private readonly now: () => number) {}

  check(): void {
    if (this.now() < this.#until) throw new RemoteError('locked');
  }

  fail(): void {
    this.#fails++;
    if (this.#fails >= FREE_FAILS) this.#until = this.now() + Math.min(LOCK_MS * 2 ** (this.#fails - FREE_FAILS), LOCK_MAX_MS);
  }

  reset(): void {
    this.#fails = 0;
    this.#until = 0;
  }
}
