import { describe, expect, it, vi } from 'vitest';
import { ProbeError, probeApiEndpoint } from '../src/index';

const KEY = 'sk-test-SECRETKEY1234567890abcdef';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function fx(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return handler(String(url), init ?? {});
  });
  return { fn: fn as unknown as typeof fetch, calls };
}
const base = { baseUrl: 'https://api.openai.com/v1/', apiKey: KEY, provider: 'openai' };

describe('probeApiEndpoint', () => {
  it('lists the models with GET /models, Bearer key, no redirects', async () => {
    const f = fx(() => json({ data: [{ id: 'gpt-a' }, { id: 'gpt-b' }, { id: 'bad id!' }, { nope: 1 }] }));
    const r = await probeApiEndpoint({ ...base, model: 'gpt-b', fetch: f.fn });
    expect(r).toEqual({ ok: true, models: ['gpt-a', 'gpt-b'], modelKnown: true });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.url).toBe('https://api.openai.com/v1/models');
    expect(f.calls[0]!.init.redirect).toBe('error');
    expect((f.calls[0]!.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
  });

  it('modelKnown is false for a model not in the list or none chosen', async () => {
    const f = fx(() => json({ data: [{ id: 'a' }] }));
    expect((await probeApiEndpoint({ ...base, model: 'zzz', fetch: f.fn })).modelKnown).toBe(false);
    expect((await probeApiEndpoint({ ...base, fetch: f.fn })).modelKnown).toBe(false);
  });

  it('truncates the list to 200 but still finds a model beyond it', async () => {
    const data = Array.from({ length: 250 }, (_, i) => ({ id: `m${i}` }));
    const r = await probeApiEndpoint({ ...base, model: 'm240', fetch: fx(() => json({ data })).fn });
    expect(r.models).toHaveLength(200);
    expect(r.modelKnown).toBe(true);
  });

  it('OpenRouter: checks GET /key first (its model list is public) and reports tool support', async () => {
    const f = fx((url) =>
      url.endsWith('/key')
        ? json({ data: { label: 'x' } })
        : json({ data: [{ id: 'a/b', supported_parameters: ['tools', 'temperature'] }, { id: 'c/d', supported_parameters: ['temperature'] }] }),
    );
    const o = { baseUrl: 'https://openrouter.ai/api/v1', apiKey: KEY, provider: 'openrouter', fetch: f.fn };
    expect(await probeApiEndpoint({ ...o, model: 'a/b' })).toMatchObject({ modelKnown: true, toolsSupported: true });
    expect(await probeApiEndpoint({ ...o, model: 'c/d' })).toMatchObject({ toolsSupported: false });
    expect(f.calls.map((c) => c.url)).toEqual([
      'https://openrouter.ai/api/v1/key',
      'https://openrouter.ai/api/v1/models',
      'https://openrouter.ai/api/v1/key',
      'https://openrouter.ai/api/v1/models',
    ]);
  });

  it('OpenRouter with a refused key stops at /key', async () => {
    const f = fx(() => json({ error: { code: 401, message: `bad ${KEY}` } }, 401));
    await expect(probeApiEndpoint({ baseUrl: 'https://openrouter.ai/api/v1', apiKey: KEY, provider: 'openrouter', fetch: f.fn })).rejects.toMatchObject({
      detail: expect.stringContaining('chave da API recusada'),
    });
    expect(f.calls).toHaveLength(1);
  });

  it.each([
    [401, 'chave da API recusada'],
    [403, 'chave da API recusada'],
    [402, 'sem crédito'],
    [404, 'endereço não encontrado'],
    [429, 'limite de uso'],
    [500, 'indisponível'],
    [400, 'recusada pelo provedor'],
  ])('status %i becomes a fixed PT-BR error that never carries the body or the key', async (status, text) => {
    const f = fx(() => new Response(`oops ${KEY}`, { status }));
    const err = await probeApiEndpoint({ ...base, fetch: f.fn }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProbeError);
    expect((err as ProbeError).detail).toContain(text);
    expect(JSON.stringify([(err as Error).message, (err as ProbeError).detail])).not.toContain(KEY);
  });

  it('network failures and bad bodies', async () => {
    const logs: string[] = [];
    const log = (m: string, x?: Record<string, unknown>) => logs.push(m + JSON.stringify(x ?? {}));
    const down = fx(() => {
      throw new Error(`connect failed with ${KEY}`);
    });
    await expect(probeApiEndpoint({ ...base, fetch: down.fn, log })).rejects.toMatchObject({ detail: expect.stringContaining('não consegui falar') });
    expect(logs.join('\n')).not.toContain(KEY);
    await expect(probeApiEndpoint({ ...base, fetch: fx(() => new Response('<html>')).fn })).rejects.toMatchObject({ detail: 'resposta inesperada do provedor' });
    await expect(probeApiEndpoint({ ...base, fetch: fx(() => json({ models: [] })).fn })).rejects.toMatchObject({ detail: 'resposta inesperada do provedor' });
  });

  it('refuses a bad endpoint or a missing key before any request; a local endpoint runs without a key and sends no Authorization', async () => {
    const f = fx(() => json({ data: [] }));
    await expect(probeApiEndpoint({ ...base, baseUrl: 'http://example.com/v1', fetch: f.fn })).rejects.toMatchObject({ detail: expect.stringContaining('endereço inválido') });
    await expect(probeApiEndpoint({ ...base, apiKey: '', fetch: f.fn })).rejects.toMatchObject({ detail: expect.stringContaining('falta a chave') });
    expect(f.calls).toHaveLength(0);
    await probeApiEndpoint({ baseUrl: 'http://localhost:11434/v1', apiKey: '', provider: 'custom', fetch: f.fn });
    expect((f.calls[0]!.init.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it('keyOrigin: a key bound to another origin is refused before any request', async () => {
    const f = fx(() => json({ data: [] }));
    const o = { baseUrl: 'https://llm.example.com/v1', apiKey: KEY, provider: 'custom', fetch: f.fn };
    await expect(probeApiEndpoint({ ...o, keyOrigin: 'https://other.example.org' })).rejects.toMatchObject({ detail: expect.stringContaining('outro endereço') });
    expect(f.calls).toHaveLength(0);
    await probeApiEndpoint({ ...o, baseUrl: 'https://LLM.example.com/v2/', keyOrigin: 'https://llm.example.com' });
    expect(f.calls).toHaveLength(1);
  });

  it('sends the session header (opencode Go)', async () => {
    const f = fx(() => json({ data: [] }));
    await probeApiEndpoint({ ...base, sessionHeader: 'x-opencode-session', fetch: f.fn });
    expect((f.calls[0]!.init.headers as Record<string, string>)['x-opencode-session']).toMatch(/^[0-9a-f-]{36}$/);
  });
});
