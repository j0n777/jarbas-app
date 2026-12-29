import type { AutonomyLevel } from '@jarbas/protocol';
import { describe, expect, it, vi } from 'vitest';
import { BRAIN_TOOLS, type BrainMediaPort, BrainPolicy, cleanMediaText, executeTool, MEDIA_ACTIONS, MEDIA_TEXT_MAX, type ToolDeps } from '../src/index';
import { fakeContext } from './fake-context';

function setup(o: { level?: AutonomyLevel; media?: Partial<BrainMediaPort> | null } = {}) {
  const { ctx, state } = fakeContext();
  const media: BrainMediaPort = { key: vi.fn(async () => {}), spotifySearch: vi.fn(async () => {}), ...o.media };
  const deps: ToolDeps = {
    policy: new BrainPolicy({ ...ctx, ...(o.level ? { autonomy: () => o.level! } : {}) }),
    manager: { list: () => state.sessions, readSession: vi.fn(), spawn: vi.fn(), send: vi.fn(), stop: vi.fn() } as unknown as ToolDeps['manager'],
    notify: vi.fn(),
    requestConfirmation: vi.fn(async () => true),
    onGrant: vi.fn(),
    ...(o.media === null ? {} : { media }),
  };
  return { deps, media };
}

describe('midia — definition', () => {
  it('is a strict flat object with the closed action list', () => {
    const t = BRAIN_TOOLS.find((x) => x.name === 'midia')!;
    expect(t.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
    expect(JSON.stringify(t.inputSchema)).toContain('tocar_pausar');
    expect([...MEDIA_ACTIONS]).toEqual(['tocar_pausar', 'proxima', 'anterior', 'volume_mais', 'volume_menos', 'mudo', 'spotify_buscar']);
  });
});

describe('midia — keys', () => {
  it.each(['tocar_pausar', 'proxima', 'anterior', 'mudo'])('%s presses the key once, with no card', async (acao) => {
    const { deps, media } = setup();
    const r = await executeTool('midia', { acao }, deps);
    expect(r.isError).toBeUndefined();
    expect(media.key).toHaveBeenCalledWith(acao, 1);
    expect(deps.requestConfirmation).not.toHaveBeenCalled();
    expect(deps.onGrant).not.toHaveBeenCalled();
  });

  it('volume: default 5 presses, or the requested 1–10', async () => {
    const { deps, media } = setup();
    await executeTool('midia', { acao: 'volume_mais' }, deps);
    await executeTool('midia', { acao: 'volume_menos', vezes: 2 }, deps);
    expect(media.key).toHaveBeenNthCalledWith(1, 'volume_mais', 5);
    expect(media.key).toHaveBeenNthCalledWith(2, 'volume_menos', 2);
  });

  it('is allowed at every autonomy level, plan mode included', async () => {
    for (const level of ['planejar', 'perguntar', 'automatico', 'autonomo_total'] as const) {
      const { deps, media } = setup({ level });
      const r = await executeTool('midia', { acao: 'proxima' }, deps);
      expect(r.isError, level).toBeUndefined();
      expect(media.key, level).toHaveBeenCalledTimes(1);
    }
  });

  it('lenient where it is harmless: common names map to the closed table, a field that does not belong is ignored', async () => {
    const { deps, media } = setup();
    expect((await executeTool('midia', { acao: 'tocar' }, deps)).isError).toBeFalsy();
    expect((await executeTool('midia', { acao: 'proxima', vezes: 2 }, deps)).isError).toBeFalsy();
    expect((await executeTool('midia', { acao: 'mudo', texto: 'x' }, deps)).isError).toBeFalsy();
    expect(vi.mocked(media.key).mock.calls.map((c: unknown[]) => c.slice(0, 2))).toEqual([
      ['tocar_pausar', 1],
      ['proxima', 1],
      ['mudo', 1],
    ]);
    expect((await executeTool('midia', { acao: 'buscar', texto: 'legião urbana' }, deps)).isError).toBeFalsy();
    expect(media.spotifySearch).toHaveBeenCalledTimes(1);
  });

  it('refuses anything outside the schema: unknown action, extra fields, bad counts, empty search', async () => {
    const { deps, media } = setup();
    for (const args of [
      { acao: 'desligar' },
      { acao: 'tocar_pausar', extra: 1 },
      { acao: 'volume_mais', vezes: 0 },
      { acao: 'volume_mais', vezes: 11 },
      { acao: 'volume_mais', vezes: 1.5 },
      { acao: 'volume_mais', vezes: '3' },
      { acao: 'spotify_buscar' },
      { acao: 'spotify_buscar', texto: '   ' },
      { acao: 'spotify_buscar', texto: 'x'.repeat(MEDIA_TEXT_MAX + 1) },
      {},
      { acao: 0xb3 },
    ]) {
      const r = await executeTool('midia', args, deps);
      expect(r.refusal?.code, JSON.stringify(args)).toBe('invalid_args');
    }
    expect(media.key).not.toHaveBeenCalled();
    expect(media.spotifySearch).not.toHaveBeenCalled();
  });

  it('a port that throws becomes an error result with its fixed reason', async () => {
    const { deps } = setup({ media: { key: vi.fn(async () => { throw new Error('não suportado neste sistema'); }) } });
    const r = await executeTool('midia', { acao: 'mudo' }, deps);
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toBe('erro: não suportado neste sistema');
  });

  it('without a media port: "indisponível"', async () => {
    const { deps } = setup({ media: null });
    const r = await executeTool('midia', { acao: 'mudo' }, deps);
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/indisponível/);
  });

  it('the result never claims the player reacted', async () => {
    const { deps } = setup();
    const r = await executeTool('midia', { acao: 'tocar_pausar' }, deps);
    expect(r.content[0]!.text).toMatch(/não vê/);
  });
});

describe('midia — spotify_buscar', () => {
  it('opens the search with the cleaned text, no card', async () => {
    const { deps, media } = setup();
    const r = await executeTool('midia', { acao: 'spotify_buscar', texto: '  Legião \u0007Urbana\n  ao vivo ' }, deps);
    expect(r.isError).toBeUndefined();
    expect(media.spotifySearch).toHaveBeenCalledWith('Legião Urbana ao vivo');
    expect(deps.requestConfirmation).not.toHaveBeenCalled();
  });

  it('cleanMediaText: control and format characters out, whitespace collapsed, capped', () => {
    expect(cleanMediaText('a\u0000b‮c​d\r\ne\tf')).toBe('abcd e f');
    expect(cleanMediaText('x'.repeat(500)).length).toBe(MEDIA_TEXT_MAX);
    expect(cleanMediaText(undefined as unknown as string)).toBe('');
  });

  it('a text made only of control characters is refused by the schema (nothing left to search)', async () => {
    const { deps, media } = setup();
    const r = await executeTool('midia', { acao: 'spotify_buscar', texto: '\u0007\u0000​' }, deps);
    expect(r.refusal?.code).toBe('invalid_args');
    expect(media.spotifySearch).not.toHaveBeenCalled();
  });
});
