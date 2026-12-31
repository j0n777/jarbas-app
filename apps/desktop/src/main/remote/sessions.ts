import { REMOTE_SESSION_TTL_MS } from '@jarbas/protocol';

export const SESSION_IDLE_MS = 30 * 60_000;
const PER_DEVICE = 4;

export interface Session {
  token: string;
  deviceId: string;
  createdAt: number;
  usedAt: number;
  /** Open event streams: ended when the session ends. */
  streams: Set<() => void>;
}

/** The phone's logins: random cookie values, in memory only. */
export class Sessions {
  readonly #all = new Map<string, Session>();
  constructor(
    private readonly now: () => number,
    private readonly random: (n: number) => Buffer,
  ) {}

  create(deviceId: string): Session {
    const mine = [...this.#all.values()].filter((s) => s.deviceId === deviceId);
    for (const s of mine.slice(0, Math.max(0, mine.length - PER_DEVICE + 1))) this.drop(s.token);
    const t = this.now();
    const session: Session = { token: this.random(32).toString('base64url'), deviceId, createdAt: t, usedAt: t, streams: new Set() };
    this.#all.set(session.token, session);
    return session;
  }

  alive(s: Session): boolean {
    const t = this.now();
    if (this.#all.get(s.token) !== s) return false;
    if (t - s.createdAt < REMOTE_SESSION_TTL_MS && t - s.usedAt < SESSION_IDLE_MS) return true;
    this.drop(s.token);
    return false;
  }

  /** The live session of a cookie value; counts as activity. */
  use(token: string | undefined): Session | undefined {
    const s = token ? this.#all.get(token) : undefined;
    if (!s || !this.alive(s)) return undefined;
    s.usedAt = this.now();
    return s;
  }

  list(): Session[] {
    return [...this.#all.values()].filter((s) => this.alive(s));
  }

  drop(token: string): void {
    const s = this.#all.get(token);
    if (!s) return;
    this.#all.delete(token);
    for (const end of s.streams) end();
    s.streams.clear();
  }

  dropDevice(deviceId: string): void {
    for (const s of [...this.#all.values()]) if (s.deviceId === deviceId) this.drop(s.token);
  }

  dropAll(): void {
    for (const token of [...this.#all.keys()]) this.drop(token);
  }
}
