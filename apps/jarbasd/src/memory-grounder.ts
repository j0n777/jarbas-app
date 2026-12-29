import {
  type Apoio,
  buildGroundingState,
  type Grounder,
  GROUNDING_ITEMS_MAX,
  GROUNDING_STATE_MAX,
  groundingQuestions,
  type GroundingInput,
  JevClient,
  parseGrounding,
  verdictsFromJev,
} from '@jarbas/brain';
import { type AuditActor, localDay } from '@jarbas/core';
import type { DiscardCode } from '@jarbas/protocol';
import type { BrainKeys } from './brain-backend';
import type { RouterStore } from './router-store';

type Logger = (msg: string, extra?: Record<string, unknown>) => void;

/** Checker calls per local day (both backends together): a runaway loop of proposals can never become a runaway bill. */
export const GROUNDING_DAILY_CALLS = 60;
/** Jev's hard cap for one check (a longer state than the router's, one short answer). */
export const GROUNDING_JEV_TIMEOUT_MS = 8_000;
/** The confined `claude -p` fallback: a haiku start-up and one answer. */
export const GROUNDING_CLAUDE_TIMEOUT_MS = 45_000;
export const GROUNDING_JEV_STATE_MAX = GROUNDING_STATE_MAX;

export type GroundingOutcome =
  | { ok: true; verdicts: Apoio[]; backend: 'jev' | 'claude' }
  /** The check could not say: the proposal is not saved. `code` is the reason shown in the "Descartadas" list. */
  | { ok: false; code: DiscardCode };

export interface MemoryGrounderOptions {
  /** The OpenRouter key lives only in memory (BrainKeys): read at every call, never cached or logged. */
  keys: Pick<BrainKeys, 'get'>;
  /** The Jev router's store: Jev is used only when the user turned the router on, and its day cap counts these calls too. */
  router?: Pick<RouterStore, 'config' | 'capReached' | 'add'>;
  fetch?: typeof fetch;
  /** The confined `claude -p` checker (haiku), resolved at call time; undefined: there is no second backend. */
  claude: () => Grounder | undefined;
  workDir: () => string;
  /** Audit: codes and counts only, never a memory text. */
  audit(actor: AuditActor, action: string, detail: Record<string, unknown>): void;
  log: Logger;
  now?: () => number;
  /** Where the day's calls are counted (the daemon passes one in the database, so a restart does not reset it); default: memory. */
  counter?: { count(day: string): number; add(day: string): void };
  /** Per-day cap (default GROUNDING_DAILY_CALLS). */
  maxPerDay?: number;
  jevTimeoutMs?: number;
  claudeTimeoutMs?: number;
}

const withDeadline = <T>(p: Promise<T>, ms: number): Promise<T | undefined> => {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), ms)))]).finally(() => clearTimeout(timer));
};

/**
 * The grounding check (what replaced the user's click): several proposed items in ONE call; Jev through OpenRouter when the user's key
 * is there and the router is on (its cost counts in the router's day cap), else one confined `claude -p --model haiku` (no tools).
 * Anything that is not a clean answer (no checker, day cap, timeout, bad JSON, an exception) is `ok: false`: the caller never saves.
 */
export class MemoryGrounder {
  #day = '';
  #calls = 0;
  readonly #counter: { count(day: string): number; add(day: string): void };

  constructor(private readonly o: MemoryGrounderOptions) {
    this.#counter =
      o.counter ??
      ({
        count: (day: string) => (day === this.#day ? this.#calls : 0),
        add: (day: string) => {
          if (day !== this.#day) {
            this.#day = day;
            this.#calls = 0;
          }
          this.#calls++;
        },
      } satisfies { count(day: string): number; add(day: string): void });
  }

  #now(): number {
    return (this.o.now ?? Date.now)();
  }

  /** Counts one checker call against today's cap; false when the cap is spent. */
  #take(): boolean {
    const day = localDay(this.#now());
    if (this.#counter.count(day) >= (this.o.maxPerDay ?? GROUNDING_DAILY_CALLS)) return false;
    this.#counter.add(day);
    return true;
  }

  async check(input: GroundingInput): Promise<GroundingOutcome> {
    const items = input.items.slice(0, GROUNDING_ITEMS_MAX);
    if (items.length === 0) return { ok: true, verdicts: [], backend: 'claude' };
    // more items than the checker takes: the extra ones can never be vouched for
    if (input.items.length > GROUNDING_ITEMS_MAX) return { ok: false, code: 'verificador_invalido' };
    try {
      const state = buildGroundingState({ ...input, items });
      // built to fit; one that does not (it cannot happen with the bounded inputs) would be cut by the backend: it is never checked
      if (state.length > GROUNDING_STATE_MAX) return { ok: false, code: 'verificador_invalido' };
      const jev = await this.#viaJev(
        state,
        items.map((i) => i.kind),
      );
      if (jev === 'cap') return { ok: false, code: 'limite_diario' };
      if (jev) return { ok: true, verdicts: jev, backend: 'jev' };
      return await this.#viaClaude(state, items.length);
    } catch (err) {
      this.o.log('grounding: unexpected failure', { error: err instanceof Error ? err.name : 'error' });
      return { ok: false, code: 'verificador_falhou' };
    }
  }

  /** Verdicts from Jev; undefined when Jev is not usable or failed (the caller tries the other backend); 'cap' when today's cap is spent. */
  async #viaJev(state: string, kinds: readonly GroundingInput['items'][number]['kind'][]): Promise<Apoio[] | 'cap' | undefined> {
    const count = kinds.length;
    const key = this.o.keys.get('openrouter');
    const router = this.o.router;
    if (key === undefined || key === '' || !router || !router.config().enabled || router.capReached()) return undefined;
    if (!this.#take()) return 'cap';
    const timeoutMs = this.o.jevTimeoutMs ?? GROUNDING_JEV_TIMEOUT_MS;
    const client = new JevClient({
      apiKey: key,
      timeoutMs,
      maxStateChars: GROUNDING_JEV_STATE_MAX,
      ...(this.o.fetch ? { fetch: this.o.fetch } : {}),
      log: (m, x) => this.o.log(m, x),
      // every Jev request that went out counts in the router's day cap, priced or not
      onCall: (usd) => router.add(usd),
    });
    const res = await withDeadline(client.decide(state, groundingQuestions(count, kinds)), timeoutMs + 100);
    const verdicts = res === undefined ? undefined : verdictsFromJev(res, count);
    this.o.audit('system', 'memory_grounding', { backend: 'jev', items: count, ok: verdicts !== undefined });
    return verdicts;
  }

  async #viaClaude(state: string, count: number): Promise<GroundingOutcome> {
    const ground = this.o.claude();
    if (!ground) return { ok: false, code: 'sem_verificador' };
    if (!this.#take()) return { ok: false, code: 'limite_diario' };
    let out: string | undefined;
    try {
      out = await withDeadline(ground(state, { workDir: this.o.workDir() }), this.o.claudeTimeoutMs ?? GROUNDING_CLAUDE_TIMEOUT_MS);
    } catch {
      out = undefined;
    }
    if (out === undefined) {
      this.o.audit('system', 'memory_grounding', { backend: 'claude', items: count, ok: false });
      return { ok: false, code: 'verificador_falhou' };
    }
    const verdicts = parseGrounding(out, count);
    this.o.audit('system', 'memory_grounding', { backend: 'claude', items: count, ok: verdicts !== undefined });
    return verdicts ? { ok: true, verdicts, backend: 'claude' } : { ok: false, code: 'verificador_invalido' };
  }
}
