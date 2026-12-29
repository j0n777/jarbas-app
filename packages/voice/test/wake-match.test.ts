import { describe, expect, it } from 'vitest';
import { matchesWakeWord, stripLeadingWakeToken, stripWakeWord } from '../src';

const POSITIVE = [
  'Jarbas',
  'jarbas.',
  'JARBAS!',
  'Jarvas',
  'jarbaz',
  'jabas',
  'Djarbas',
  'ei jarbas',
  'Ei, Jarbas.',
  'oi Jarbas',
  'Hey Jarbas',
  'hey, jarbas?',
  'Járbas',
  'eijarbas',
  'Jarbas, que horas são',
  'Jarvis',
];
const NEGATIVE = [
  'barbas',
  'jacaré',
  'Jacaré!',
  'garrafas',
  'jamais',
  'Jamais apague esses arquivos',
  'jabaquara',
  'carbonara',
  'jarras',
  'jarros',
  'javas',
  'Jáva',
  'ei',
  'hey você',
  '',
  '[BLANK_AUDIO]',
  'Obrigado.',
  // a look-alike letter from another script never matches
  'Jаrbas',
];

describe('matchesWakeWord (stage 2 of the two-stage wake)', () => {
  it.each(POSITIVE)('accepts %j', (t) => expect(matchesWakeWord(t)).toBe(true));
  it.each(NEGATIVE)('rejects %j', (t) => expect(matchesWakeWord(t)).toBe(false));
  it('rejects non-strings', () => expect(matchesWakeWord(undefined as never)).toBe(false));
});

describe('stripLeadingWakeToken (the one-breath path)', () => {
  it.each([
    ['Jarbas, quantas sessões eu tenho abertas?', 'Quantas sessões eu tenho abertas?'],
    ['Jaarbas, que horas são?', 'Que horas são?'],
    ['Jarvas que horas são', 'Que horas são'],
    ['Ei, Jarbas! abre o terminal', 'Abre o terminal'],
    ['Hey Jarbas, o que você consegue fazer?', 'O que você consegue fazer?'],
    ['Jarbas.', ''],
  ])('%j → %j', (t, want) => expect(stripLeadingWakeToken(t)).toBe(want));

  it.each(['Jamais apague esses arquivos', 'Apague isso, Jarbas', 'Barbas quantas sessões', 'Ei você, Jarbas', '', 'Jаrbas abre'])('%j does not start with the wake word', (t) =>
    expect(stripLeadingWakeToken(t)).toBeUndefined(),
  );

  it('stripWakeWord (normal turns) is unchanged: its allow-list only', () => {
    expect(stripWakeWord('Jarbas, que dia é hoje?')).toBe('Que dia é hoje?');
    expect(stripWakeWord('Jamais apague esses arquivos')).toBe('Jamais apague esses arquivos');
    expect(stripWakeWord('Jabas, que dia é hoje?')).toBe('Jabas, que dia é hoje?');
  });
});

describe('stripLeadingWakeToken: common calls before the wake word', () => {
  it('accepts up to two greetings ("E aí, Jarbas", "Ô Jarbas", "Opa, Jarbas")', async () => {
    const { stripLeadingWakeToken } = await import('../src/wake-match');
    expect(stripLeadingWakeToken('E aí, Jarbas, toca música.')).toBe('Toca música.');
    expect(stripLeadingWakeToken('O Jarbas é legal.')).toBeUndefined(); // talk about him, not a call
    expect(stripLeadingWakeToken('Opa, Jarbas.')).toBe('');
    expect(stripLeadingWakeToken('Fala Jarbas')).toBe('');
    expect(stripLeadingWakeToken('Ontem eu falei com o Jarbas.')).toBeUndefined();
    expect(stripLeadingWakeToken('Tá respondendo ao Jarbas.')).toBeUndefined();
  });
});

describe('exact mode (a candidate stage 1 barely heard: only the plain word counts)', () => {
  it.each(['Jarbas', 'jarbas.', 'Ei, Jarbas.', 'eijarbas', 'Hey Jarbas', 'Jarbas, que horas são'])('accepts %j', (t) => expect(matchesWakeWord(t, { exact: true })).toBe(true));
  it.each(['Jarvas', 'jarbaz', 'jabas', 'Jarvis', 'Jares', 'Djarbas', 'Jaarbas', 'barbas', 'Jamais'])('rejects %j', (t) => expect(matchesWakeWord(t, { exact: true })).toBe(false));
  it('the leading-word path obeys it: "Jarbas, abre" passes, "Jarvas, abre" and "Apague, Jarbas" do not', () => {
    expect(stripLeadingWakeToken('Jarbas, abre o terminal', { exact: true })).toBe('Abre o terminal');
    expect(stripLeadingWakeToken('Jarvas, abre o terminal', { exact: true })).toBeUndefined();
    expect(stripLeadingWakeToken('Apague isso, Jarbas', { exact: true })).toBeUndefined();
    expect(stripLeadingWakeToken('Jarvas, abre o terminal')).toBe('Abre o terminal');
  });
});
