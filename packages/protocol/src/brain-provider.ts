import { z } from 'zod';

/**
 * Which brain Jarbas thinks with: the Claude CLI (the user's subscription) or an OpenAI-compatible API. The API key is
 * write-only (`brain_set_key`): no shape in this file can carry one back.
 */
export const BrainProviderId = z.enum(['claude', 'openrouter', 'openai', 'gemini', 'opencode-zen', 'opencode-go', 'custom']);
export type BrainProviderId = z.infer<typeof BrainProviderId>;

export const BrainApiProviderId = z.enum(['openrouter', 'openai', 'gemini', 'opencode-zen', 'opencode-go', 'custom']);
export type BrainApiProviderId = z.infer<typeof BrainApiProviderId>;
export const BRAIN_API_PROVIDER_IDS: readonly BrainApiProviderId[] = BrainApiProviderId.options;

export interface BrainApiPreset {
  label: string;
  /** Fixed endpoint; `null` for `custom` (the user types it). */
  baseUrl: string | null;
  /** Header that must carry the stable conversation id (opencode Go). */
  sessionHeader?: string;
}

export const BRAIN_API_PROVIDERS: Readonly<Record<BrainApiProviderId, BrainApiPreset>> = {
  openrouter: { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1' },
  openai: { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
  gemini: { label: 'Gemini (API)', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  'opencode-zen': { label: 'opencode Zen', baseUrl: 'https://opencode.ai/inference/openai/v1' },
  'opencode-go': { label: 'opencode Go', baseUrl: 'https://opencode.ai/inference/go/openai/v1', sessionHeader: 'x-opencode-session' },
  custom: { label: 'Personalizado', baseUrl: null },
};

/** Longest API key accepted (write-only). */
export const BRAIN_API_KEY_MAX = 512;
/** A model id as the providers publish them (same rule the API provider enforces). */
export const BRAIN_API_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,99}$/;
export const BRAIN_API_MODELS_MAX = 200;
export const BRAIN_URL_MAX = 2048;
/** Keys are printable ASCII without spaces (no control characters, no padding). Empty clears. */
const KEY_RE = /^[\x21-\x7e]*$/;

const modelId = z.string().max(100).refine((m) => m === '' || BRAIN_API_MODEL_RE.test(m), { message: 'modelo inválido' });

/** How much the API brain is told: `compact` (short prompt and tool list, for small local models) or `full` (everything). */
export const BrainProfile = z.enum(['compact', 'full']);
export type BrainProfile = z.infer<typeof BrainProfile>;

export const BrainApiSetting = z
  .object({ provider: BrainApiProviderId, model: modelId, keySet: z.boolean() })
  .strict();
export type BrainApiSetting = z.infer<typeof BrainApiSetting>;

/** What `get_brain_settings` answers. Only whether a key exists, never its value. */
export const BrainSettings = z
  .object({
    provider: BrainProviderId,
    apis: z.array(BrainApiSetting).max(BRAIN_API_PROVIDER_IDS.length),
    customUrl: z.string().max(BRAIN_URL_MAX),
    /** The profile the API brain runs with now (compact only ever applies to a local address). */
    profile: BrainProfile.optional(),
    /** True while the profile was never chosen: it follows the address (compact for a local one). */
    profileAuto: z.boolean().optional(),
    /** Present (true) only when the stored provider is corrupt: `provider` then reads claude, but no brain starts until one is chosen. */
    providerInvalid: z.literal(true).optional(),
    /** A fixed one-line PT-BR notice: the daemon put an incomplete saved API brain back on Claude at start ("brain_config_repaired"). */
    repaired: z.string().max(200).optional(),
  })
  .strict();
export type BrainSettings = z.infer<typeof BrainSettings>;

/** What `brain_test` answers on success; a failure is an error_response with a fixed PT-BR text. */
export const BrainTestResult = z
  .object({
    ok: z.literal(true),
    models: z.array(z.string().max(100)).max(BRAIN_API_MODELS_MAX),
    modelKnown: z.boolean(),
    toolsSupported: z.boolean().optional(),
    /** True when the provider answered but no model is chosen for it: the connection works, the brain still cannot be used. */
    needsModel: z.literal(true).optional(),
  })
  .strict();
export type BrainTestResult = z.infer<typeof BrainTestResult>;

/** Fields of the client messages (control only); at least one of provider/apiModel/customUrl is checked by the daemon. */
export const BrainApiModelPatch = z.object({ provider: BrainApiProviderId, model: modelId }).strict();
export const BrainCustomUrlField = z.string().max(BRAIN_URL_MAX);
export const BrainApiKeyField = z.string().max(BRAIN_API_KEY_MAX).regex(KEY_RE);
