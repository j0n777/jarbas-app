import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PTAX_URL, dollarLine, ptaxUrl, readNews } from '../../src/main/routines/news';

/** A real answer of the Banco Central's PTAX service, recorded on 2026-12-30. */
const fixture = fs.readFileSync(path.join(__dirname, '../fixtures/routines/ptax.json'), 'utf8');
const NOW = new Date(2026, 11, 30, 8, 0).getTime();

describe('mercado: the dollar from the Banco Central', () => {
  it('asks the official address for the last days', () => {
    expect(ptaxUrl(NOW)).toBe(`${PTAX_URL}?@dataInicial='12-18-2026'&@dataFinalCotacao='12-30-2026'&$format=json`);
  });
  it('speaks the last quote, its day and the change from the one before', () => {
    expect(dollarLine(fixture)).toBe('Dólar a 5 reais e 68 centavos (Banco Central, 29/12), alta de 0,2 por cento sobre a cotação anterior.');
  });
  it('gives nothing for an empty or odd answer', () => {
    for (const json of ['{"value":[]}', '{}', '{"value":[{"cotacaoVenda":"5","dataHoraCotacao":"2026-12-29 13:00"}]}', '{"value":[{"cotacaoVenda":-1,"dataHoraCotacao":"x"}]}']) expect(dollarLine(json), json).toBeUndefined();
  });
  it('is a source of the news action; a failure is a partial', async () => {
    const a = { kind: 'news' as const, sources: ['mercado' as const], items: 1 };
    const ok = await readNews(a, new AbortController().signal, async () => new Response(fixture), NOW);
    expect(ok.partial).toBe(false);
    expect(ok.lines).toHaveLength(1);
    expect(await readNews(a, new AbortController().signal, async () => new Response('no', { status: 500 }), NOW)).toEqual({ lines: [], partial: true });
  });
});
