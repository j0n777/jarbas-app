import { ApiBrainProvider, baseUrlOrigin, type BrainProvider, buildCompactSystemPrompt, compactTools, contextWindowForModel, isLocalBaseUrl, normalizeBaseUrl, ProbeError, probeApiEndpoint } from '@jarbas/brain';
import type { Store } from '@jarbas/core';
import {
  BRAIN_API_KEY_MAX,
  BRAIN_API_MODEL_RE,
  BRAIN_API_PROVIDER_IDS,
  BRAIN_API_PROVIDERS,
  BRAIN_URL_MAX,
  type BrainApiProviderId,
  BrainProfile,
  BrainProviderId,
  type BrainSettings,
  type BrainTestResult,
} from '@jarbas/protocol';
import type { FileConversationStore } from './brain-api-store';
import { createMcpToolBridge } from './brain-api-bridge';
import { composeBridges, createExternalToolBridge, type ExternalBridgeOptions } from './brain-api-external';
import { isCompactTool, readLocalContextWindow } from './brain-compact';
import type { BrainSetup, CreateBrainProvider } from './brain-host';

type Logger = (msg: string, extra?: Record<string, unknown>) => void;

export const KV_BRAIN_PROVIDER = 'brain_provider';
export const KV_BRAIN_API = 'brain_api';
/** Context window used for rotation when a Personalizado endpoint runs a model nobody knows (small local models). */
export const CUSTOM_UNKNOWN_CONTEXT_WINDOW = 32_000;
/** How long a start waits for the desktop to push a missing key (it sends them right after connecting). */
export const KEY_WAIT_MS = 5000;
/** Minimum time between two tests of the same provider. */
export const TEST_MIN_INTERVAL_MS = 2000;

export const MSG_NO_KEY = 'falta a chave da API: abra Menu → Capacidades → Cérebro';
export const MSG_NO_MODEL = 'escolha o modelo: abra Menu → Capacidades → Cérebro';
export const MSG_NO_URL = 'falta o endereço do provedor: abra Menu → Capacidades → Cérebro';
export const MSG_BAD_URL = 'endereço inválido: use https://, ou http:// só para o próprio computador';
export const MSG_BAD_MODEL = 'modelo inválido';
export const MSG_BAD_KEY = 'chave inválida: use só letras, números e símbolos, sem espaços';
export const MSG_TEST_TOO_SOON = 'aguarde um instante antes de testar de novo';
export const MSG_TEST_RUNNING = 'um teste já está rodando';
export const MSG_BAD_PROVIDER = 'configuração do cérebro inválida: escolha o cérebro em Menu → Capacidades → Cérebro';

const KEY_RE = /^[\x21-\x7e]+$/;

/**
 * An error whose message is a fixed PT-BR text safe to show (never a key, never a provider body). `code` is the short
 * word the audit keeps (`brain_start_failed`): never text.
 */
export class BrainConfigError extends Error {
  constructor(
    message: string,
    readonly code: string = 'config',
  ) {
    super(message);
  }
}

/** The fixed text for an API brain that cannot be used yet, by what is missing (the label is the preset's own name). */
const incompleteText = (what: 'model' | 'key' | 'url', label: string): string =>
  what === 'model'
    ? `escolha o modelo do ${label} antes de usar este cérebro`
    : what === 'key'
      ? `salve a chave do ${label} antes de usar este cérebro`
      : `informe o endereço do ${label} antes de usar este cérebro`;

/** The non-secret choices, kept in `kv` (a value that cannot be read reads as the default). */
export interface BrainConfigStore {
  provider(): BrainProviderId;
  /** False when the stored provider is neither empty nor a known id (corrupt/tampered): `provider()` then reads as claude, but no brain may start on that. */
  providerValid(): boolean;
  setProvider(p: BrainProviderId): void;
  apiModel(p: BrainApiProviderId): string;
  setApiModel(p: BrainApiProviderId, model: string): void;
  customUrl(): string;
  setCustomUrl(url: string): void;
  /** The profile the user chose for the API brain; undefined = never chosen (it follows the address). */
  profile(): BrainProfile | undefined;
  setProfile(profile: BrainProfile): void;
}

interface ApiConfig {
  models: Partial<Record<BrainApiProviderId, string>>;
  customUrl: string;
  profile?: BrainProfile;
}

export function kvBrainConfig(store: Store): BrainConfigStore {
  const get = (key: string): string | undefined => (store.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined)?.value;
  const set = (key: string, value: string) => {
    store.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  };
  const readApi = (): ApiConfig => {
    const out: ApiConfig = { models: {}, customUrl: '' };
    try {
      const raw = JSON.parse(get(KV_BRAIN_API) ?? '{}') as { models?: Record<string, unknown>; customUrl?: unknown; profile?: unknown };
      for (const id of BRAIN_API_PROVIDER_IDS) {
        const m = raw.models?.[id];
        if (typeof m === 'string' && BRAIN_API_MODEL_RE.test(m)) out.models[id] = m;
      }
      if (typeof raw.customUrl === 'string' && raw.customUrl.length <= BRAIN_URL_MAX) {
        try {
          if (raw.customUrl === '' || normalizeBaseUrl(raw.customUrl)) out.customUrl = raw.customUrl;
        } catch {
          // an unusable stored address reads as none
        }
      }
      const profile = BrainProfile.safeParse(raw.profile);
      if (profile.success) out.profile = profile.data;
    } catch {
      // unreadable: the defaults
    }
    return out;
  };
  const writeApi = (c: ApiConfig) => set(KV_BRAIN_API, JSON.stringify(c));
  return {
    provider: () => {
      const parsed = BrainProviderId.safeParse(get(KV_BRAIN_PROVIDER));
      return parsed.success ? parsed.data : 'claude';
    },
    providerValid: () => {
      const raw = get(KV_BRAIN_PROVIDER);
      return raw === undefined || raw === '' || BrainProviderId.safeParse(raw).success;
    },
    setProvider: (p) => set(KV_BRAIN_PROVIDER, p),
    apiModel: (p) => readApi().models[p] ?? '',
    setApiModel: (p, model) => {
      const c = readApi();
      if (model === '') delete c.models[p];
      else c.models[p] = model;
      writeApi(c);
    },
    customUrl: () => readApi().customUrl,
    setCustomUrl: (url) => {
      const c = readApi();
      c.customUrl = url;
      writeApi(c);
    },
    profile: () => readApi().profile,
    setProfile: (profile) => {
      const c = readApi();
      c.profile = profile;
      writeApi(c);
    },
  };
}

/**
 * The API keys, in memory only (the desktop's main process keeps the encrypted copy and pushes them at every connect). No
 * accessor outside `get`; nothing here is ever logged, serialized or returned to a client.
 */
export class BrainKeys {
  readonly #keys = new Map<BrainApiProviderId, string>();
  readonly #revs = new Map<BrainApiProviderId, number>();
  /** The origin a key was saved for (only the Personalizado key is bound: its address is user-chosen). */
  readonly #origins = new Map<BrainApiProviderId, string>();
  readonly #waiters = new Map<BrainApiProviderId, (() => void)[]>();

  /**
   * An empty value clears. `origin` binds the key to the address it was saved for (see boundOrigin). Returns whether anything
   * changed (the desktop re-sends every key at each connect).
   */
  set(provider: BrainApiProviderId, value: string, origin?: string): boolean {
    if (value.length > BRAIN_API_KEY_MAX || (value !== '' && !KEY_RE.test(value))) throw new BrainConfigError(MSG_BAD_KEY, 'bad_key');
    if ((this.#keys.get(provider) ?? '') === value && this.#origins.get(provider) === (value === '' ? undefined : origin)) return false;
    if (value === '') {
      this.#keys.delete(provider);
      this.#origins.delete(provider);
    } else {
      this.#keys.set(provider, value);
      if (origin === undefined) this.#origins.delete(provider);
      else this.#origins.set(provider, origin);
    }
    this.#revs.set(provider, (this.#revs.get(provider) ?? 0) + 1);
    if (value !== '') for (const w of this.#waiters.get(provider)?.splice(0) ?? []) w();
    return true;
  }

  get(provider: BrainApiProviderId): string | undefined {
    return this.#keys.get(provider);
  }

  has(provider: BrainApiProviderId): boolean {
    return this.#keys.has(provider);
  }

  /** The origin the key of `provider` is bound to; undefined for an unbound key. */
  boundOrigin(provider: BrainApiProviderId): string | undefined {
    return this.#origins.get(provider);
  }

  /** A counter that moves whenever the key of `provider` changes (never derived from the key). */
  rev(provider: BrainApiProviderId): number {
    return this.#revs.get(provider) ?? 0;
  }

  /** Resolves with the key as soon as it exists, or undefined after `ms`. */
  async waitFor(provider: BrainApiProviderId, ms: number): Promise<string | undefined> {
    const now = this.#keys.get(provider);
    if (now !== undefined || ms <= 0) return now;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const list = this.#waiters.get(provider) ?? [];
        const i = list.indexOf(done);
        if (i !== -1) list.splice(i, 1);
        resolve();
      }, ms);
      this.#waiters.set(provider, [...(this.#waiters.get(provider) ?? []), done]);
    });
    return this.#keys.get(provider);
  }

  toJSON(): undefined {
    return undefined;
  }
}

/** What the API brain needs from the daemon to use the user's Connections and the navegador: the approval and the taint. */
export type ExternalPort = Pick<ExternalBridgeOptions, 'approve' | 'taint' | 'riskRaised'>;

export interface BrainBackendsOptions {
  config: BrainConfigStore;
  keys: BrainKeys;
  /** The Claude side, exactly as the claude probe produced it. */
  claude: BrainSetup;
  /** Where the API brain keeps its conversation; swept (keeping the saved session) before each API start. */
  store: FileConversationStore;
  /** The brain's saved provider conversation id (for the sweep). */
  session(): string | undefined;
  fetch?: typeof fetch;
  log: Logger;
  keyWaitMs?: number;
  testMinIntervalMs?: number;
  now?: () => number;
}

/**
 * Which brain runs. The Claude CLI (today's behavior) or one OpenAI-compatible API chosen in Menu → Capacidades → Cérebro. There is
 * never a silent fallback: a missing key or model is a PT-BR error, and an unavailable Claude never disables the API brain.
 */
export class BrainBackends {
  readonly #o: BrainBackendsOptions;
  readonly #lastTest = new Map<BrainApiProviderId, number>();
  /** A probe is in flight (one at a time across all providers). */
  #probing = false;
  /** Set once by the server (it owns the confirmation requests and the turn's taint); without it the API brain has only `jarbas`. */
  #external: ExternalPort | undefined;
  /** The one-line notice of a repaired saved config (kept for the settings answer; the server also pushes it once). */
  #repairNotice: string | undefined;
  #repairPushed = false;
  /** Where the compact prompt gets the user's Alma (the server owns it); without it the compact prompt has no Alma. */
  #compactPrompt: (() => string) | undefined;
  /** The window a local server reported at `/props`, by backend string (only successes are kept: a failure is retried at the next start). */
  readonly #localWindows = new Map<string, number>();

  constructor(o: BrainBackendsOptions) {
    this.#o = o;
  }

  provider(): BrainProviderId {
    return this.#o.config.provider();
  }

  /** Lets the API brain load the user's Connections and the navegador (the Claude CLI does that by itself). */
  attachExternal(port: ExternalPort): void {
    this.#external = port;
  }

  /** The compact profile's prompt (with the Alma) comes from here: the server wires it once. */
  attachCompactPrompt(build: () => string): void {
    this.#compactPrompt = build;
  }

  /** The stored provider is corrupt (not empty, not a known id): nothing starts until the user chooses one. */
  providerInvalid(): boolean {
    return !this.#o.config.providerValid();
  }

  family(): 'claude' | 'api' {
    return this.provider() === 'claude' ? 'claude' : 'api';
  }

  /** The Claude setup (hand-off summarizer, card tool support, test-only marker). */
  claude(): BrainSetup {
    return this.#o.claude;
  }

  /** Why the brain cannot run now: only the Claude side can be unavailable. */
  unavailable(): string | undefined {
    if (this.providerInvalid()) return MSG_BAD_PROVIDER;
    if (this.family() === 'api') return undefined;
    const c = this.#o.claude;
    return 'unavailable' in c ? c.unavailable : undefined;
  }

  settings(): BrainSettings {
    const { config, keys } = this.#o;
    return {
      ...(this.#repairNotice !== undefined ? { repaired: this.#repairNotice } : {}),
      provider: config.provider(),
      apis: BRAIN_API_PROVIDER_IDS.map((provider) => ({ provider, model: config.apiModel(provider), keySet: keys.has(provider) })),
      customUrl: config.customUrl(),
      profile: this.#profile(),
      profileAuto: config.profile() === undefined,
      ...(config.providerValid() ? {} : { providerInvalid: true as const }),
    };
  }

  /**
   * A string that changes whenever a running brain must be replaced: another provider, model, address or key. A change in
   * the Claude model is not here (BrainHost already compares `model()`).
   */
  backend(): string {
    if (this.providerInvalid()) return 'invalid';
    const p = this.provider();
    if (p === 'claude') return 'claude';
    // `compact` is appended only for the compact profile: every other backend string stays what it always was
    return ['api', p, this.#o.config.apiModel(p), this.#baseUrl(p), this.#o.keys.rev(p), ...(this.#profile() === 'compact' ? ['compact'] : [])].join(':');
  }

  /**
   * The profile the API brain runs with: `compact` (short prompt and tool list) only for a local address, where the model is
   * small and the prompt is paid for in seconds; the user's choice of `full` turns it off. Claude and every remote
   * provider are always `full`, whatever was chosen.
   */
  #profile(): BrainProfile {
    const p = this.provider();
    if (p === 'claude' || this.providerInvalid()) return 'full';
    let local = false;
    try {
      local = isLocalBaseUrl(this.#baseUrl(p));
    } catch {
      // an unusable address is not local
    }
    return local && this.#o.config.profile() !== 'full' ? 'compact' : 'full';
  }

  setProfile(profile: BrainProfile): void {
    this.#o.config.setProfile(profile);
  }

  /**
   * Window for the rotation. A local server's own window (read from `/props` when its brain started) wins; otherwise a
   * Personalizado endpoint with a model nobody knows is assumed small. Synchronous: the cache is warmed in #createApi.
   */
  contextWindowFor(model: string | undefined): number {
    if (!this.providerInvalid() && this.provider() !== 'claude') {
      const learned = this.#localWindows.get(this.backend());
      if (learned !== undefined) return learned;
    }
    return contextWindowForModel(model, this.provider() === 'custom' ? CUSTOM_UNKNOWN_CONTEXT_WINDOW : undefined);
  }

  /** Deletes every stored API conversation (the saved session id was dropped: delete, reset, a failed resume). */
  sweepConversations(): void {
    this.#o.store.sweep();
  }

  /** What keeps `p` from being the active brain given this model and address; undefined = complete. The key is checked only when asked (see repairOnStart). */
  #missing(p: BrainApiProviderId, model: string, baseUrl: string, checkKey: boolean): { what: 'model' | 'key' | 'url'; code: string } | undefined {
    if (baseUrl === '') return { what: 'url', code: 'no_url' };
    if (model === '') return { what: 'model', code: 'no_model' };
    if (checkKey && this.#keyFor(p, baseUrl) === undefined) {
      let local = false;
      try {
        local = isLocalBaseUrl(baseUrl);
      } catch {
        // an unusable address is not local
      }
      if (!local) return { what: 'key', code: 'no_key' };
    }
    return undefined;
  }

  /**
   * Throws (fixed PT-BR text) when this `set_brain_settings` patch would leave an API provider active without a model, an
   * address or a saved key. Checked before anything is written. Only a patch that picks an API provider, or changes the model
   * or address of the active one, is judged: an already-broken config can always be left (switch to Claude).
   */
  assertActivatable(patch: { provider?: BrainProviderId; apiModel?: { provider: BrainApiProviderId; model: string }; customUrl?: string }): void {
    const target = patch.provider ?? this.provider();
    if (target === 'claude') return;
    const touchesActive = patch.provider !== undefined || (patch.apiModel !== undefined && patch.apiModel.provider === target) || (patch.customUrl !== undefined && target === 'custom');
    if (!touchesActive) return;
    const model = patch.apiModel !== undefined && patch.apiModel.provider === target ? patch.apiModel.model : this.#o.config.apiModel(target);
    const baseUrl = BRAIN_API_PROVIDERS[target].baseUrl ?? (patch.customUrl ?? this.#o.config.customUrl());
    const miss = this.#missing(target, model, baseUrl, true);
    if (miss) throw new BrainConfigError(incompleteText(miss.what, BRAIN_API_PROVIDERS[target].label), miss.code);
  }

  /**
   * At daemon start: a saved active API provider with no model (or, for Personalizado, no address) is an invalid config the
   * old screen could save. It is put back on Claude ONCE (the conversation file of the API is swept) and described in one
   * line; this repairs a bad saved config, it is never a fallback while the brain is in use. The key is NOT judged here: the
   * desktop pushes the keys only after it connects, so at start a missing key is normal. Returns the audit detail.
   */
  repairOnStart(): { from: BrainApiProviderId; missing: 'model' | 'url' } | undefined {
    if (this.providerInvalid()) return undefined;
    const p = this.provider();
    if (p === 'claude') return undefined;
    const miss = this.#missing(p, this.#o.config.apiModel(p), this.#baseUrl(p), false);
    if (miss === undefined || miss.what === 'key') return undefined;
    this.setProvider('claude');
    const label = BRAIN_API_PROVIDERS[p].label;
    this.#repairNotice = `O cérebro voltou para o Claude: faltava ${miss.what === 'model' ? 'o modelo' : 'o endereço'} do ${label}`;
    return { from: p, missing: miss.what };
  }

  /** The repair notice, once (for the push to the first control client); the settings answer keeps carrying it. */
  takeRepairPush(): string | undefined {
    if (this.#repairNotice === undefined || this.#repairPushed) return undefined;
    this.#repairPushed = true;
    return this.#repairNotice;
  }

  // ---- changes (the server audits them) ----

  /**
   * Switching from an API provider to Claude deletes the API conversation file now (private text nothing will resume): the
   * saved session id stays, as Claude resumes from it.
   */
  setProvider(p: BrainProviderId): void {
    const was = this.family();
    this.#o.config.setProvider(p);
    if (this.#repairNotice !== undefined && this.#repairPushed) this.#repairNotice = undefined;
    if (was === 'api' && p === 'claude') this.#o.store.sweep();
  }

  setApiModel(p: BrainApiProviderId, model: string): void {
    if (model !== '' && !BRAIN_API_MODEL_RE.test(model)) throw new BrainConfigError(MSG_BAD_MODEL);
    this.#o.config.setApiModel(p, model);
  }

  /** Returns whether the Personalizado key was dropped because the address moved to another origin (the server audits it). */
  setCustomUrl(url: string): boolean {
    if (url !== '') {
      if (url.length > BRAIN_URL_MAX) throw new BrainConfigError(MSG_BAD_URL);
      try {
        normalizeBaseUrl(url);
      } catch {
        throw new BrainConfigError(MSG_BAD_URL);
      }
    }
    this.#o.config.setCustomUrl(url);
    if (this.#o.keys.has('custom') && this.#o.keys.boundOrigin('custom') !== baseUrlOrigin(url)) {
      this.#o.keys.set('custom', '');
      return true;
    }
    return false;
  }

  /** Whether the key changed. The Personalizado key is bound to the origin of the address it is saved for. */
  setKey(p: BrainApiProviderId, value: string): boolean {
    if (p !== 'custom' || value === '') return this.#o.keys.set(p, value);
    const origin = baseUrlOrigin(this.#o.config.customUrl());
    if (origin === undefined) throw new BrainConfigError(MSG_NO_URL);
    return this.#o.keys.set(p, value, origin);
  }

  /** The key to send to `baseUrl`: a Personalizado key only goes to the origin it was bound to, never anywhere else. */
  #keyFor(p: BrainApiProviderId, baseUrl: string): string | undefined {
    const key = this.#o.keys.get(p);
    if (key === undefined || p !== 'custom') return key;
    const bound = this.#o.keys.boundOrigin(p);
    return bound !== undefined && bound === baseUrlOrigin(baseUrl) ? key : undefined;
  }

  // ---- starting a brain ----

  /** The factory the BrainHost uses: the provider chosen NOW. */
  readonly createProvider = async (cfg: Parameters<CreateBrainProvider>[0]): Promise<BrainProvider> => {
    if (this.providerInvalid()) throw new BrainConfigError(MSG_BAD_PROVIDER, 'bad_provider');
    const p = this.provider();
    if (p === 'claude') {
      const c = this.#o.claude;
      if (!('createProvider' in c)) throw new Error(`cérebro indisponível: ${c.unavailable}`);
      return c.createProvider(cfg);
    }
    return this.#createApi(p, cfg);
  };

  async #createApi(p: BrainApiProviderId, cfg: Parameters<CreateBrainProvider>[0]): Promise<BrainProvider> {
    const { config, keys, store, fetch, log } = this.#o;
    const preset = BRAIN_API_PROVIDERS[p];
    const baseUrl = this.#baseUrl(p);
    if (baseUrl === '') throw new BrainConfigError(MSG_NO_URL, 'no_url');
    const model = config.apiModel(p);
    if (model === '') throw new BrainConfigError(MSG_NO_MODEL, 'no_model');
    let apiKey = this.#keyFor(p, baseUrl);
    if (apiKey === undefined && !isLocalBaseUrl(baseUrl)) {
      // the desktop pushes the keys right after it connects: a text that comes first waits a moment for it
      await keys.waitFor(p, this.#o.keyWaitMs ?? KEY_WAIT_MS);
      apiKey = this.#keyFor(p, baseUrl);
      if (apiKey === undefined) throw new BrainConfigError(MSG_NO_KEY, 'no_key');
    }
    store.sweep(this.#o.session());
    const compact = this.#profile() === 'compact';
    if (isLocalBaseUrl(baseUrl)) {
      // a local server knows its real window: ask it once per backend, bounded to 1.5 s, before the first turn
      const key = this.backend();
      if (!this.#localWindows.has(key)) {
        const n = await readLocalContextWindow(baseUrl, fetch);
        if (n !== undefined) this.#localWindows.set(key, n);
      }
    }
    const jarbasTools = createMcpToolBridge({ mcpConfigPath: cfg.mcpConfigPath, log });
    const external = this.#external;
    // compact: a short list of read-only tools and no external/navegador bridge at all
    const tools = compact
      ? compactTools(jarbasTools, isCompactTool)
      : external && cfg.external
        ? composeBridges(jarbasTools, createExternalToolBridge({ mcpConfigPath: cfg.mcpConfigPath, allowedTools: cfg.external.allowedTools, approve: external.approve, taint: external.taint, ...(external.riskRaised ? { riskRaised: external.riskRaised } : {}), log }), log)
        : jarbasTools;
    return new ApiBrainProvider({
      baseUrl,
      apiKey: apiKey ?? '',
      ...(p === 'custom' && apiKey !== undefined ? { keyOrigin: baseUrlOrigin(baseUrl) ?? '' } : {}),
      model,
      systemPrompt: compact ? (this.#compactPrompt ? this.#compactPrompt() : buildCompactSystemPrompt()) : cfg.systemPrompt,
      tools,
      store,
      log,
      ...(fetch ? { fetch } : {}),
      ...(preset.sessionHeader ? { sessionHeader: preset.sessionHeader } : {}),
    });
  }

  #baseUrl(p: BrainApiProviderId): string {
    return BRAIN_API_PROVIDERS[p].baseUrl ?? this.#o.config.customUrl();
  }

  // ---- Testar ----

  /** Free check of the provider (see probeApiEndpoint); one at a time across all providers, and a provider not more than every 2 s. */
  async test(p: BrainApiProviderId): Promise<BrainTestResult> {
    if (this.#probing) throw new BrainConfigError(MSG_TEST_RUNNING, 'busy');
    const now = (this.#o.now ?? Date.now)();
    const last = this.#lastTest.get(p);
    if (last !== undefined && now - last < (this.#o.testMinIntervalMs ?? TEST_MIN_INTERVAL_MS)) throw new BrainConfigError(MSG_TEST_TOO_SOON);
    this.#lastTest.set(p, now);
    const baseUrl = this.#baseUrl(p);
    if (baseUrl === '') throw new BrainConfigError(MSG_NO_URL);
    const model = this.#o.config.apiModel(p);
    const preset = BRAIN_API_PROVIDERS[p];
    const apiKey = this.#keyFor(p, baseUrl);
    this.#probing = true;
    try {
      const r = await probeApiEndpoint({
        baseUrl,
        apiKey: apiKey ?? '',
        ...(p === 'custom' && apiKey !== undefined ? { keyOrigin: baseUrlOrigin(baseUrl) ?? '' } : {}),
        provider: p,
        ...(model !== '' ? { model } : {}),
        ...(this.#o.fetch ? { fetch: this.#o.fetch } : {}),
        ...(preset.sessionHeader ? { sessionHeader: preset.sessionHeader } : {}),
        log: this.#o.log,
      });
      // the provider answers but no model is chosen: reachable, not usable yet (the screen offers one from the list)
      return model === '' ? { ...r, needsModel: true } : r;
    } catch (err) {
      if (err instanceof ProbeError) throw new BrainConfigError(err.detail, 'probe');
      this.#o.log('brain(api): unexpected probe failure');
      throw new BrainConfigError('não consegui testar o provedor');
    } finally {
      this.#probing = false;
    }
  }
}
