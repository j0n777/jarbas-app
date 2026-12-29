import { z } from 'zod';
import { BRAIN_API_MODEL_RE } from './brain-provider';
import { RoutineId } from './routines';

/**
 * Jev as a request router (Frente 2). Control-only shapes: the catalog a client attaches to `brain_say`, the router settings and
 * the last decisions. Decisions are CODES only: no request text, no answer, no key ever travels in any of these.
 */
export const ROUTER_CATALOG_MAX = 20;
export const ROUTER_PHRASE_MAX = 200;
export const ROUTER_THRESHOLD_MIN = 0.5;
export const ROUTER_THRESHOLD_MAX = 0.99;
export const ROUTER_DEFAULT_THRESHOLD = 0.8;
/** The three choices the Cérebro screen offers instead of a free number (Equilibrado is the default). */
export const ROUTER_THRESHOLD_PRESETS = [
  { id: 'cauteloso', label: 'Cauteloso', value: 0.9 },
  { id: 'equilibrado', label: 'Equilibrado', value: 0.8 },
  { id: 'solto', label: 'Solto', value: 0.7 },
] as const;
export const ROUTER_CAP_MAX_USD = 100;
export const ROUTER_DEFAULT_CAP_USD = 0.1;
export const ROUTER_DECISIONS_MAX = 20;

/** One enabled phrase routine the desktop offers the router (never its actions). */
export const RouterCatalogEntry = z.object({ id: RoutineId, phrase: z.string().min(1).max(ROUTER_PHRASE_MAX) }).strict();
export type RouterCatalogEntry = z.infer<typeof RouterCatalogEntry>;
export const RouterCatalog = z.array(RouterCatalogEntry).max(ROUTER_CATALOG_MAX);

export const RouterTier = z.enum(['instantaneo', 'rapido', 'trabalho']);
export const RouterAction = z.enum(['conversa', 'sessao', 'computador', 'dispositivo', 'memoria']);
export const RouterRisk = z.enum(['baixo', 'medio', 'alto']);
/** What the router did with a request: ran a routine, answered it with the quick model, sent it on to the brain, or skipped itself. */
export const RouterOutcome = z.enum(['routine', 'quick', 'brain', 'skipped']);
export type RouterOutcome = z.infer<typeof RouterOutcome>;

const quickModel = z.string().max(100).refine((m) => m === '' || BRAIN_API_MODEL_RE.test(m), { message: 'modelo inválido' });

export const RouterDecisionView = z
  .object({
    tier: RouterTier.optional(),
    action: RouterAction.optional(),
    risk: RouterRisk,
    outcome: RouterOutcome,
    /** A short code (`low_confidence`, `timeout`, ...), never free text. */
    reason: z.string().regex(/^[a-z_0-9]{1,40}$/).optional(),
    at: z.number().int().nonnegative(),
  })
  .strict();
export type RouterDecisionView = z.infer<typeof RouterDecisionView>;

/** What `get_router_settings` / `set_router_settings` answer. Only whether the OpenRouter key exists, never its value. */
export const RouterSettings = z
  .object({
    enabled: z.boolean(),
    keySet: z.boolean(),
    threshold: z.number().min(ROUTER_THRESHOLD_MIN).max(ROUTER_THRESHOLD_MAX),
    quickModel: quickModel,
    dailyCapUsd: z.number().min(0).max(ROUTER_CAP_MAX_USD),
    spentTodayUsd: z.number().min(0),
    decisions: z.array(RouterDecisionView).max(ROUTER_DECISIONS_MAX),
  })
  .strict();
export type RouterSettings = z.infer<typeof RouterSettings>;

/** Fields of `set_router_settings` (control only); each one optional, at least one is checked by the daemon. */
export const RouterSettingsPatch = {
  enabled: z.boolean().optional(),
  threshold: z.number().min(ROUTER_THRESHOLD_MIN).max(ROUTER_THRESHOLD_MAX).optional(),
  quickModel: quickModel.optional(),
  dailyCapUsd: z.number().min(0).max(ROUTER_CAP_MAX_USD).optional(),
};
