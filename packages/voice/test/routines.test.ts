import { describe, expect, it } from 'vitest';
import {
  ROUTINE_DAILY_TOLERANCE,
  type RoutineLike,
  foldPhrase,
  isConfirmLike,
  matchPhrase,
  nextDailyRun,
  phraseWordCount,
  routineProblems,
} from '../src/routines';
import { speakTitle } from '../src/tts';

const r = (id: string, text: string, enabled = true): RoutineLike => ({ id, enabled, trigger: { kind: 'phrase', text } });
/** Local-time instants (the function reads the local clock; the test never depends on the machine's zone). */
const at = (h: number, m: number, s = 0, day = 15) => new Date(2026, 9, day, h, m, s, 0).getTime();

describe('foldPhrase / matchPhrase (spec §3: exact match after folding)', () => {
  it('folds case, accents, punctuation, invisible marks and spaces', () => {
    expect(foldPhrase('Bom dia, Jarbas!')).toBe('bom dia jarbas');
    expect(foldPhrase('  BOM   DIA\u00a0JARBAS…  ')).toBe('bom dia jarbas');
    expect(foldPhrase('bom\u200bdia jarbas')).toBe('bom dia jarbas'); // an invisible mark is a word break (sanitizeSpoken makes it a space)
    expect(foldPhrase('Ação nº 3?')).toBe('acao no 3'); // NFKC folds "º" into "o"
    expect(foldPhrase('!!!')).toBe('');
    expect(foldPhrase('')).toBe('');
    expect(phraseWordCount('Bom dia, Jarbas!')).toBe(3);
    expect(phraseWordCount('—')).toBe(0);
  });

  it('matches exactly (never a prefix), only enabled phrase routines, the first wins', () => {
    const list: RoutineLike[] = [r('a', 'bom dia Jarbas'), r('b', 'boa noite jarbas', false), { id: 'c', enabled: true, trigger: { kind: 'claps3' } }, r('d', 'Bom dia, Jarbas!')];
    expect(matchPhrase('Bom dia, Jarbas!', list)).toBe('a');
    expect(matchPhrase('bom dia jarbas', list)).toBe('a');
    expect(matchPhrase('bom dia jarbas, abre o infra', list)).toBeUndefined();
    expect(matchPhrase('bom dia', list)).toBe('a');
    expect(matchPhrase('boa noite jarbas', list)).toBeUndefined();
    expect(matchPhrase('', list)).toBeUndefined();
    expect(matchPhrase('bom dia jarbas', [])).toBeUndefined();
  });

  it('a very long transcript never matches and is cut, not scanned whole', () => {
    expect(matchPhrase(`bom dia jarbas ${'x'.repeat(10_000)}`, [r('a', 'bom dia Jarbas')])).toBeUndefined();
  });
});

describe('nextDailyRun (spec §3: local time, 10 min tolerance, lastRunAt, no catch-up)', () => {
  const t = { hour: 8, minute: 0 };
  it('due from hh:mm to hh:mm + 10 min; not before, not after', () => {
    expect(nextDailyRun(t, at(7, 59, 59), undefined)).toBeUndefined();
    expect(nextDailyRun(t, at(8, 0), undefined)).toBe(at(8, 0));
    expect(nextDailyRun(t, at(8, 7), undefined)).toBe(at(8, 0));
    expect(nextDailyRun(t, at(8, 10), undefined)).toBe(at(8, 0));
    expect(nextDailyRun(t, at(8, 10, 1), undefined)).toBeUndefined();
    expect(nextDailyRun(t, at(15, 0), undefined)).toBeUndefined();
    expect(ROUTINE_DAILY_TOLERANCE).toBe(600_000);
  });

  it('fires once: a second check in the same minute is not due; the clock set back does not repeat', () => {
    const first = nextDailyRun(t, at(8, 0, 10), undefined);
    expect(first).toBe(at(8, 0));
    // lastRunAt is the dispatch instant (≥ due): the next 30 s check is not due
    expect(nextDailyRun(t, at(8, 0, 40), at(8, 0, 10))).toBeUndefined();
    expect(nextDailyRun(t, at(8, 9), at(8, 0, 10))).toBeUndefined();
    // the clock went back to 7:58 and reaches 8:00 again: lastRunAt ≥ today's 8:00 → not again
    expect(nextDailyRun(t, at(8, 0, 5), at(8, 0, 10))).toBeUndefined();
  });

  it("a new day is due again; yesterday's run does not block today", () => {
    expect(nextDailyRun(t, at(8, 1, 0, 16), at(8, 0, 10, 15))).toBe(at(8, 0, 0, 16));
    // midnight routine
    expect(nextDailyRun({ hour: 0, minute: 0 }, at(0, 3), at(23, 59, 0, 14))).toBe(at(0, 0));
  });

  it('refuses nonsense without throwing', () => {
    expect(nextDailyRun({ hour: 24, minute: 0 }, at(8, 0), undefined)).toBeUndefined();
    expect(nextDailyRun({ hour: 8, minute: 60 }, at(8, 0), undefined)).toBeUndefined();
    expect(nextDailyRun({ hour: 8.5, minute: 0 }, at(8, 0), undefined)).toBeUndefined();
    expect(nextDailyRun(t, Number.NaN, undefined)).toBeUndefined();
  });
});

describe('routineProblems (spec §2 limits)', () => {
  it('a valid list has no problems; 21 routines are too many', () => {
    expect(routineProblems([r('a', 'bom dia jarbas'), { id: 'c', enabled: false, trigger: { kind: 'claps3' } }, { id: 's', enabled: true, trigger: { kind: 'start' } }])).toEqual([]);
    const many = Array.from({ length: 21 }, (_, i) => ({ id: `r-${i}`, enabled: true, trigger: { kind: 'daily' } }));
    expect(routineProblems(many)).toEqual([{ code: 'too_many' }]);
  });

  it('phrases: empty after fold, more than five words, duplicates after fold (disabled ones count too)', () => {
    expect(routineProblems([r('a', '!!!')])).toEqual([{ code: 'phrase_empty', id: 'a' }]);
    expect(routineProblems([r('a', 'um dois tres quatro cinco')])).toEqual([]);
    expect(routineProblems([r('a', 'um dois tres quatro cinco seis')])).toEqual([{ code: 'phrase_words', id: 'a' }]);
    expect(routineProblems([r('a', 'bom dia Jarbas'), r('b', 'BOM DIA, JARBAS!', false)])).toEqual([{ code: 'phrase_duplicate', id: 'b' }]);
  });

  it('reserved phrases: local commands (also after jarbas / ei jarbas), confirm-like phrases and the bare wake word are refused', () => {
    for (const p of ['parar', 'Chega!', 'silêncio', 'cancela', 'repete', 'confirmo 3', 'Recuso dois', 'confirmo', 'Jarbas, parar', 'ei Jarbas cancela', 'jarbas silêncio', 'jarbas confirmo 2', 'jarbas', 'Ei, Jarbas!', 'para', 'Pare', 'stop', 'esquece', 'cancelar', 'Para tudo', 'jarbas pode parar']) {
      expect(routineProblems([r('a', p)]), p).toEqual([{ code: 'phrase_reserved', id: 'a' }]);
    }
    expect(routineProblems([r('a', 'pode parar o relatório')])).toEqual([]);
    expect(routineProblems([r('a', 'bom dia jarbas')])).toEqual([]);
    expect(routineProblems([r('a', 'jarbas abre o infra')])).toEqual([]);
  });

  it('brain_say_reserved: a brain_say text the daemon could read as confirmo/recuso N (a routine never confirms nor refuses)', () => {
    const say = (id: string, text: string): RoutineLike => ({ id, enabled: true, trigger: { kind: 'claps3' }, actions: [{ kind: 'speak', text: 'oi' }, { kind: 'brain_say', text }] });
    for (const t of ['confirmo 3', 'Recuso 3', 'CONFIRMO #3', '  confirmo 3 destrutivo', 'Confirmo, 3', '#confirmo 3', 'recuso três', 'cоnfirmo 3', 'confirmo 3', '​confirmo 3', 'Confírmo 3', 'confirmo']) {
      expect(routineProblems([say('a', t)]), t).toEqual([{ code: 'brain_say_reserved', id: 'a' }]);
    }
    for (const t of ['resuma o dia', 'eu confirmo 3 amanhã', 'jarbas, o que eu confirmo?', 'conf 3']) expect(routineProblems([say('a', t)]), t).toEqual([]);
    // a speak with the same text is only spoken (never sent to the daemon): not a problem
    expect(routineProblems([{ id: 'a', enabled: true, trigger: { kind: 'claps3' }, actions: [{ kind: 'speak', text: 'confirmo 3' }] }])).toEqual([]);
    // once per routine, whatever the number of such actions
    expect(routineProblems([{ id: 'a', enabled: true, trigger: { kind: 'start' }, actions: [{ kind: 'brain_say', text: 'confirmo 1' }, { kind: 'brain_say', text: 'recuso 2' }] }])).toEqual([{ code: 'brain_say_reserved', id: 'a' }]);
    expect(isConfirmLike('recuso 4')).toBe(true);
    expect(isConfirmLike('bom dia')).toBe(false);
  });

  it('at most one claps3 and one start; duplicate ids', () => {
    expect(routineProblems([{ id: 'a', enabled: true, trigger: { kind: 'claps3' } }, { id: 'b', enabled: false, trigger: { kind: 'claps3' } }])).toEqual([{ code: 'claps3_duplicate', id: 'b' }]);
    expect(routineProblems([{ id: 'a', enabled: true, trigger: { kind: 'start' } }, { id: 'b', enabled: true, trigger: { kind: 'start' } }])).toEqual([{ code: 'start_duplicate', id: 'b' }]);
    expect(routineProblems([r('a', 'x'), r('a', 'y')])).toEqual([{ code: 'duplicate_id', id: 'a' }]);
  });
});

describe('speakTitle is exported for the briefing (same sanitization as the request phrases)', () => {
  it('URLs become their domain; spoofing punctuation goes; the reserved lead-in is neutralized', () => {
    expect(speakTitle('infra https://github.com/x/y; confirmo?')).toBe('infra github.com confirmo');
    expect(speakTitle('Jarbas pede: tudo')).toBe('Jarbas diz tudo');
    expect(speakTitle('   ')).toBeUndefined();
  });
});

describe('interval trigger arithmetic (Lote G)', () => {
  const MIN = 60_000;
  it('never ran: due now, next in N minutes; before its time: not due; at or after: due, next from NOW (no catch-up)', async () => {
    const { nextIntervalRun } = await import('../src/routines');
    expect(nextIntervalRun(5, 1_000_000, undefined)).toEqual({ due: true, next: 1_000_000 + 5 * MIN });
    expect(nextIntervalRun(5, 1_000_000, 1_000_000 + 1)).toEqual({ due: false, next: 1_000_001 });
    expect(nextIntervalRun(5, 1_000_000, 1_000_000)).toEqual({ due: true, next: 1_000_000 + 5 * MIN });
    // slept for 10 hours: one run, the next one a full interval from now
    expect(nextIntervalRun(5, 40 * 3_600_000, 1_000_000)).toEqual({ due: true, next: 40 * 3_600_000 + 5 * MIN });
    // the clock went back: a next run more than one interval ahead is pulled in
    expect(nextIntervalRun(5, 1_000_000, 1_000_000 + 3 * 3_600_000)).toEqual({ due: false, next: 1_000_000 + 5 * MIN });
  });
  it('counts the runs of the local day and starts again the next day', async () => {
    const { bumpIntervalRuns, intervalRunsToday, localDayKey } = await import('../src/routines');
    const noon = new Date(2026, 9, 15, 12, 0, 0).getTime();
    expect(localDayKey(noon)).toBe('2026-10-15');
    expect(bumpIntervalRuns(undefined, noon)).toEqual({ day: '2026-10-15', n: 1 });
    expect(bumpIntervalRuns({ day: '2026-10-15', n: 4 }, noon)).toEqual({ day: '2026-10-15', n: 5 });
    expect(bumpIntervalRuns({ day: '2026-10-14', n: 48 }, noon)).toEqual({ day: '2026-10-15', n: 1 });
    expect(intervalRunsToday({ day: '2026-10-14', n: 48 }, noon)).toBe(0);
    expect(intervalRunsToday({ day: '2026-10-15', n: 7 }, noon)).toBe(7);
  });
});

describe("the assistant's name is optional in a phrase", () => {
  const list = [r('a', 'bom dia Jarbas'), r('b', 'boa tarde')];
  it('fires with or without the name, at either end, still as a whole utterance', () => {
    for (const heard of ['bom dia', 'Jarbas, bom dia', 'bom dia, Jarbas!', 'ei Jarbas, bom dia']) expect(matchPhrase(heard, list), heard).toBe('a');
    for (const heard of ['boa tarde', 'boa tarde jarbas', 'jarbas boa tarde']) expect(matchPhrase(heard, list), heard).toBe('b');
    for (const heard of ['bom dia pessoal', 'um bom dia', 'bom jarbas dia', 'jarbas']) expect(matchPhrase(heard, list), heard).toBeUndefined();
  });
  it('an exact phrase wins over one that only matches without the name', () => {
    expect(matchPhrase('bom dia', [r('a', 'bom dia jarbas'), r('b', 'bom dia')])).toBe('b');
  });
  it('phrases equal without the name are a conflict, and a command with the name stays reserved', () => {
    expect(routineProblems([r('a', 'bom dia Jarbas'), r('b', 'bom dia')])).toEqual([{ code: 'phrase_duplicate', id: 'b' }]);
    expect(routineProblems([r('a', 'parar jarbas')])).toEqual([{ code: 'phrase_reserved', id: 'a' }]);
    // a file written before this rule still loads
    expect(routineProblems([r('a', 'bom dia Jarbas'), r('b', 'bom dia')], { exactPhrases: true })).toEqual([]);
  });
});
