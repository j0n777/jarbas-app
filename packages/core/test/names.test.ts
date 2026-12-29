import { describe, expect, it } from 'vitest';
import { deriveSessionName, foldName, matchSessionName, nameTokens } from '../src/index';

const c = (...names: string[]) => names.map((name, i) => ({ name, item: `#${i}` }));

describe('foldName / nameTokens', () => {
  it('folds accents, case and punctuation', () => {
    expect(foldName('  Landing  PAGE — Prova! ')).toBe('landing page prova');
    expect(nameTokens('Análise do E-book')).toEqual(['analise', 'do', 'e', 'book']);
  });
});

describe('matchSessionName', () => {
  it('a strong match is every word, any order, no accents, no case', () => {
    expect(matchSessionName('landing page', c('Landing page — prova', 'E-book'))).toEqual({ kind: 'one', item: '#0' });
    expect(matchSessionName('PAGE landing', c('Landing page — prova'))).toEqual({ kind: 'one', item: '#0' });
    expect(matchSessionName('analise', c('Análise de vendas'))).toEqual({ kind: 'one', item: '#0' });
  });
  it('speech noise in the query is ignored', () => {
    expect(matchSessionName('a sessão chamada landing page', c('Landing page — prova'))).toEqual({ kind: 'one', item: '#0' });
  });
  it('more than one strong candidate is ambiguity, never a silent pick (even when one is an exact name)', () => {
    expect(matchSessionName('landing page', c('Landing page — prova', 'Landing page — site'))).toEqual({ kind: 'many', items: ['#0', '#1'] });
    expect(matchSessionName('landing page', c('Landing page', 'Landing page — prova'))).toEqual({ kind: 'many', items: ['#0', '#1'] });
  });
  it('a light transcription error only suggests (similar), it never resolves', () => {
    expect(matchSessionName('landin pege', c('Landing page — prova', 'E-book'))).toEqual({ kind: 'similar', items: ['#0'] });
  });
  it('short words must be exact; unrelated names do not match', () => {
    expect(matchSessionName('api', c('Apis do cliente'))).toEqual({ kind: 'none' });
    expect(matchSessionName('banana', c('Landing page', 'E-book'))).toEqual({ kind: 'none' });
    expect(matchSessionName('', c('Landing page'))).toEqual({ kind: 'none' });
  });
  it('caps the list at 5', () => {
    const many = c(...Array.from({ length: 9 }, (_, i) => `Projeto ${i}`));
    const r = matchSessionName('projeto', many);
    expect(r.kind).toBe('many');
    expect(r.kind === 'many' && r.items).toHaveLength(5);
  });
});

describe('deriveSessionName', () => {
  it('request + project: a short, stable topic with the project', () => {
    expect(deriveSessionName({ request: 'crie uma landing page para a prova de matemática', projectName: 'escola' }, [])).toBe('Landing page prova — escola');
  });
  it('a good title is kept as the topic; the project is not repeated when the topic has it', () => {
    expect(deriveSessionName({ title: 'Landing page', projectName: 'site' }, [])).toBe('Landing page — site');
    expect(deriveSessionName({ title: 'Landing do site', projectName: 'site' }, [])).toBe('Landing do site');
  });
  it('a generic title falls back to the request, then to "Sessão"', () => {
    expect(deriveSessionName({ title: 'sessão', request: 'ajuste o login do painel', projectName: 'app' }, [])).toBe('Login painel — app');
    expect(deriveSessionName({ title: 'claude', projectName: 'app' }, [])).toBe('Sessão — app');
  });
  it('is unique against the names taken (folded) and bounded', () => {
    const taken = ['Landing page — site', 'landing PAGE — site 2'];
    expect(deriveSessionName({ title: 'Landing page', projectName: 'site' }, taken)).toBe('Landing page — site 3');
    const long = deriveSessionName({ title: 'x'.repeat(100), projectName: 'p'.repeat(100) }, []);
    expect(long.length).toBeLessThanOrEqual(60);
  });
  it('drops control characters', () => {
    expect(deriveSessionName({ title: 'Ola\u0007‮ mundo', projectName: 'p' }, [])).toBe('Ola mundo — p');
  });
  it('is deterministic', () => {
    const a = deriveSessionName({ request: 'corrija o bug do carrinho', projectName: 'loja' }, ['x']);
    expect(deriveSessionName({ request: 'corrija o bug do carrinho', projectName: 'loja' }, ['x'])).toBe(a);
  });
});
