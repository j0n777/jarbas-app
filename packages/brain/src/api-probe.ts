import { randomUUID } from 'node:crypto';
import { redact } from '@jarbas/core';
import { baseUrlOrigin, isLocalBaseUrl, normalizeBaseUrl } from './api-provider';

/** A failed probe: `detail` is a FIXED PT-BR text (provider bodies never reach it). */
export class ProbeError extends Error {
  constructor(readonly detail: string) {
    super(detail);
    this.name = 'ProbeError';
  }
}

export interface ProbeOptions {
  baseUrl: string;
  /** Secret: only in the Authorization header; never in a result, an error or a log line. Empty only for a local endpoint. */
  apiKey: string;
  /** The origin the key was saved for; when set and `baseUrl` is another origin the probe refuses (the key is never sent elsewhere). */
  keyOrigin?: string;
  /** `openrouter` also checks the key itself (its model list is public). */
  provider: string;
  /** The model the user chose: `modelKnown` says whether the list has it. */
  model?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Same header the brain sends (opencode Go requires it on every request). */
  sessionHeader?: string;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export interface ProbeResult {
  ok: true;
  models: string[];
  modelKnown: boolean;
  /** Only when the provider says which parameters each model supports (OpenRouter) and the chosen model is listed. */
  toolsSupported?: boolean;
}

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,99}$/;
const MAX_MODELS = 200;
const MAX_BODY = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function statusDetail(status: number): string {
  if (status === 401 || status === 403) return 'chave da API recusada: confira a chave em Menu → Capacidades → Cérebro';
  if (status === 402) return 'sem crédito na conta do provedor';
  if (status === 404) return 'endereço não encontrado no provedor: confira o endereço';
  if (status === 429) return 'limite de uso do provedor atingido; tente mais tarde';
  return status >= 500 ? 'provedor indisponível; tente de novo em instantes' : 'requisição recusada pelo provedor';
}

function scrub(text: string, key: string): string {
  const noKey = key.length > 0 ? text.split(key).join('[REDACTED]') : text;
  return redact(noKey).slice(0, 500);
}

/**
 * Tests a provider without spending anything: `GET <base>/models` (which also validates the key on OpenAI, Gemini and
 * opencode). OpenRouter lists its models without a key, so it first calls `GET <base>/key` (documented at
 * https://openrouter.ai/docs/api-reference/api-keys/get-current-key; 401 for an invalid key). Redirects are refused, so the
 * key never reaches another host. Throws ProbeError.
 */
export async function probeApiEndpoint(o: ProbeOptions): Promise<ProbeResult> {
  let base: string;
  try {
    base = normalizeBaseUrl(o.baseUrl);
  } catch {
    throw new ProbeError('endereço inválido: use https://, ou http:// só para o próprio computador');
  }
  if (o.keyOrigin !== undefined && o.apiKey.length > 0 && baseUrlOrigin(o.baseUrl) !== o.keyOrigin) throw new ProbeError('a chave foi guardada para outro endereço: informe a chave de novo');
  if (o.apiKey.length === 0 && !isLocalBaseUrl(o.baseUrl)) throw new ProbeError('falta a chave da API: abra Menu → Capacidades → Cérebro');
  const fetchFn = o.fetch ?? fetch;
  const log = o.log ?? (() => {});
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (o.apiKey.length > 0) headers.Authorization = `Bearer ${o.apiKey}`;
  if (o.sessionHeader !== undefined) headers[o.sessionHeader] = randomUUID();

  const get = async (path: string): Promise<unknown> => {
    let res: Response;
    try {
      res = await fetchFn(`${base}${path}`, { method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(o.timeoutMs ?? DEFAULT_TIMEOUT_MS) });
    } catch (err) {
      log('brain(api): teste falhou na rede', { error: scrub(String(err), o.apiKey) });
      throw new ProbeError('não consegui falar com o provedor: confira o endereço e a internet');
    }
    if (!res.ok) {
      log('brain(api): teste recusado', { status: res.status });
      throw new ProbeError(statusDetail(res.status));
    }
    try {
      const text = await res.text();
      if (text.length > MAX_BODY) throw new Error('too large');
      return JSON.parse(text);
    } catch {
      throw new ProbeError('resposta inesperada do provedor');
    }
  };

  if (o.provider === 'openrouter') await get('/key');
  const body = await get('/models');
  const data = isObj(body) && Array.isArray(body.data) ? body.data : undefined;
  if (data === undefined) throw new ProbeError('resposta inesperada do provedor');
  const entries: { id: string; tools: boolean | undefined }[] = [];
  for (const item of data) {
    if (!isObj(item) || typeof item.id !== 'string' || !MODEL.test(item.id)) continue;
    const sp = item.supported_parameters;
    entries.push({ id: item.id, tools: Array.isArray(sp) ? sp.includes('tools') : undefined });
  }
  const chosen = o.model === undefined || o.model === '' ? undefined : entries.find((e) => e.id === o.model);
  return {
    ok: true,
    models: entries.slice(0, MAX_MODELS).map((e) => e.id),
    modelKnown: chosen !== undefined,
    ...(chosen?.tools !== undefined ? { toolsSupported: chosen.tools } : {}),
  };
}
