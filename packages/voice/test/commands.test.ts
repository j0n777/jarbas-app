import { describe, expect, it } from 'vitest';
import { localCommand, numberWord, spokenConfirm, spokenBare, spokenConfirmText, spokenPermit } from '../src/commands';

const NBSP = String.fromCharCode(0xa0);
const ZWSP = String.fromCharCode(0x200b);
const RLO = String.fromCharCode(0x202e);

describe('local commands (spec §3: fixed list, compared after foldText)', () => {
  it.each([
    ['parar', 'parar'],
    ['Parar.', 'parar'],
    ['CHEGA!', 'parar'],
    ['Silêncio.', 'parar'],
    ['silencio', 'parar'],
    ['Cancela.', 'cancela'],
    ['repete', 'repete'],
    ['Repete?', 'repete'],
    // optional leading "jarbas" / "ei jarbas" (controller ruling 3)
    ['Jarbas, parar.', 'parar'],
    ['ei Jarbas, chega!', 'parar'],
    ['Ei, Jarbas: repete?', 'repete'],
    ['  jarbas   cancela  ', 'cancela'],
    [`parar${ZWSP}`, 'parar'],
    ['Para.', 'parar'],
    ['Pare!', 'parar'],
    ['Stop', 'parar'],
    ['Jarbas, para', 'parar'],
    ['Esquece.', 'cancela'],
    ['Ei Jarbas, esquece', 'cancela'],
    ['Cancelar', 'cancela'],
    ['Para tudo!', 'cancela'],
    ['Jarbas, pode parar.', 'cancela'],
    ['PODE PARAR', 'cancela'],
  ])('%j → %s', (text, want) => {
    expect(localCommand(text)).toBe(want);
  });

  it.each([
    'parar o servidor',
    'para o servidor',
    'pode parar o servidor',
    'para tudo agora',
    'esquece o servidor',
    'pode parar parar',
    'cancela a tarefa 3',
    'repete o último comando no shell',
    'mudar autonomia para total',
    '',
    'jarbas',
    'ei jarbas',
    'ei parar',
    'parar jarbas',
    'jarbas jarbas parar',
    'oi jarbas parar',
    'parar parar',
    'cancela, repete',
    `${' '.repeat(200)}parar`,
  ])('%j is conversation', (text) => {
    expect(localCommand(text)).toBeUndefined();
  });

  it.each([
    ['Minimiza.', 'ilha'],
    ['modo ilha', 'ilha'],
    ['Jarbas, recolhe', 'ilha'],
    ['abre o Jarbas', 'abrir'],
    ['Ei Jarbas, abre a tela', 'abrir'],
  ] as const)('island mode: "%s" → %s', (text, want) => {
    expect(localCommand(text)).toBe(want);
  });

  it.each(['minimiza a janela', 'recolhe os logs', 'abre o projeto', 'abre a tela de memórias', 'ativa o modo ilha agora', 'abre'])('island mode: only the exact whole utterance, not "%s"', (text) => {
    expect(localCommand(text)).toBeUndefined();
  });

  it('never throws on a non-string', () => {
    expect(localCommand(undefined as unknown as string)).toBeUndefined();
  });
});

describe('number words (1–20 only)', () => {
  it('converts the PT-BR words, both genders and both spellings', () => {
    const words = ['um', 'dois', 'três', 'quatro', 'cinco', 'seis', 'sete', 'oito', 'nove', 'dez', 'onze', 'doze', 'treze', 'catorze', 'quinze', 'dezesseis', 'dezessete', 'dezoito', 'dezenove', 'vinte'];
    words.forEach((w, i) => expect(numberWord(w)).toBe(i + 1));
    expect(numberWord('uma')).toBe(1);
    expect(numberWord('duas')).toBe(2);
    expect(numberWord('quatorze')).toBe(14);
    expect(numberWord('dezasseis')).toBe(16);
    expect(numberWord('TRES')).toBe(3);
    expect(numberWord('vinte e um')).toBeUndefined();
    expect(numberWord('zero')).toBeUndefined();
    expect(numberWord('cem')).toBeUndefined();
  });

  it('nothing but the table', () => {
    const cyrillicE = String.fromCharCode(0x435);
    for (const w of ['toString', '__proto__', 'constructor', '3', `tr${cyrillicE}s`, '', ' ', `dois${ZWSP}`]) {
      expect(numberWord(w)).toBeUndefined();
    }
    expect(numberWord(undefined as unknown as string)).toBeUndefined();
  });
});

describe('spokenConfirm (spec §3/§5 + controller ruling 2: only `confirmo|recuso <n>`, nothing else)', () => {
  it.each([
    ['confirmo três', 'confirmo', 3],
    ['Confirmo três.', 'confirmo', 3],
    ['recuso dezessete', 'recuso', 17],
    ['Confirmo 7.', 'confirmo', 7],
    ['confirmo #7', 'confirmo', 7],
    ['recuso vinte', 'recuso', 20],
    ['  CONFIRMO   Uma!  ', 'confirmo', 1],
    ['recuso duas?', 'recuso', 2],
    ['confirmo 20', 'confirmo', 20],
    ['confirmo quatorze…', 'confirmo', 14],
  ])('%j → %s %i', (text, kind, n) => {
    expect(spokenConfirm(text)).toEqual({ kind, n });
    expect(spokenConfirmText(spokenConfirm(text)!)).toBe(`${kind} ${n}`);
  });

  it.each([
    // extra words: never converted (a failed confirmo/recuso is never sent to the brain; the controller speaks a notice)
    'confirmo três destrutivo',
    'Confirmo três destrutivo.',
    'confirmo 3 destrutivo',
    `confirmo${NBSP}três${NBSP}destrutivo`,
    'confirmo vinte e um',
    'confirmo vinte e um destrutivo',
    'eu confirmo três',
    'confirmo três por favor',
    'jarbas confirmo três',
    'confirmo três três',
    'confirmo três destrutiva',
    // out of range / malformed numbers
    'confirmo 21',
    'confirmo 0',
    'confirmo 03',
    'confirmo 100',
    'confirmo -3',
    'confirmo 3.5',
    'confirmo zero',
    'confirmo #três',
    'confirmo ##3',
    'confirmo',
    'três',
    '',
    // look-alikes and invisible characters
    `confirmo${NBSP}três`,
    `confirmo${ZWSP}três`,
    `confirmo três${ZWSP}`,
    'confirmo\tthree',
    'confirmo\ttrês',
    'confirmo\ntrês',
    `confirmo ${String.fromCharCode(0xff13)}`, // fullwidth 3
    `${String.fromCharCode(0xff43)}onfirmo três`, // fullwidth c
    `c${String.fromCharCode(0x43e)}nfirmo três`, // Cyrillic о
    `confirmo tr${String.fromCharCode(0x435)}s`, // Cyrillic е
    `confirmo 3${RLO}`,
    'confirmo, três',
    'confirmo: 3',
    // other verbs
    'aprovo três',
    'confirma três',
    'recusa três',
  ])('%j is not converted', (text) => {
    expect(spokenConfirm(text)).toBeUndefined();
  });

  it('a long input is never parsed', () => {
    expect(spokenConfirm(`confirmo três${' '.repeat(100)}`)).toBeUndefined();
    expect(spokenConfirm(undefined as unknown as string)).toBeUndefined();
  });
});

describe('spokenPermit (permission cards: the whole utterance is "permite")', () => {
  it.each(['permite', 'Permite.', '  PERMITE!  ', 'permito', 'Permitê?', 'permite…'])('%j is a permit', (text) => {
    expect(spokenPermit(text)).toBe(true);
  });

  it.each([
    'permite tudo',
    'sempre permite',
    'permit',
    'permite​',
    '​permite',
    'permite ',
    'permite, por favor',
    'permite 3',
    'permitem',
    'pеrmite', // Cyrillic е
    'permite‮',
    '',
    'confirmo 3',
  ])('%j is not a permit', (text) => {
    expect(spokenPermit(text)).toBe(false);
  });

  it('a long or non-string input is never parsed', () => {
    expect(spokenPermit(`permite${' '.repeat(100)}`)).toBe(false);
    expect(spokenPermit(undefined as unknown as string)).toBe(false);
  });
});

describe('spokenBare (Lote D: a bare yes/no, strict alphabet)', () => {
  it.each([
    ['sim', 'sim'], ['Sim.', 'sim'], ['PODE!', 'sim'], ['confirma', 'sim'], ['Confirmo', 'sim'], ['manda ver', 'sim'], ['Manda ver?', 'sim'],
    ['não', 'nao'], ['Nao.', 'nao'], ['recusa', 'nao'], ['Recuso', 'nao'],
  ] as const)('%j -> %s', (text, want) => {
    expect(spokenBare(text)).toBe(want);
  });

  it.each(['cancela', 'sim senhor', 'sim, pode', 'pode parar', 'confirmo 3', `sim${ZWSP}`, `manda${NBSP}ver`, 'sіm', 'sim 3', 'não sei', ''])('%j is not a bare answer', (text) => {
    expect(spokenBare(text)).toBeUndefined();
  });
});
