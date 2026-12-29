import { describe, expect, it } from 'vitest';
import { cleanCardField, cleanTaskNote, cleanTaskSummary, cleanTaskTitle, EMPTY_CARD, mergeTaskCard, safeCut } from '../src/index';

const secret = `sk-ant-api03-${'x'.repeat(40)}`;

describe('task text rules', () => {
  it('a title is one line, without controls, redacted, 1–120 characters', () => {
    expect(cleanTaskTitle('  Corrigir\n o\tlogin\u001b[31m ')).toEqual({ ok: true, text: 'Corrigir o login' });
    expect(cleanTaskTitle(`chave ${secret}`)).toEqual({ ok: true, text: 'chave [REDACTED]' });
    expect(cleanTaskTitle(' ​ ')).toEqual({ ok: false, reason: 'título vazio' });
    expect(cleanTaskTitle('x'.repeat(121))).toEqual({ ok: false, reason: 'o título tem 121 caracteres (máximo 120)' });
    expect(cleanTaskTitle('x'.repeat(120)).ok).toBe(true);
  });

  it('a summary is one line ≤ 200 and may be empty (clears it)', () => {
    expect(cleanTaskSummary('')).toEqual({ ok: true, text: '' });
    expect(cleanTaskSummary('a\nb')).toEqual({ ok: true, text: 'a b' });
    expect(cleanTaskSummary('x'.repeat(201)).ok).toBe(false);
  });

  it('a note is one non-empty line ≤ 500, redacted', () => {
    expect(cleanTaskNote('senha: hunter22')).toEqual({ ok: true, text: 'senha: [REDACTED]' });
    expect(cleanTaskNote('   ').ok).toBe(false);
    expect(cleanTaskNote('x'.repeat(501))).toEqual({ ok: false, reason: 'a nota tem 501 caracteres (máximo 500)' });
  });

  it('card fields keep their lines but lose controls, extra blank lines and secrets', () => {
    expect(cleanCardField(' a  b\r\n\n\n\nc\u0007 ')).toBe('a b\n\nc');
    expect(cleanCardField(`token=${'y'.repeat(30)}`)).toBe('token=[REDACTED]');
  });

  it('controls and invisible characters are stripped before redaction, so they cannot hide a secret', () => {
    const zw = `sk-ant-api03-${'x'.repeat(20)}​${'x'.repeat(20)}`;
    const ansi = 'password=hun\u001b[0mter22';
    const bidi = `sk-ant-‮api03-${'x'.repeat(40)}`;
    for (const raw of [zw, ansi, bidi]) {
      for (const clean of [cleanTaskTitle, cleanTaskSummary, cleanTaskNote]) {
        const r = clean(raw);
        expect(r.ok && r.text.includes('[REDACTED]')).toBe(true);
        expect(r.ok && /hunter22|x{10}/.test(r.text)).toBe(false);
      }
      const c = cleanCardField(raw);
      expect(c).toContain('[REDACTED]');
      expect(c).not.toMatch(/hunter22|x{10}/);
    }
    const merged = mergeTaskCard(null, { decisoes: ansi });
    expect(merged).toEqual({ ok: true, card: { ...EMPTY_CARD, decisoes: 'password=[REDACTED]' } });
  });

  it('a secret split across lines in a one-line field is redacted after the lines are joined', () => {
    const r = cleanTaskNote('authorization\n: abcdefghijkl');
    expect(r).toEqual({ ok: true, text: 'authorization : [REDACTED]' });
  });

  it('lengths are counted in UTF-16 units (as the protocol schemas do) and nothing is truncated', () => {
    const emoji = '😀'.repeat(60); // 120 units
    expect(cleanTaskTitle(emoji)).toEqual({ ok: true, text: emoji });
    expect(cleanTaskTitle(`${emoji}x`).ok).toBe(false);
  });

  it('merges a partial card over the current one, ≤ 400 per field and ≤ 1 200 in total', () => {
    const a = mergeTaskCard(null, { objetivo: 'login ok' });
    expect(a).toEqual({ ok: true, card: { ...EMPTY_CARD, objetivo: 'login ok' } });
    const b = mergeTaskCard(a.ok ? a.card : null, { progresso: 'reproduzido' });
    expect(b).toEqual({ ok: true, card: { ...EMPTY_CARD, objetivo: 'login ok', progresso: 'reproduzido' } });
    expect(mergeTaskCard(null, { decisoes: 'x'.repeat(401) })).toEqual({ ok: false, reason: 'o campo decisoes tem 401 caracteres (máximo 400)' });
    const full = { objetivo: 'a'.repeat(400), decisoes: 'b'.repeat(400), progresso: 'c'.repeat(400) };
    expect(mergeTaskCard(null, full).ok).toBe(true);
    expect(mergeTaskCard(null, { ...full, proximos_passos: 'd' })).toEqual({
      ok: false,
      reason: 'o cartão ficaria com 1201 caracteres (máximo 1200) — resuma',
    });
  });

  it('the 1 200 total counts the current card too, and a refused merge leaves the current card untouched', () => {
    const base = mergeTaskCard(null, { objetivo: 'a'.repeat(400), decisoes: 'b'.repeat(400), progresso: 'c'.repeat(399) });
    expect(base.ok).toBe(true);
    if (!base.ok) return;
    const snapshot = { ...base.card };
    expect(mergeTaskCard(base.card, { proximos_passos: 'd' }).ok).toBe(true);
    expect(mergeTaskCard(base.card, { proximos_passos: 'dd' })).toEqual({
      ok: false,
      reason: 'o cartão ficaria com 1201 caracteres (máximo 1200) — resuma',
    });
    expect(base.card).toEqual(snapshot);
    // Shrinking one field makes room for another in the same patch.
    expect(mergeTaskCard(base.card, { objetivo: 'curto', proximos_passos: 'd'.repeat(300) }).ok).toBe(true);
    // A field's length is measured after cleaning (spaces collapsed).
    expect(mergeTaskCard(null, { decisoes: `${'x '.repeat(200)}${'  '.repeat(100)}` }).ok).toBe(true);
  });

  it('EMPTY_CARD is frozen and never mutated by a merge', () => {
    expect(Object.isFrozen(EMPTY_CARD)).toBe(true);
    mergeTaskCard(null, { objetivo: 'x' });
    expect(EMPTY_CARD).toEqual({ objetivo: '', decisoes: '', progresso: '', proximos_passos: '' });
  });

  it('cleaning stays linear on long whitespace runs', () => {
    const input = `${' \t'.repeat(50_000)}\n${'\n'.repeat(50_000)}x`;
    const t0 = performance.now();
    cleanCardField(input);
    cleanTaskTitle(input);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});

describe('safeCut', () => {
  it('keeps at most `max` UTF-16 units and never leaves a lone high surrogate at the end', () => {
    expect(safeCut('abc', 5)).toBe('abc');
    expect(safeCut('abcdef', 3)).toBe('abc');
    expect(safeCut('ab😀c', 3)).toBe('ab'); // the pair would be split: dropped whole
    expect(safeCut('ab😀c', 4)).toBe('ab😀');
    expect(safeCut('😀', 0)).toBe('');
    expect(safeCut('abc', -1)).toBe('');
  });
});
