import { JevClient, type RouteDecision, type RouteRoutine, routeRequest } from '@jarbas/brain';
import type { AuditActor } from '@jarbas/core';
import { type BrainSayOrigin, type RouterCatalogEntry, type RouterDecisionView, type RouterOutcome } from '@jarbas/protocol';
import type { BrainKeys } from './brain-backend';
import type { RouterStore } from './router-store';

type Logger = (msg: string, extra?: Record<string, unknown>) => void;

/** What the router decided for one request. Only `pass` carries the brain on: `riskRaised` and `hint` then apply to its turn. */
export type RouterResult =
  | { kind: 'pass'; riskRaised: boolean; hint?: string }
  | { kind: 'routine'; id: string }
  | { kind: 'quick'; answer: string };

export interface RouterServiceOptions {
  /** The OpenRouter key lives only in memory (BrainKeys): read at every call, never cached or logged. */
  keys: Pick<BrainKeys, 'get'>;
  store: RouterStore;
  fetch?: typeof fetch;
  /** The last `n` messages of the open conversation, oldest first (the quick model's context). */
  history(n: number): { role: 'user' | 'jarbas'; text: string }[];
  /** Audit: codes and counts only, never a request text or an answer. */
  audit(actor: AuditActor, action: string, detail: Record<string, unknown>): void;
  log: Logger;
  now?: () => number;
}

/** Hard cap of the Jev call (the whole routing step). */
export const ROUTER_JEV_TIMEOUT_MS = 1500;
/** The quick model's call. */
export const ROUTER_QUICK_TIMEOUT_MS = 6000;
export const ROUTER_STATE_MAX = 2000;
export const ROUTER_ANSWER_MAX = 2000;
export const ROUTER_HISTORY_MESSAGES = 6;
export const ROUTER_HISTORY_CHARS = 500;
export const ROUTER_ESCALATE = '[ESCALAR]';
/** Counted when the quick model's answer does not say what it cost (so the daily cap can never be skipped by a silent endpoint). */
export const ROUTER_QUICK_COST_FALLBACK_USD = 0.001;
const CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';
const MAX_BODY_BYTES = 1_000_000;

const SYSTEM_PROMPT =
  'Você é o Jarbas, o assistente de voz do usuário. Responda em português do Brasil, em no máximo duas frases curtas, ' +
  'sem markdown, como numa conversa falada. Você não tem ferramentas: se o pedido precisar de arquivos, sessões de código, ' +
  'o computador, memória, internet ou qualquer ação, ou se você não souber, responda apenas ' +
  `${ROUTER_ESCALATE}.`;

/** `r1`..`rN`: the keys Jev sees (the real routine ids never leave the daemon). */
const keyOf = (i: number): string => `r${i + 1}`;

const withDeadline = <T>(p: Promise<T>, ms: number): Promise<T | undefined> => {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), ms)))]).finally(() => clearTimeout(timer));
};

/**
 * Jev as the request router (Frente 2). One request at a time (calls are chained, so two requests keep their order). Any failure,
 * timeout, missing key, spent cap or exception is `pass`: today's behavior, the request goes on to the brain. It never logs or audits
 * the request text nor an answer (codes and counts only) and only ever raises the risk, never lowers it.
 */
export class RouterService {
  #chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: RouterServiceOptions) {}

  route(req: { text: string; origin: BrainSayOrigin | undefined; routines?: readonly RouterCatalogEntry[] }): Promise<RouterResult> {
    const run = async (): Promise<RouterResult> => {
      try {
        return await this.#route(req);
      } catch (err) {
        this.o.log('router: unexpected failure, passing the request on', { error: err instanceof Error ? err.name : 'error' });
        this.#record({ source: 'none', risk: 'baixo', outcome: 'skipped', reason: 'exception' });
        return { kind: 'pass', riskRaised: false };
      }
    };
    const next = this.#chain.then(run, run);
    this.#chain = next.catch(() => {});
    return next;
  }

  async #route(req: { text: string; origin: BrainSayOrigin | undefined; routines?: readonly RouterCatalogEntry[] }): Promise<RouterResult> {
    const { store } = this.o;
    if (!store.config().enabled) return { kind: 'pass', riskRaised: false };
    const skip = (reason: string): RouterResult => {
      this.#record({ source: 'none', risk: 'baixo', outcome: 'skipped', reason });
      return { kind: 'pass', riskRaised: false };
    };
    if (req.origin === 'routine' || req.origin === 'voice_followup') return skip('origin');
    const text = req.text.trim();
    if (text === '') return skip('empty');
    const key = this.o.keys.get('openrouter');
    if (key === undefined || key === '') return skip('no_key');
    if (store.capReached()) return skip('cap_reached');

    const cfg = store.config();
    const catalog = new Map<string, string>();
    const routines: RouteRoutine[] = [];
    (req.routines ?? []).slice(0, 20).forEach((r, i) => {
      catalog.set(keyOf(i), r.id);
      routines.push({ key: keyOf(i), label: r.phrase });
    });

    const client = new JevClient({
      apiKey: key,
      timeoutMs: ROUTER_JEV_TIMEOUT_MS,
      maxStateChars: ROUTER_STATE_MAX,
      ...(this.o.fetch ? { fetch: this.o.fetch } : {}),
      log: (m, x) => this.o.log(m, x),
      // every Jev request that went out counts, priced or not, so the daily cap always bites
      onCall: (usd) => store.add(usd),
    });
    const decision: RouteDecision | undefined = await withDeadline(
      routeRequest(text, client, { threshold: cfg.threshold, floorRisk: 'baixo', routines }),
      ROUTER_JEV_TIMEOUT_MS + 100,
    );
    if (decision === undefined) return skip('timeout');

    const raised = decision.risk === 'alto';
    // plain conversation is no hint worth a line in every turn: only the kinds of work that point at a tool family
    const hint = decision.action !== undefined && decision.action !== 'conversa' ? `dica do roteador: ${decision.action}` : undefined;
    const toBrain = (reason?: string): RouterResult => {
      const why = reason ?? decision.reason;
      this.#record({ source: decision.source, decision, outcome: 'brain', ...(why !== undefined ? { reason: why } : {}) });
      return { kind: 'pass', riskRaised: raised, ...(hint !== undefined ? { hint } : {}) };
    };

    if (decision.source === 'jev' && decision.tier === 'instantaneo' && decision.routineKey !== undefined && !raised) {
      const id = catalog.get(decision.routineKey);
      if (id !== undefined) {
        this.#record({ source: 'jev', decision, outcome: 'routine' });
        return { kind: 'routine', id };
      }
    }

    if (decision.source === 'jev' && decision.tier === 'rapido' && decision.risk === 'baixo') {
      if (cfg.quickModel === '') return toBrain('no_quick_model');
      if (store.capReached()) return toBrain('cap_reached');
      const answer = await this.#quick(key, cfg.quickModel, text);
      if (typeof answer === 'string') {
        this.#record({ source: 'jev', decision, outcome: 'quick' });
        return { kind: 'quick', answer };
      }
      return toBrain(answer.reason);
    }
    return toBrain();
  }

  /** One call, no tools, no stream, no retry. The answer, or the code of why it goes to the brain. */
  async #quick(key: string, model: string, text: string): Promise<string | { reason: string }> {
    const history = this.o.history(ROUTER_HISTORY_MESSAGES).map((m) => ({
      role: m.role === 'jarbas' ? ('assistant' as const) : ('user' as const),
      content: m.text.slice(0, ROUTER_HISTORY_CHARS),
    }));
    const body = JSON.stringify({
      model,
      messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...history, { role: 'user', content: text }],
      max_tokens: 400,
      stream: false,
      usage: { include: true },
    });
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), ROUTER_QUICK_TIMEOUT_MS);
    try {
      const run = async (): Promise<string | { reason: string }> => {
        let res: Response;
        try {
          res = await (this.o.fetch ?? fetch)(CHAT_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
            body,
            signal: ctl.signal,
            redirect: 'error',
          });
        } catch {
          return { reason: ctl.signal.aborted ? 'quick_timeout' : 'quick_unavailable' };
        }
        if (!res.ok) {
          try { await res.body?.cancel(); } catch { /* ignore */ }
          const s = res.status;
          return { reason: s === 401 || s === 403 ? 'quick_auth' : s === 402 ? 'quick_credit' : s === 429 ? 'quick_rate_limit' : 'quick_unavailable' };
        }
        let json: unknown;
        try {
          const raw = await res.text();
          if (Buffer.byteLength(raw) > MAX_BODY_BYTES) return { reason: 'quick_invalid' };
          json = JSON.parse(raw);
        } catch {
          return { reason: ctl.signal.aborted ? 'quick_timeout' : 'quick_invalid' };
        }
        const j = json as { choices?: { message?: { content?: unknown } }[]; usage?: { cost?: unknown } };
        const cost = j?.usage?.cost;
        this.o.store.add(typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : ROUTER_QUICK_COST_FALLBACK_USD);
        const content = j?.choices?.[0]?.message?.content;
        if (typeof content !== 'string') return { reason: 'quick_invalid' };
        const answer = content.trim();
        if (answer === '') return { reason: 'quick_empty' };
        if (answer.includes(ROUTER_ESCALATE)) return { reason: 'quick_escalated' };
        if (answer.length > ROUTER_ANSWER_MAX) return { reason: 'quick_too_long' };
        return answer;
      };
      return (await withDeadline(run(), ROUTER_QUICK_TIMEOUT_MS + 200)) ?? { reason: 'quick_timeout' };
    } finally {
      clearTimeout(timer);
    }
  }

  /** The decision, as codes: into the ring (the settings screen) and the audit. */
  #record(d: { source: 'jev' | 'fallback' | 'none'; decision?: RouteDecision; risk?: RouterDecisionView['risk']; outcome: RouterOutcome; reason?: string }): void {
    const risk = d.decision?.risk ?? d.risk ?? 'baixo';
    const reason = d.reason !== undefined && /^[a-z_0-9]{1,40}$/.test(d.reason) ? d.reason : undefined;
    this.o.store.record({
      ...(d.decision?.source === 'jev' ? { tier: d.decision.tier } : {}),
      ...(d.decision?.action !== undefined ? { action: d.decision.action } : {}),
      risk,
      outcome: d.outcome,
      ...(reason !== undefined ? { reason } : {}),
    });
    try {
      this.o.audit('system', 'router_decision', {
        source: d.source,
        ...(d.decision?.source === 'jev' ? { tier: d.decision.tier } : {}),
        ...(d.decision?.action !== undefined ? { action: d.decision.action } : {}),
        risk,
        outcome: d.outcome,
        ...(reason !== undefined ? { reason } : {}),
        ...(d.decision?.confidence !== undefined ? { confidence: Math.round(d.decision.confidence * 100) / 100 } : {}),
      });
    } catch (err) {
      this.o.log('router: could not audit a decision', { error: err instanceof Error ? err.name : 'error' });
    }
  }
}
