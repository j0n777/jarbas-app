import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ApiBrainProvider, type BrainProvider } from '@jarbas/brain';
import { Store } from '@jarbas/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileConversationStore } from '../src/brain-api-store';
import {
  BrainBackends,
  BrainConfigError,
  BrainKeys,
  CUSTOM_UNKNOWN_CONTEXT_WINDOW,
  kvBrainConfig,
  KV_BRAIN_API,
  MSG_BAD_KEY,
  MSG_BAD_PROVIDER,
  MSG_NO_KEY,
  MSG_NO_MODEL,
  MSG_NO_URL,
  MSG_TEST_RUNNING,
  MSG_TEST_TOO_SOON,
} from '../src/brain-backend';
import type { BrainSetup } from '../src/brain-host';
import { FakeBrain } from './helpers/fake-brain';

const KEY = 'sk-test-SECRETKEY1234567890abcdef';
const SID = '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d';
const OTHER = '1f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function setup(opts: { claude?: BrainSetup; keyWaitMs?: number; fetch?: typeof fetch; now?: () => number; session?: () => string | undefined } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-backend-'));
  dirs.push(dir);
  const store = Store.open(':memory:');
  const config = kvBrainConfig(store);
  const keys = new BrainKeys();
  const created: unknown[] = [];
  const claude: BrainSetup = opts.claude ?? {
    createProvider: (cfg) => {
      created.push(cfg);
      return new FakeBrain(cfg);
    },
  };
  const files = new FileConversationStore(path.join(dir, 'api'), () => {});
  const logs: string[] = [];
  const b = new BrainBackends({
    config,
    keys,
    claude,
    store: files,
    session: opts.session ?? (() => SID),
    log: (m, x) => logs.push(m + JSON.stringify(x ?? {})),
    keyWaitMs: opts.keyWaitMs ?? 20,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });
  const cfg = { workDir: dir, mcpConfigPath: path.join(dir, 'mcp.json'), systemPrompt: 'Você é o Jarbas.' };
  return { b, config, keys, created, files, dir, store, logs, cfg };
}

describe('kvBrainConfig', () => {
  it('defaults to claude with no models, and round-trips every choice', () => {
    const { config } = setup();
    expect(config.provider()).toBe('claude');
    expect(config.apiModel('openai')).toBe('');
    expect(config.customUrl()).toBe('');
    config.setProvider('openrouter');
    config.setApiModel('openrouter', 'a/b:free');
    config.setApiModel('openai', 'gpt-x');
    config.setCustomUrl('http://localhost:11434/v1');
    expect(config.provider()).toBe('openrouter');
    expect(config.apiModel('openrouter')).toBe('a/b:free');
    expect(config.apiModel('openai')).toBe('gpt-x');
    expect(config.customUrl()).toBe('http://localhost:11434/v1');
    config.setApiModel('openai', '');
    expect(config.apiModel('openai')).toBe('');
  });

  it('unreadable or tampered values read as the defaults', () => {
    const { config, store } = setup();
    const put = (k: string, v: string) => store.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v);
    put('brain_provider', 'gpt-5');
    expect(config.provider()).toBe('claude');
    put(KV_BRAIN_API, '{nope');
    expect(config.apiModel('openai')).toBe('');
    put(KV_BRAIN_API, JSON.stringify({ models: { openai: '--rm -rf', openrouter: 'ok/model' }, customUrl: 'http://evil.example/v1' }));
    expect(config.apiModel('openai')).toBe('');
    expect(config.apiModel('openrouter')).toBe('ok/model');
    expect(config.customUrl()).toBe('');
  });
});

describe('invalid stored provider', () => {
  const put = (store: Store, v: string) => store.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('brain_provider', v);

  it('a corrupt non-empty value never silently becomes Claude: fixed error, no brain starts, settings say so', async () => {
    const s = setup();
    put(s.store, 'gpt-5');
    expect(s.b.providerInvalid()).toBe(true);
    expect(s.b.unavailable()).toBe(MSG_BAD_PROVIDER);
    expect(s.b.backend()).toBe('invalid');
    expect(s.b.settings().providerInvalid).toBe(true);
    await expect(s.b.createProvider(s.cfg)).rejects.toThrow(MSG_BAD_PROVIDER);
    expect(s.created).toHaveLength(0);
    // the user chooses one: back to normal
    s.b.setProvider('claude');
    expect(s.b.providerInvalid()).toBe(false);
    expect(s.b.unavailable()).toBeUndefined();
    expect(s.b.settings().providerInvalid).toBeUndefined();
    expect(await s.b.createProvider(s.cfg)).toBeInstanceOf(FakeBrain);
  });

  it('missing or empty still means the Claude default', async () => {
    const s = setup();
    expect(s.b.providerInvalid()).toBe(false);
    put(s.store, '');
    expect(s.b.providerInvalid()).toBe(false);
    expect(s.b.unavailable()).toBeUndefined();
    expect(await s.b.createProvider(s.cfg)).toBeInstanceOf(FakeBrain);
  });
});

describe('Personalizado key bound to its origin', () => {
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
  const A = 'https://llm.example.com/v1';

  it('changing the address to another origin drops the key (rev moves, keySet false); the same origin keeps it', () => {
    const s = setup();
    s.b.setCustomUrl(A);
    expect(s.b.setKey('custom', KEY)).toBe(true);
    expect(s.b.settings().apis.find((a) => a.provider === 'custom')!.keySet).toBe(true);
    s.b.setProvider('custom');
    const before = s.b.backend();
    expect(s.b.setCustomUrl('https://LLM.example.com/other/path')).toBe(false);
    expect(s.keys.has('custom')).toBe(true);
    expect(s.b.setCustomUrl('https://evil.example.org/v1')).toBe(true);
    expect(s.keys.has('custom')).toBe(false);
    expect(s.b.settings().apis.find((a) => a.provider === 'custom')!.keySet).toBe(false);
    expect(s.b.backend()).not.toBe(before);
    expect(s.b.setCustomUrl(A)).toBe(false); // going back does not resurrect it
    expect(s.keys.has('custom')).toBe(false);
  });

  it('the key is never sent to another origin: not by a start, not by a test, even if the address moved behind the backend', async () => {
    const calls: { url: string; auth?: string }[] = [];
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), auth: (init?.headers as Record<string, string>).Authorization });
      return json({ data: [{ id: 'm' }] });
    }) as unknown as typeof globalThis.fetch;
    let now = 0;
    const s = setup({ fetch, keyWaitMs: 5, now: () => now });
    s.b.setProvider('custom');
    s.b.setApiModel('custom', 'm');
    s.b.setCustomUrl(A);
    s.b.setKey('custom', KEY);
    // the address is changed behind the backend (a tampered/migrated config): the binding still refuses
    s.config.setCustomUrl('https://evil.example.org/v1');
    expect(s.keys.has('custom')).toBe(true);
    await expect(s.b.createProvider(s.cfg)).rejects.toThrow(MSG_NO_KEY);
    await expect(s.b.test('custom')).rejects.toThrow('falta a chave da API');
    expect(calls).toEqual([]);
    now += 5000;
    // back at the bound origin it works, with the key
    s.config.setCustomUrl(A);
    expect(await s.b.createProvider(s.cfg)).toBeInstanceOf(ApiBrainProvider);
    expect(await s.b.test('custom')).toMatchObject({ ok: true });
    expect(calls).toEqual([{ url: 'https://llm.example.com/v1/models', auth: 'Bearer ' + KEY }]);
  });

  it('a key cannot be saved without an address; clearing needs none', () => {
    const s = setup();
    expect(() => s.b.setKey('custom', KEY)).toThrow(MSG_NO_URL);
    expect(s.keys.has('custom')).toBe(false);
    expect(s.b.setKey('custom', '')).toBe(false);
  });

  it('other providers keep their keys when the Personalizado address changes', () => {
    const s = setup();
    s.b.setKey('openai', KEY);
    s.b.setCustomUrl(A);
    s.b.setKey('custom', KEY);
    s.b.setCustomUrl('https://evil.example.org/v1');
    expect(s.keys.has('openai')).toBe(true);
  });

  it('a private literal IP is refused as an address', () => {
    const s = setup();
    for (const u of ['https://169.254.169.254/v1', 'https://10.0.0.1', 'https://[::ffff:127.0.0.1]/v1']) expect(() => s.b.setCustomUrl(u), u).toThrow(BrainConfigError);
    expect(s.config.customUrl()).toBe('');
  });
});

describe('BrainKeys', () => {
  it('stores in memory, reports changes, never serializes', () => {
    const k = new BrainKeys();
    expect(k.set('openai', KEY)).toBe(true);
    expect(k.set('openai', KEY)).toBe(false);
    expect(k.has('openai')).toBe(true);
    expect(k.has('openrouter')).toBe(false);
    expect(JSON.stringify({ k })).not.toContain(KEY);
    expect(JSON.stringify(k)).toBeUndefined();
    expect(String(Object.values(k))).not.toContain(KEY);
    expect(k.set('openai', '')).toBe(true);
    expect(k.has('openai')).toBe(false);
  });

  it('rev moves on every change and never carries the key', () => {
    const k = new BrainKeys();
    const r0 = k.rev('openai');
    k.set('openai', KEY);
    const r1 = k.rev('openai');
    k.set('openai', KEY);
    expect(k.rev('openai')).toBe(r1);
    k.set('openai', `${KEY}2`);
    expect(k.rev('openai')).toBeGreaterThan(r1);
    expect(r1).toBeGreaterThan(r0);
    expect(String(k.rev('openai'))).not.toContain(KEY);
  });

  it('refuses a key with spaces, control characters or too long, without echoing it', () => {
    const k = new BrainKeys();
    for (const bad of [' sk-1', 'sk 1', 'sk-1\n', 'x'.repeat(513)]) {
      expect(() => k.set('openai', bad), bad).toThrow(MSG_BAD_KEY);
    }
    expect(k.has('openai')).toBe(false);
  });

  it('waitFor resolves as soon as the key arrives, or undefined on timeout', async () => {
    const k = new BrainKeys();
    expect(await k.waitFor('openai', 10)).toBeUndefined();
    const pending = k.waitFor('openai', 1000);
    setTimeout(() => k.set('openai', KEY), 10);
    expect(await pending).toBe(KEY);
    expect(await k.waitFor('openai', 0)).toBe(KEY);
  });
});

describe('BrainBackends', () => {
  it('claude by default: delegates to the claude setup and is unavailable only for the Claude reason', async () => {
    const s = setup();
    expect(s.b.family()).toBe('claude');
    expect(s.b.backend()).toBe('claude');
    expect(s.b.unavailable()).toBeUndefined();
    const p = await s.b.createProvider(s.cfg);
    expect(p).toBeInstanceOf(FakeBrain);
    expect(s.created).toHaveLength(1);

    const down = setup({ claude: { unavailable: 'claude não encontrado' } });
    expect(down.b.unavailable()).toBe('claude não encontrado');
    await expect(down.b.createProvider(down.cfg)).rejects.toThrow('cérebro indisponível: claude não encontrado');
    // an unavailable Claude never disables an API brain
    down.config.setProvider('custom');
    expect(down.b.unavailable()).toBeUndefined();
  });

  it('settings say only whether a key is set', () => {
    const s = setup();
    s.config.setApiModel('openai', 'gpt-x');
    s.keys.set('openai', KEY);
    const st = s.b.settings();
    expect(st.provider).toBe('claude');
    expect(st.apis).toHaveLength(6);
    expect(st.apis.find((a) => a.provider === 'openai')).toEqual({ provider: 'openai', model: 'gpt-x', keySet: true });
    expect(st.apis.find((a) => a.provider === 'gemini')).toEqual({ provider: 'gemini', model: '', keySet: false });
    expect(JSON.stringify(st)).not.toContain(KEY);
    expect(JSON.stringify(s.b)).not.toContain(KEY);
  });

  it('backend() changes with provider, model, address and key, and with nothing else', () => {
    const s = setup();
    s.b.setProvider('openrouter');
    s.b.setApiModel('openrouter', 'a/b');
    const base = s.b.backend();
    expect(base).not.toContain('claude');
    expect(s.b.backend()).toBe(base);
    s.b.setApiModel('openrouter', 'a/c');
    const m = s.b.backend();
    expect(m).not.toBe(base);
    s.b.setKey('openrouter', KEY);
    const k = s.b.backend();
    expect(k).not.toBe(m);
    expect(k).not.toContain(KEY);
    s.b.setKey('openrouter', KEY);
    expect(s.b.backend()).toBe(k);
    s.b.setKey('openrouter', '');
    expect(s.b.backend()).not.toBe(k);
    s.b.setProvider('custom');
    s.b.setCustomUrl('http://localhost:11434/v1');
    const c1 = s.b.backend();
    s.b.setCustomUrl('http://localhost:8080/v1');
    expect(s.b.backend()).not.toBe(c1);
    s.b.setProvider('claude');
    expect(s.b.backend()).toBe('claude');
  });

  it('refuses a bad model or address with a fixed message', () => {
    const s = setup();
    expect(() => s.b.setApiModel('openai', 'bad model; rm')).toThrow(BrainConfigError);
    for (const url of ['http://example.com/v1', 'ftp://x', 'nope', `https://u:p@x.com/${'a'.repeat(3000)}`]) expect(() => s.b.setCustomUrl(url), url).toThrow(BrainConfigError);
    s.b.setCustomUrl('');
    expect(s.config.customUrl()).toBe('');
  });

  it('API provider without a key: waits for it, then a PT-BR error, and NEVER falls back to Claude', async () => {
    const s = setup({ keyWaitMs: 30 });
    s.b.setProvider('openrouter');
    s.b.setApiModel('openrouter', 'a/b');
    const t0 = Date.now();
    await expect(s.b.createProvider(s.cfg)).rejects.toThrow(MSG_NO_KEY);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(25);
    expect(s.created).toHaveLength(0);
  });

  it('a key pushed while the start waits lets it proceed', async () => {
    const s = setup({ keyWaitMs: 2000 });
    s.b.setProvider('openai');
    s.b.setApiModel('openai', 'gpt-x');
    const pending = s.b.createProvider(s.cfg);
    setTimeout(() => s.keys.set('openai', KEY), 20);
    expect(await pending).toBeInstanceOf(ApiBrainProvider);
    expect(s.created).toHaveLength(0);
  });

  it('missing model, missing custom address', async () => {
    const s = setup();
    s.b.setProvider('openai');
    s.keys.set('openai', KEY);
    await expect(s.b.createProvider(s.cfg)).rejects.toThrow(MSG_NO_MODEL);
    s.b.setProvider('custom');
    s.b.setApiModel('custom', 'llama3');
    await expect(s.b.createProvider(s.cfg)).rejects.toThrow(MSG_NO_URL);
  });

  it('a local custom endpoint starts without a key (and without waiting)', async () => {
    const s = setup({ keyWaitMs: 5000 });
    s.b.setProvider('custom');
    s.b.setApiModel('custom', 'llama3');
    s.b.setCustomUrl('http://127.0.0.1:11434/v1');
    const t0 = Date.now();
    expect(await s.b.createProvider(s.cfg)).toBeInstanceOf(ApiBrainProvider);
    expect(Date.now() - t0).toBeLessThan(1000);
    // but a remote custom endpoint needs one
    s.b.setCustomUrl('https://llm.example.com/v1');
    const quick = setup({ keyWaitMs: 10 });
    quick.b.setProvider('custom');
    quick.b.setApiModel('custom', 'm');
    quick.b.setCustomUrl('https://llm.example.com/v1');
    await expect(quick.b.createProvider(quick.cfg)).rejects.toThrow(MSG_NO_KEY);
  });

  it('every API start sweeps the old conversations but keeps the saved session', async () => {
    const s = setup({ session: () => SID });
    await s.files.save(OTHER, [{ role: 'user', content: 'velha' }]);
    fs.writeFileSync(path.join(s.dir, 'api', `${SID}.json`), JSON.stringify({ v: 1, savedAt: 1, messages: [{ role: 'user', content: 'atual' }] }));
    s.b.setProvider('openai');
    s.b.setApiModel('openai', 'gpt-x');
    s.keys.set('openai', KEY);
    await s.b.createProvider(s.cfg);
    expect(fs.readdirSync(path.join(s.dir, 'api'))).toEqual([`${SID}.json`]);
  });

  it('switching from an API provider to Claude deletes the API conversation files at once (the saved session id is kept)', async () => {
    const s = setup({ session: () => SID });
    fs.mkdirSync(path.join(s.dir, 'api'), { recursive: true });
    fs.writeFileSync(path.join(s.dir, 'api', SID + '.json'), JSON.stringify({ v: 1, savedAt: 1, messages: [{ role: 'user', content: 'privado' }] }));
    s.b.setProvider('openai');
    s.b.setProvider('openrouter'); // API to API: the conversation goes on to the new provider
    expect(fs.readdirSync(path.join(s.dir, 'api'))).toEqual([SID + '.json']);
    s.b.setProvider('claude');
    expect(fs.readdirSync(path.join(s.dir, 'api'))).toEqual([]);
  });

  it('the opencode Go provider carries the session header', async () => {
    const s = setup();
    s.b.setProvider('opencode-go');
    s.b.setApiModel('opencode-go', 'm');
    s.keys.set('opencode-go', KEY);
    const p = (await s.b.createProvider(s.cfg)) as BrainProvider;
    expect(p).toBeInstanceOf(ApiBrainProvider);
    expect((p as unknown as { o: { sessionHeader?: string } }).o.sessionHeader).toBe('x-opencode-session');
  });

  it('contextWindowFor: 32k for a Personalizado model nobody knows, the usual 200k elsewhere', () => {
    const s = setup();
    expect(s.b.contextWindowFor('llama3:8b')).toBe(200_000);
    s.b.setProvider('custom');
    expect(s.b.contextWindowFor('llama3:8b')).toBe(CUSTOM_UNKNOWN_CONTEXT_WINDOW);
    expect(s.b.contextWindowFor('claude-opus-4-1')).toBe(200_000);
    expect(s.b.contextWindowFor(undefined)).toBe(200_000);
  });

  describe('test()', () => {
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });

    it('probes /models with the key held in memory and the chosen model', async () => {
      const calls: { url: string; auth?: string }[] = [];
      const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), auth: (init?.headers as Record<string, string>).Authorization });
        return json({ data: [{ id: 'gpt-x' }] });
      }) as unknown as typeof globalThis.fetch;
      const s = setup({ fetch });
      s.b.setApiModel('openai', 'gpt-x');
      s.keys.set('openai', KEY);
      expect(await s.b.test('openai')).toEqual({ ok: true, models: ['gpt-x'], modelKnown: true });
      expect(calls).toEqual([{ url: 'https://api.openai.com/v1/models', auth: `Bearer ${KEY}` }]);
    });

    it('errors are fixed PT-BR texts: no key, refused key, too soon, never the key', async () => {
      let t = 1000;
      const fetch = (async () => json({ error: KEY }, 401)) as unknown as typeof globalThis.fetch;
      const s = setup({ fetch, now: () => t });
      await expect(s.b.test('openai')).rejects.toThrow('falta a chave da API');
      t += 5000;
      s.keys.set('openai', KEY);
      const err = (await s.b.test('openai').catch((e: unknown) => e)) as Error;
      expect(err).toBeInstanceOf(BrainConfigError);
      expect(err.message).toContain('chave da API recusada');
      expect(err.message).not.toContain(KEY);
      await expect(s.b.test('openai')).rejects.toThrow(MSG_TEST_TOO_SOON);
      t += 5000;
      await expect(s.b.test('openai')).rejects.toThrow('chave da API recusada');
      expect(s.logs.join('\n')).not.toContain(KEY);
    });

    it('only one probe in flight across providers; the per-provider interval still applies afterwards', async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const fetch = vi.fn(async () => {
        await gate;
        return json({ data: [{ id: 'm' }] });
      }) as unknown as typeof globalThis.fetch;
      const t = 1000;
      let now = t;
      const s = setup({ fetch, now: () => now });
      s.keys.set('openai', KEY);
      s.keys.set('gemini', KEY);
      const first = s.b.test('openai');
      await expect(s.b.test('gemini')).rejects.toThrow(MSG_TEST_RUNNING);
      await expect(s.b.test('openai')).rejects.toThrow(MSG_TEST_RUNNING);
      release();
      await first;
      // free again: another provider may run now, the same one only after the interval
      expect(await s.b.test('gemini')).toMatchObject({ ok: true });
      await expect(s.b.test('openai')).rejects.toThrow(MSG_TEST_TOO_SOON);
      now += 5000;
      expect(await s.b.test('openai')).toMatchObject({ ok: true });
    });

    it('a failed probe releases the slot', async () => {
      const fetch = (async () => json({}, 500)) as unknown as typeof globalThis.fetch;
      const s = setup({ fetch, now: () => 1000 });
      s.keys.set('openai', KEY);
      s.keys.set('gemini', KEY);
      await expect(s.b.test('openai')).rejects.toThrow('indisponível');
      await expect(s.b.test('gemini')).rejects.toThrow('indisponível');
    });

    it('Personalizado without an address is refused before any request', async () => {
      const fetch = vi.fn() as unknown as typeof globalThis.fetch;
      const s = setup({ fetch });
      await expect(s.b.test('custom')).rejects.toThrow(MSG_NO_URL);
      expect(fetch).not.toHaveBeenCalled();
    });
  });
});

describe('Lote A: an incomplete API brain can never become the active one', () => {
  const okFetch = (async () => new Response(JSON.stringify({ data: [{ id: 'm-a' }, { id: 'm-b' }] }), { status: 200 })) as unknown as typeof globalThis.fetch;

  it('assertActivatable refuses an API provider without a model, a key or an address, with a fixed PT-BR text and a code', () => {
    const s = setup();
    const refusal = (patch: Parameters<typeof s.b.assertActivatable>[0]) => {
      try {
        s.b.assertActivatable(patch);
        return undefined;
      } catch (e) {
        return e as BrainConfigError;
      }
    };
    expect(refusal({ provider: 'openrouter' })).toMatchObject({ message: 'escolha o modelo do OpenRouter antes de usar este cérebro', code: 'no_model' });
    s.config.setApiModel('openrouter', 'a/b');
    expect(refusal({ provider: 'openrouter' })).toMatchObject({ message: 'salve a chave do OpenRouter antes de usar este cérebro', code: 'no_key' });
    s.keys.set('openrouter', KEY);
    expect(refusal({ provider: 'openrouter' })).toBeUndefined();
    expect(refusal({ provider: 'custom' })).toMatchObject({ code: 'no_url' });
    // a model sent in the same message counts
    expect(refusal({ provider: 'openai', apiModel: { provider: 'openai', model: 'gpt-x' } })).toMatchObject({ code: 'no_key' });
    // Claude is always complete; the key text is never in the error
    expect(refusal({ provider: 'claude' })).toBeUndefined();
    expect(refusal({ provider: 'openai' })?.message).not.toContain(KEY);
  });

  it('a local Personalizado needs a model and an address but no key', () => {
    const s = setup();
    s.config.setCustomUrl('http://localhost:11434/v1');
    expect(() => s.b.assertActivatable({ provider: 'custom' })).toThrow('escolha o modelo do Personalizado');
    s.config.setApiModel('custom', 'llama3');
    expect(() => s.b.assertActivatable({ provider: 'custom' })).not.toThrow();
  });

  it('emptying the model (or the address) of the ACTIVE provider is refused; other changes while a broken config sits there are not blocked', () => {
    const s = setup();
    s.config.setApiModel('openai', 'gpt-x');
    s.keys.set('openai', KEY);
    s.config.setProvider('openai');
    expect(() => s.b.assertActivatable({ apiModel: { provider: 'openai', model: '' } })).toThrow('escolha o modelo do OpenAI');
    expect(() => s.b.assertActivatable({ apiModel: { provider: 'gemini', model: '' } })).not.toThrow();
    // an already-broken active provider can always be left
    s.config.setApiModel('openai', '');
    expect(() => s.b.assertActivatable({ provider: 'claude' })).not.toThrow();
    expect(() => s.b.assertActivatable({ apiModel: { provider: 'gemini', model: 'g' } })).not.toThrow();
  });

  it('a Personalizado key that the new address would drop makes that address refused for the active provider', () => {
    const s = setup();
    s.config.setApiModel('custom', 'm');
    s.b.setCustomUrl('https://a.example.com/v1');
    s.b.setKey('custom', KEY);
    s.config.setProvider('custom');
    expect(() => s.b.assertActivatable({ customUrl: 'https://b.example.com/v1' })).toThrow('salve a chave do Personalizado');
    expect(() => s.b.assertActivatable({ customUrl: 'https://a.example.com/v1' })).not.toThrow();
  });

  it('brain_test with no model answers needsModel (reachable, not usable yet) and lists the models; with a model it does not', async () => {
    const s = setup({ fetch: okFetch, now: () => 1 });
    s.keys.set('openai', KEY);
    expect(await s.b.test('openai')).toEqual({ ok: true, models: ['m-a', 'm-b'], modelKnown: false, needsModel: true });
    const t = setup({ fetch: okFetch, now: () => 1 });
    t.keys.set('openai', KEY);
    t.config.setApiModel('openai', 'm-a');
    expect(await t.b.test('openai')).toEqual({ ok: true, models: ['m-a', 'm-b'], modelKnown: true });
  });

  it('repairOnStart: an active API provider with no model goes back to Claude once, with a one-line notice, and sweeps the API conversation', () => {
    const s = setup();
    s.config.setProvider('openrouter');
    expect(s.b.repairOnStart()).toEqual({ from: 'openrouter', missing: 'model' });
    expect(s.b.provider()).toBe('claude');
    expect(s.b.settings().repaired).toBe('O cérebro voltou para o Claude: faltava o modelo do OpenRouter');
    expect(s.b.takeRepairPush()).toBe('O cérebro voltou para o Claude: faltava o modelo do OpenRouter');
    expect(s.b.takeRepairPush()).toBeUndefined();
    // already repaired: nothing more to do
    expect(s.b.repairOnStart()).toBeUndefined();
  });

  it('repairOnStart leaves alone: Claude, a complete API config, a missing KEY (the desktop pushes keys after it connects), a corrupt provider', () => {
    const s = setup();
    expect(s.b.repairOnStart()).toBeUndefined();
    s.config.setApiModel('openai', 'gpt-x');
    s.config.setProvider('openai');
    expect(s.b.repairOnStart()).toBeUndefined();
    expect(s.b.provider()).toBe('openai');
    expect(s.b.settings().repaired).toBeUndefined();
    s.store.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('brain_provider', 'zzz');
    expect(s.b.repairOnStart()).toBeUndefined();
  });

  it('a Personalizado active with no address is repaired too', () => {
    const s = setup();
    s.config.setApiModel('custom', 'm');
    s.config.setProvider('custom');
    expect(s.b.repairOnStart()).toEqual({ from: 'custom', missing: 'url' });
    expect(s.b.settings().repaired).toBe('O cérebro voltou para o Claude: faltava o endereço do Personalizado');
  });

  it('every start refusal carries a short code for the audit', async () => {
    const s = setup({ keyWaitMs: 1 });
    s.config.setProvider('openai');
    await expect(s.b.createProvider(s.cfg)).rejects.toMatchObject({ code: 'no_model' });
    s.config.setApiModel('openai', 'gpt-x');
    await expect(s.b.createProvider(s.cfg)).rejects.toMatchObject({ code: 'no_key' });
    s.config.setProvider('custom');
    await expect(s.b.createProvider(s.cfg)).rejects.toMatchObject({ code: 'no_url' });
  });
});

describe('compact profile for a small local brain', () => {
  const LOCAL = 'http://127.0.0.1:8090/v1';
  const REMOTE = 'https://llm.example.com/v1';
  const propsFetch = (n: unknown = 16384, calls: string[] = []) =>
    (async (url: unknown) => {
      calls.push(String(url));
      return String(url).endsWith('/props') ? new Response(JSON.stringify({ default_generation_settings: { n_ctx: n } }), { status: 200 }) : new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;
  const local = (opts: Parameters<typeof setup>[0] = {}, url = LOCAL) => {
    const s = setup(opts);
    s.config.setProvider('custom');
    s.config.setCustomUrl(url);
    s.config.setApiModel('custom', 'qwen');
    return s;
  };
  const opt = (p: BrainProvider) => (p as unknown as { o: { systemPrompt: string } }).o;

  it('the profile is stored in the brain config, reads as unset by default and ignores a corrupt value', () => {
    const s = setup();
    expect(s.config.profile()).toBeUndefined();
    s.config.setProfile('full');
    expect(s.config.profile()).toBe('full');
    s.config.setProfile('compact');
    expect(s.config.profile()).toBe('compact');
    s.config.setCustomUrl(LOCAL); // the other settings in the same record survive
    expect(s.config.profile()).toBe('compact');
    s.store.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(KV_BRAIN_API, JSON.stringify({ profile: 'huge' }));
    expect(s.config.profile()).toBeUndefined();
  });

  it('settings() says the effective profile: compact by default for a local address, full elsewhere, the choice wins only for a local one', () => {
    const s = local();
    expect(s.b.settings()).toMatchObject({ profile: 'compact', profileAuto: true });
    s.b.setProfile('full');
    expect(s.b.settings()).toMatchObject({ profile: 'full', profileAuto: false });
    s.b.setProfile('compact');
    expect(s.b.settings()).toMatchObject({ profile: 'compact', profileAuto: false });
    // a remote provider is never compact, whatever was chosen before
    s.config.setCustomUrl(REMOTE);
    expect(s.b.settings()).toMatchObject({ profile: 'full', profileAuto: false });
    // Claude is full too
    s.config.setProvider('claude');
    expect(s.b.settings().profile).toBe('full');
  });

  it('backend() changes with the profile; the full strings stay what they were', () => {
    const s = local();
    const auto = s.b.backend();
    expect(auto).toContain('compact');
    s.b.setProfile('full');
    const full = s.b.backend();
    expect(full).not.toBe(auto);
    expect(full).not.toContain('compact');
    expect(full).toBe(['api', 'custom', 'qwen', LOCAL, 0].join(':'));
    s.b.setProfile('compact');
    expect(s.b.backend()).toBe(auto);
    const remote = local({}, REMOTE);
    expect(remote.b.backend()).toBe(['api', 'custom', 'qwen', REMOTE, 0].join(':'));
  });

  it('a local address starts with the compact prompt (the soul from the attached source), full keeps the daemon prompt, a remote one is untouched', async () => {
    const s = local({ fetch: propsFetch() });
    s.b.attachCompactPrompt(() => 'PROMPT COMPACTO com alma');
    expect(opt(await s.b.createProvider(s.cfg)).systemPrompt).toBe('PROMPT COMPACTO com alma');
    s.b.setProfile('full');
    expect(opt(await s.b.createProvider(s.cfg)).systemPrompt).toBe(s.cfg.systemPrompt);
    s.b.setProfile('compact');
    const bare = local({ fetch: propsFetch() });
    const text = opt(await bare.b.createProvider(bare.cfg)).systemPrompt;
    expect(text).toContain('Segurança (regras invioláveis)');
    expect(text.length).toBeLessThan(2500);
    const remote = local({ fetch: propsFetch() }, REMOTE);
    remote.keys.set('custom', KEY, 'https://llm.example.com');
    remote.b.attachCompactPrompt(() => 'NUNCA');
    expect(opt(await remote.b.createProvider(remote.cfg)).systemPrompt).toBe(remote.cfg.systemPrompt);
    remote.b.setProfile('compact');
    expect(opt(await remote.b.createProvider(remote.cfg)).systemPrompt).toBe(remote.cfg.systemPrompt);
  });

  it('learns the real window from /props at start; before that, and on any failure, the 32k assumption', async () => {
    const calls: string[] = [];
    const s = local({ fetch: propsFetch(16384, calls) });
    expect(s.b.contextWindowFor('qwen')).toBe(CUSTOM_UNKNOWN_CONTEXT_WINDOW); // not started yet
    await s.b.createProvider(s.cfg);
    expect(calls).toEqual(['http://127.0.0.1:8090/props']);
    expect(s.b.contextWindowFor('qwen')).toBe(16384); // already right on the first turn
    await s.b.createProvider(s.cfg); // same backend: read once
    expect(calls).toHaveLength(1);
    // a change of backend (here the profile) reads again
    s.b.setProfile('full');
    await s.b.createProvider(s.cfg);
    expect(calls).toHaveLength(2);
    // a different server: its own value; Claude models and Claude itself keep their windows
    s.config.setCustomUrl('http://127.0.0.1:9000/v1');
    expect(s.b.contextWindowFor('qwen')).toBe(CUSTOM_UNKNOWN_CONTEXT_WINDOW);
    s.config.setProvider('claude');
    expect(s.b.contextWindowFor('claude-opus-4-1')).toBe(200_000);
    expect(s.b.contextWindowFor('qwen')).toBe(200_000);

    const down = local({ fetch: (async () => Promise.reject(new Error('refused'))) as unknown as typeof fetch });
    await down.b.createProvider(down.cfg);
    expect(down.b.contextWindowFor('qwen')).toBe(CUSTOM_UNKNOWN_CONTEXT_WINDOW);
    const silly = local({ fetch: propsFetch(100) });
    await silly.b.createProvider(silly.cfg);
    expect(silly.b.contextWindowFor('qwen')).toBe(CUSTOM_UNKNOWN_CONTEXT_WINDOW);
  });

  it('never asks /props for a remote address', async () => {
    const calls: string[] = [];
    const s = local({ fetch: propsFetch(16384, calls) }, REMOTE);
    s.keys.set('custom', KEY, 'https://llm.example.com');
    await s.b.createProvider(s.cfg);
    expect(calls).toEqual([]);
    expect(s.b.contextWindowFor('qwen')).toBe(CUSTOM_UNKNOWN_CONTEXT_WINDOW);
  });
});
