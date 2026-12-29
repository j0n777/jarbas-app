import { z } from 'zod';

/**
 * Jev (OpenRouter Decisions API, alpha) as a request router. Pure module: no daemon wiring, no global state. The API
 * key only ever goes into the Authorization header; it is never logged, thrown or returned.
 */

export interface JevChoiceQuestion {
  type: 'choice';
  instructions?: string;
  /** option -> description. Option names: 1-64 chars of [A-Za-z0-9_-]. */
  criteria: Record<string, string>;
}

export interface JevClientOptions {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Max characters of `state` sent (keeps the call out of long-context mode). */
  maxStateChars?: number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  /**
   * Called exactly once for every request that was actually sent (whatever came back: a valid answer, a non-ok status, bad JSON,
   * a timeout after the send), with the cost it reported or `JEV_COST_FALLBACK_USD` when it did not, so a daily cap always bites.
   */
  onCall?: (costUsd: number) => void;
}

export type JevAnswer = { choice: string; confidence: number; probabilities: Record<string, number> } | { refusal: true };

export type JevFailure = 'auth' | 'credit' | 'rate_limit' | 'unavailable' | 'timeout' | 'invalid_response';

export type JevResult = { ok: true; answers: Record<string, JevAnswer>; costUsd?: number } | { ok: false; reason: JevFailure };

/** Counted for a sent request whose cost is unknown. */
export const JEV_COST_FALLBACK_USD = 0.0001;
export const JEV_DEFAULT_MODEL = 'typesafe/jev-1.14';
export const JEV_DEFAULT_BASE_URL = 'https://openrouter.ai/api';
const NAME = /^[A-Za-z0-9_-]{1,64}$/;

const choiceAnswer = z.object({
  type: z.literal('choice'),
  choice: z.string(),
  probabilities: z.record(z.string(), z.number().min(0).max(1)),
  confidence: z.number().min(0).max(1),
});
const refusalAnswer = z.object({ refusal: z.any().refine((v) => v !== undefined && v !== null && v !== false) });
const responseSchema = z.object({
  answers: z.record(z.string(), z.union([refusalAnswer, choiceAnswer])),
  usage: z.object({ cost: z.number().finite().optional() }).passthrough().optional(),
});

export class JevClient {
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxStateChars: number;

  constructor(private readonly opts: JevClientOptions) {
    this.model = opts.model ?? JEV_DEFAULT_MODEL;
    this.baseUrl = checkBaseUrl(opts.baseUrl ?? JEV_DEFAULT_BASE_URL);
    this.fetchFn = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 3000;
    this.maxStateChars = opts.maxStateChars ?? 8000;
  }

  async decide(state: string, questions: Record<string, JevChoiceQuestion>, signal?: AbortSignal): Promise<JevResult> {
    validateQuestions(questions);
    const fail = (reason: JevFailure, extra?: Record<string, unknown>): JevResult => {
      try { this.opts.log?.(`jev: ${reason}`, extra); } catch { /* a broken logger must not break routing */ }
      return { ok: false, reason };
    };

    const timer = new AbortController();
    let timedOut = false;
    const handle = setTimeout(() => { timedOut = true; timer.abort(); }, this.timeoutMs);
    const merged = signal ? AbortSignal.any([signal, timer.signal]) : timer.signal;
    let sent = false;
    let reportedCost: number | undefined;
    try {
      let res: Response;
      try {
        sent = true;
        res = await this.fetchFn(`${this.baseUrl}/alpha/decisions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${this.opts.apiKey}` },
          body: JSON.stringify({ model: this.model, state: state.slice(0, this.maxStateChars), questions }),
          signal: merged,
          redirect: 'error',
        });
      } catch {
        return fail(timedOut ? 'timeout' : 'unavailable');
      }
      if (!res.ok) {
        const s = res.status;
        try { await res.body?.cancel(); } catch { /* ignore */ }
        const reason: JevFailure = s === 401 || s === 403 ? 'auth' : s === 402 ? 'credit' : s === 429 ? 'rate_limit' : 'unavailable';
        return fail(reason, { status: s });
      }
      let json: unknown;
      try {
        const text = await readLimited(res, MAX_RESPONSE_BYTES);
        if (text === null) return fail('invalid_response', { oversized: true });
        json = JSON.parse(text);
      } catch {
        return fail(timedOut ? 'timeout' : 'invalid_response');
      }
      const parsed = responseSchema.safeParse(json);
      if (!parsed.success) return fail('invalid_response');
      const answers: Record<string, JevAnswer> = {};
      for (const [key, a] of Object.entries(parsed.data.answers)) {
        if ('refusal' in a) { answers[key] = { refusal: true }; continue; }
        const options = questions[key]?.criteria;
        if (!options || !Object.hasOwn(options, a.choice)) return fail('invalid_response');
        answers[key] = { choice: a.choice, confidence: a.confidence, probabilities: a.probabilities };
      }
      const cost = parsed.data.usage?.cost;
      reportedCost = cost;
      return typeof cost === 'number' ? { ok: true, answers, costUsd: cost } : { ok: true, answers };
    } finally {
      clearTimeout(handle);
      if (sent) {
        try { this.opts.onCall?.(typeof reportedCost === 'number' && Number.isFinite(reportedCost) && reportedCost > 0 ? reportedCost : JEV_COST_FALLBACK_USD); } catch { /* a broken counter must not break routing */ }
      }
    }
  }
}

const MAX_RESPONSE_BYTES = 1_000_000;

/** Reads the body as text; null when it exceeds `max` bytes (the rest of the stream is cancelled). */
async function readLimited(res: Response, max: number): Promise<string | null> {
  if (!res.body) {
    const t = await res.text();
    return Buffer.byteLength(t) > max ? null : t;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { try { await reader.cancel(); } catch { /* ignore */ } return null; }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function checkBaseUrl(raw: string): string {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error('jev: baseUrl is not a valid URL'); }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && local))) throw new Error('jev: baseUrl must be https (http only for localhost)');
  if (u.username || u.password) throw new Error('jev: baseUrl must not embed credentials');
  return raw.replace(/\/+$/, '');
}

function validateQuestions(questions: Record<string, JevChoiceQuestion>): void {
  const keys = Object.keys(questions);
  if (keys.length === 0) throw new Error('jev: at least one question is required');
  for (const key of keys) {
    if (!NAME.test(key)) throw new Error(`jev: invalid question key "${key}"`);
    const options = Object.keys(questions[key]!.criteria);
    if (options.length < 2) throw new Error(`jev: question "${key}" needs at least two options`);
    for (const o of options) if (!NAME.test(o)) throw new Error(`jev: invalid option "${o}" in question "${key}"`);
  }
}

export const ROUTING_QUESTIONS = {
  tier: {
    type: 'choice',
    instructions:
      'Classify how much machinery the user request needs. The request may be in Brazilian Portuguese, spoken or typed. ' +
      'Pick the cheapest tier that fully handles it.',
    criteria: {
      instantaneo: 'A fixed command or routine that needs no model: stop, cancel, repeat, or run a named routine.',
      rapido: 'A short factual question or chit-chat that a small model answers in one go, with no tools beyond reading.',
      trabalho: 'Needs tools, several steps, coding or agent sessions, files, or operating the computer.',
    },
  },
  action: {
    type: 'choice',
    instructions: 'Say what kind of action the user request asks for.',
    criteria: {
      conversa: 'Just talking: answering, explaining, chatting.',
      sessao: 'Work inside a coding or agent session (start, resume, message, inspect one).',
      computador: 'Operate apps or the operating system of this PC.',
      dispositivo: 'Control or query an external device.',
      memoria: 'Remember, recall or write notes.',
    },
  },
  risk: {
    type: 'choice',
    instructions: 'Estimate how risky it would be to carry out the user request without asking for confirmation.',
    criteria: {
      baixo: 'Read-only or trivially reversible.',
      medio: 'Changes state in a reversible or contained way.',
      alto: 'Deletes data, sends messages, publishes, spends money, or changes security settings.',
    },
  },
} as const satisfies Record<string, JevChoiceQuestion>;

export type Tier = keyof typeof ROUTING_QUESTIONS.tier.criteria;
export type RouteAction = keyof typeof ROUTING_QUESTIONS.action.criteria;
export type RouteRisk = keyof typeof ROUTING_QUESTIONS.risk.criteria;

export interface RouteDecision {
  source: 'jev' | 'fallback';
  tier: Tier;
  action?: RouteAction;
  risk: RouteRisk;
  confidence?: number;
  reason?: string;
  /** The key (from `opts.routines`) of the phrase routine Jev picked; only with tier `instantaneo`, a confidence of at least `ROUTINE_MIN_CONFIDENCE` and a risk answer `baixo` (at the threshold). */
  routineKey?: string;
}

/** A phrase routine offered to Jev: `key` is a Jev-safe option name (the real id never leaves the daemon), `label` the user's own phrase. */
export interface RouteRoutine {
  key: string;
  label: string;
}

/** Running a routine from a paraphrase is only worth it when Jev is nearly sure. */
export const ROUTINE_MIN_CONFIDENCE = 0.95;
const ROUTINE_NONE = 'nenhuma';
const LABEL_MAX = 200;

const RISK_ORDER: Record<RouteRisk, number> = { baixo: 0, medio: 1, alto: 2 };
const maxRisk = (a: RouteRisk, b: RouteRisk): RouteRisk => (RISK_ORDER[a] >= RISK_ORDER[b] ? a : b);

export async function routeRequest(
  text: string,
  client: JevClient,
  opts: { threshold?: number; floorRisk: RouteRisk; signal?: AbortSignal; routines?: RouteRoutine[]; onCost?: (usd: number) => void },
): Promise<RouteDecision> {
  const t = opts.threshold;
  const threshold = typeof t === 'number' && Number.isFinite(t) && t > 0 && t <= 1 ? t : 0.9;
  const fallback = (reason: string): RouteDecision => ({ source: 'fallback', tier: 'trabalho', risk: opts.floorRisk, reason });
  const state = text.trim();
  if (!state) return fallback('empty');

  const questions: Record<string, JevChoiceQuestion> = { ...ROUTING_QUESTIONS };
  const catalog = new Set<string>();
  const criteria: Record<string, string> = { [ROUTINE_NONE]: 'The request does not clearly mean any of the routines below.' };
  for (const r of opts.routines ?? []) {
    if (!NAME.test(r.key) || r.key === ROUTINE_NONE || catalog.has(r.key)) continue;
    catalog.add(r.key);
    criteria[r.key] = `The user's routine triggered by the phrase: ${JSON.stringify(r.label.slice(0, LABEL_MAX))}`;
  }
  if (catalog.size > 0) {
    questions.routine = {
      type: 'choice',
      instructions: 'If the request is a spoken or typed way of asking for one of the saved routines, pick it; otherwise pick "nenhuma".',
      criteria,
    };
  }

  let res: JevResult;
  try {
    res = await client.decide(state, questions, opts.signal);
  } catch {
    return fallback('unavailable');
  }
  if (!res.ok) return fallback(res.reason);
  if (typeof res.costUsd === 'number') {
    try { opts.onCost?.(res.costUsd); } catch { /* a broken counter must not break routing */ }
  }

  // A valid risk answer can only raise the floor, so it is used whatever its confidence and even when the request falls
  // back to the main brain; a missing or refused one changes nothing.
  const riskAnswer = res.answers.risk;
  let risk = opts.floorRisk;
  if (riskAnswer && !('refusal' in riskAnswer) && Object.hasOwn(RISK_ORDER, riskAnswer.choice)) risk = maxRisk(risk, riskAnswer.choice as RouteRisk);
  const fallbackRisk = (reason: string): RouteDecision => ({ source: 'fallback', tier: 'trabalho', risk, reason });

  const tier = res.answers.tier;
  if (!tier || 'refusal' in tier) return fallbackRisk('no_tier');
  if (tier.confidence < threshold) return fallbackRisk('low_confidence');

  const decision: RouteDecision = { source: 'jev', tier: tier.choice as Tier, risk, confidence: tier.confidence };
  const action = res.answers.action;
  if (action && !('refusal' in action) && action.confidence >= threshold) decision.action = action.choice as RouteAction;
  const routine = res.answers.routine;
  if (
    catalog.size > 0 && decision.tier === 'instantaneo' && routine && !('refusal' in routine) &&
    catalog.has(routine.choice) && routine.confidence >= Math.max(threshold, ROUTINE_MIN_CONFIDENCE) &&
    // a paraphrase is looser than the exact phrase: it only runs a routine when Jev itself calls the request low risk
    riskAnswer && !('refusal' in riskAnswer) && riskAnswer.choice === 'baixo' && riskAnswer.confidence >= threshold
  ) decision.routineKey = routine.choice;
  return decision;
}
