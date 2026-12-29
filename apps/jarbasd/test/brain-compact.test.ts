import { BRAIN_TOOLS } from '@jarbas/brain';
import { describe, expect, it, vi } from 'vitest';
import { BRIDGE_TOOL_PREFIX } from '../src/brain-api-bridge';
import { COMPACT_TOOL_ALLOWLIST, isCompactTool, LOCAL_PROPS_TIMEOUT_MS, readLocalContextWindow } from '../src/brain-compact';

const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { status: 200, ...init });
const props = (n_ctx: unknown) => json({ default_generation_settings: { n_ctx } });

describe('COMPACT_TOOL_ALLOWLIST', () => {
  it('names only tools that exist in the jarbas MCP server, with the bridge prefix', () => {
    const real = new Set(BRAIN_TOOLS.map((t) => `${BRIDGE_TOOL_PREFIX}${t.name}`));
    for (const n of COMPACT_TOOL_ALLOWLIST) expect(real.has(n), n).toBe(true);
    expect(new Set(COMPACT_TOOL_ALLOWLIST).size).toBe(COMPACT_TOOL_ALLOWLIST.length);
  });

  it('keeps the opening of a Jarbas screen and drops everything that writes, sends, runs or controls', () => {
    expect(isCompactTool(`${BRIDGE_TOOL_PREFIX}abrir_tela`)).toBe(true);
    expect(isCompactTool(`${BRIDGE_TOOL_PREFIX}list_sessions`)).toBe(true);
    for (const bad of ['executar_comando', 'abrir_programa', 'abrir_link', 'midia', 'spawn_session', 'send_to_session', 'stop_session', 'retomar_sessao', 'renomear_sessao', 'propor_conexao', 'propor_memoria', 'criar_tarefa', 'atualizar_tarefa', 'salvar_nota', 'hermes_perguntar', 'rodar_skill', 'propor_commit', 'notify_user']) {
      expect(isCompactTool(`${BRIDGE_TOOL_PREFIX}${bad}`), bad).toBe(false);
    }
    // the external/navegador/pc/camera tools never pass either
    expect(isCompactTool('navegador_abrir')).toBe(false);
    expect(isCompactTool(`${BRIDGE_TOOL_PREFIX}pc_ver`)).toBe(false);
    expect(isCompactTool('abrir_tela')).toBe(false);
  });
});

describe('readLocalContextWindow', () => {
  it('reads default_generation_settings.n_ctx from <origin>/props of a local address', async () => {
    const f = vi.fn(async (_u: string, _i?: RequestInit) => props(16384));
    expect(await readLocalContextWindow('http://127.0.0.1:8090/v1', f as unknown as typeof fetch)).toBe(16384);
    expect(f.mock.calls[0]![0]).toBe('http://127.0.0.1:8090/props');
    const init = f.mock.calls[0]![1]!;
    expect(init.method ?? 'GET').toBe('GET');
    expect(init.redirect).toBe('error');
    expect(init.headers).toBeUndefined();
    expect(await readLocalContextWindow('http://localhost:8080/v1/', (async () => props(32768)) as unknown as typeof fetch)).toBe(32768);
    expect(await readLocalContextWindow('http://[::1]:8080/v1', (async () => props(8192)) as unknown as typeof fetch)).toBe(8192);
  });

  it('never calls the network for a non-local address', async () => {
    const f = vi.fn(async () => props(16384));
    for (const u of ['https://api.openai.com/v1', 'https://localhost.evil.com/v1', 'http://192.168.0.5:8090/v1', 'nope', '']) {
      expect(await readLocalContextWindow(u, f as unknown as typeof fetch)).toBeUndefined();
    }
    expect(f).not.toHaveBeenCalled();
  });

  it('falls back (undefined) on every failure: http error, bad json, wrong shape, out of range, throw, timeout, huge body', async () => {
    const run = (f: unknown) => readLocalContextWindow('http://127.0.0.1:1/v1', f as typeof fetch, 40);
    expect(await run(async () => new Response('nope', { status: 404 }))).toBeUndefined();
    expect(await run(async () => new Response('{not json', { status: 200 }))).toBeUndefined();
    expect(await run(async () => json({}))).toBeUndefined();
    expect(await run(async () => json({ default_generation_settings: {} }))).toBeUndefined();
    for (const bad of [2047, 2_000_001, 4096.5, '8192', null, -1]) expect(await run(async () => props(bad)), String(bad)).toBeUndefined();
    expect(await run(async () => props(2048))).toBe(2048);
    expect(await run(async () => props(2_000_000))).toBe(2_000_000);
    expect(await run(async () => Promise.reject(new Error('ECONNREFUSED')))).toBeUndefined();
    expect(await run(async (_u: string, init: RequestInit) => new Promise((_r, rej) => init.signal?.addEventListener('abort', () => rej(new Error('aborted')))))).toBeUndefined();
    const big = JSON.stringify({ default_generation_settings: { n_ctx: 16384 }, pad: 'x'.repeat(120_000) });
    expect(await run(async () => new Response(big, { status: 200 }))).toBeUndefined();
  });

  it('has a 1.5 s timeout', () => {
    expect(LOCAL_PROPS_TIMEOUT_MS).toBe(1500);
  });
});
