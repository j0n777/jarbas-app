import { describe, expect, it } from 'vitest';
import { foldText, safeCut, sanitizeSpoken } from '../src/text';
import {
  PARTIAL_MAX,
  TRANSCRIPT_MAX,
  WHISPER_HALLUCINATIONS,
  WHISPER_PROMPT,
  WHISPER_PROMPT_MAX,
  whisperPrompt,
  stripWakeWord,
  WAKE_SPELLINGS,
  WHISPER_STDOUT_MAX,
  cleanTranscript,
  confirmBody,
  isWakeWord,
  isHallucination,
  judgeTranscript,
  parseWhisperOutput,
} from '../src/whisper-output';

describe('parseWhisperOutput', () => {
  it.each([
    ['normal (-nt)', ' Abre uma sessão do Claude no infra.\n', 'Abre uma sessão do Claude no infra.'],
    ['empty', '', ''],
    ['only blank lines', '\n\n  \n', ''],
    ['with timestamps', '[00:00:00.000 --> 00:00:02.500]   Abre uma sessão\n[00:00:02.500 --> 00:00:04.000]   do Claude.\n', 'Abre uma sessão do Claude.'],
    ['truncated mid-timestamp', '[00:00:00.000 --> 00:00:01.500]   abre o terminal\n[00:00:01.5', 'abre o terminal'],
    ['blank audio and music markers', '[BLANK_AUDIO]\n(música)\n[Música]\n♪ ♪\n', ''],
    ['CRLF', 'linha um\r\nlinha dois\r\n', 'linha um linha dois'],
  ])('%s', (_name, stdout, want) => {
    expect(parseWhisperOutput(stdout)).toBe(want);
  });

  it.each([
    ['bracket tags inside a line', 'abre [BLANK_AUDIO] o terminal [Música]', 'abre o terminal'],
    ['timestamp then a tag', '[00:00:00.000 --> 00:00:01.000]  [Aplausos]\n[00:00:01.000 --> 00:00:02.000]  ok\n', 'ok'],
    ['lone CR as a line break', 'um\rdois', 'um dois'],
    ['tabs and runs of spaces', '  um\t\t dois   três  ', 'um dois três'],
    ['an unclosed bracket drops the rest of that line only', 'abre o [00:00:0\nterminal', 'abre o terminal'],
    ['a bracket that never closes nearby stays literal', `a [${'x'.repeat(100)}] b`, `a [${'x'.repeat(100)}] b`],
    ['parenthesised text inside speech is kept', 'abre o (segundo) terminal', 'abre o (segundo) terminal'],
  ])('%s', (_name, stdout, want) => {
    expect(parseWhisperOutput(stdout)).toBe(want);
  });

  it('caps the input it looks at', () => {
    const out = parseWhisperOutput('a '.repeat(WHISPER_STDOUT_MAX));
    expect(out.length).toBeLessThanOrEqual(WHISPER_STDOUT_MAX);
    expect(out.startsWith('a a a')).toBe(true);
  });
});

describe('hallucinations on silence (spec §3)', () => {
  it.each(['Legendas pela comunidade Amara.org', 'Obrigado.', 'obrigado', 'Tchau.', ' TCHAU! ', 'Obrigada.', 'Tchau, tchau.', 'Obrigado por assistir.', 'Inscreva-se no canal'])(
    '%j alone is discarded',
    (t) => {
      expect(isHallucination(t)).toBe(true);
      expect(cleanTranscript(t)).toBeUndefined();
    },
  );

  it.each(['Obrigado pela ajuda, Jarbas.', 'tchau, desliga o terminal', 'confirmo 3'])('%j is real speech', (t) => {
    expect(isHallucination(t)).toBe(false);
    expect(cleanTranscript(t)).toBe(t);
  });

  it('empty and blank outputs are discarded', () => {
    expect(cleanTranscript('')).toBeUndefined();
    expect(cleanTranscript('[BLANK_AUDIO]\n')).toBeUndefined();
    expect(cleanTranscript('[00:00:00.000 --> 00:00:01.000]   Obrigado.\n')).toBeUndefined();
  });

  it('judgeTranscript says why a transcript is discarded (the turn diagnostics code)', () => {
    expect(judgeTranscript('')).toEqual({ outcome: 'empty' });
    expect(judgeTranscript('[BLANK_AUDIO]\n')).toEqual({ outcome: 'empty' });
    expect(judgeTranscript('[00:00:00.000 --> 00:00:01.000]   Obrigado.\n')).toEqual({ outcome: 'hallucination' });
    expect(judgeTranscript(' Abre o terminal.\n')).toEqual({ outcome: 'ok', text: 'Abre o terminal.' });
  });

  it.each([
    'Obrigado. Tchau.',
    '[00:00:00.000 --> 00:00:02.000]   Legendas pela comunidade Amara.org\n[00:00:02.000 --> 00:00:03.000]   Obrigado.\n',
    'OBRIGADO POR​ ASSISTIR',
    'Até a próxima! Inscreva-se no canal.',
    'Tchau tchau tchau',
    'ＯＢＲＩＧＡＤＯ．', // fullwidth (NFKC)
  ])('a transcript made only of table entries is discarded: %j', (t) => {
    expect(cleanTranscript(t)).toBeUndefined();
  });

  it.each(['Obrigado, Jarbas.', 'obrigado tchau jarbas', 'Amara.org', 'por assistir'])('%j is not only table entries', (t) => {
    expect(isHallucination(t)).toBe(false);
  });

  it('the table is fixed and every entry matches itself', () => {
    expect(Object.isFrozen(WHISPER_HALLUCINATIONS)).toBe(true);
    for (const h of WHISPER_HALLUCINATIONS) expect(isHallucination(h)).toBe(true);
  });

  it('long text is never a hallucination (and stays fast)', () => {
    expect(isHallucination('obrigado '.repeat(100_000))).toBe(false);
  });
});

describe('UI sanitization of the transcript', () => {
  it('controls, bidi and invisible marks become spaces; NBSP too', () => {
    expect(sanitizeSpoken('abre‮ o\u0007 term​inal')).toBe('abre o term inal');
    expect(sanitizeSpoken('confirmo 3 destrutivo')).toBe('confirmo 3 destrutivo');
    expect(cleanTranscript('  confirmo 3  ')).toBe('confirmo 3');
  });

  it('NFKC, C1 controls, isolates, tag characters, variation selectors and separators', () => {
    expect(sanitizeSpoken('ｃｏｎｆｉｒｍｏ　３')).toBe('confirmo 3');
    expect(sanitizeSpoken('a\u0085b\u009bc⁦d⁩e\u{e0041}f️g h i﻿j­k؜l͏m')).toBe(
      'a b c d e f g h i j k l m',
    );
    expect(sanitizeSpoken('\u001b[31mvermelho\u001b[0m')).toBe('[31mvermelho [0m');
    expect(sanitizeSpoken('')).toBe('');
    expect(sanitizeSpoken(' ​ \t')).toBe('');
  });

  it('lone surrogates come out as U+FFFD (review M2)', () => {
    const cc = (code: number) => String.fromCharCode(code);
    expect(sanitizeSpoken(`a${cc(0xd800)}b${cc(0xdc00)}`)).toBe(`a${cc(0xfffd)}b${cc(0xfffd)}`);
    expect(sanitizeSpoken('😀')).toBe('😀');
  });

  it('an ANSI escape in whisper output is dropped, not taken for an unclosed tag', () => {
    const esc = String.fromCharCode(0x1b);
    expect(parseWhisperOutput(`${esc}[31mvermelho${esc}[0m e o resto`)).toBe('vermelho e o resto');
    expect(parseWhisperOutput(`abre ${esc}[1;32mo terminal [BLANK_AUDIO]`)).toBe('abre o terminal');
    expect(parseWhisperOutput(`fim ${esc}[`)).toBe('fim');
  });

  it('keeps ordinary Portuguese text and emoji intact', () => {
    expect(sanitizeSpoken('Ação — “você” está aí? 😀')).toBe('Ação — “você” está aí? 😀');
  });

  it('bounded to 20 000 characters (partials to 500)', () => {
    expect(cleanTranscript(`${'palavra '.repeat(4000)}`)!.length).toBeLessThanOrEqual(TRANSCRIPT_MAX);
    expect(PARTIAL_MAX).toBe(500);
    expect(safeCut('a😀', 2)).toBe('a');
  });

  it('foldText matches the core one (accents and case)', () => {
    expect(foldText('Silêncio CONFIRMO Três')).toBe('silencio confirmo tres');
  });

  it('the domain prompt names the project terms', () => {
    for (const t of ['Jarbas', 'Claude Code', 'opencode', 'Codex', 'sessão', 'Hermes', 'confirmo', 'recuso', 'pnpm', 'commit', 'branch', 'merge', 'pull request']) expect(WHISPER_PROMPT).toContain(t);
  });

  it('fix voz-real: stripWakeWord drops one leading wake word (the turn now carries it), tolerant to Whisper spellings', () => {
    for (const [said, left] of [
      ['Jarbas, que dia é hoje?', 'Que dia é hoje?'],
      ['Jarbas. Que horas são?', 'Que horas são?'],
      ['Jarbas... que horas são?', 'Que horas são?'],
      ['Jarbas… que horas são?', 'Que horas são?'],
      ['Ei Jarbas, quantas sessões estão rodando agora?', 'Quantas sessões estão rodando agora?'],
      ['ei, Jarbas! abre o Claude Code', 'Abre o Claude Code'],
      ['Jarvis, que dia é hoje?', 'Que dia é hoje?'],
      // what small actually printed in the real loop
      ['Jaarbas, quantas sessões estão rodando?', 'Quantas sessões estão rodando?'],
      ['Jares, qual é a capital da França?', 'Qual é a capital da França?'],
      ['de Jervas. Que dia é hoje?', 'de Jervas. Que dia é hoje?'],
      ['Jervas. Que dia é hoje?', 'Que dia é hoje?'],
      ['E Jares, quantas sessões', 'Quantas sessões'],
      ['Em Jairbas, quantas sessões', 'Quantas sessões'],
      ['E agora, que dia', 'E agora, que dia'],
      ['Barbas, que dia', 'Barbas, que dia'],
      ['Jardim de casa', 'Jardim de casa'],
      ['Jarra de água', 'Jarra de água'],
      ['JARBÁS que dia é hoje', 'Que dia é hoje'],
      ['  Jarbas, repete.', 'Repete.'],
      ['Jarbas.', ''],
      ['Ei, Jarbas.', ''],
      ['Jarbas, Jarbas, para', 'Jarbas, para'],
      ['que dia é hoje', 'que dia é hoje'],
      ['Jarbasinho é legal', 'Jarbasinho é legal'],
      ['O Jarbas é legal', 'O Jarbas é legal'],
      ['Eita, que dia', 'Eita, que dia'],
    ] as const)
      expect(stripWakeWord(said), said).toBe(left);
  });

  it('review r1: only allow-listed spellings are the wake word — Portuguese words that look like it are never stripped', () => {
    for (const said of [
      'Jamais apague esses arquivos',
      'Jamais confirmo três',
      'Juras que terminou?',
      'Jantas comigo?',
      'Jarras de vidro',
      'Jarros confirmo 3',
      'Javas confirmo 3',
      'Jabas confirmo 3',
      'Ei, jamais faça isso',
      'Jаrbas, que dia é hoje?', // Cyrillic а: not the wake word
    ])
      expect(stripWakeWord(said), said).toBe(said);
    for (const w of ['Jarbas', 'JARBÁS', 'Jaarbas', 'Jarvas', 'Jarvis', 'Jervas', 'Jares', 'Jarbis', 'Jairbas']) expect(isWakeWord(w), w).toBe(true);
    for (const w of ['Jamais', 'Juras', 'Jantas', 'Jarras', 'Jarros', 'Javas', 'Jabas', 'Barbas', 'Jаrbas', 'jardim']) expect(isWakeWord(w), w).toBe(false);
    expect([...WAKE_SPELLINGS].every((w) => w === foldText(w))).toBe(true);
  });

  it('review r1: confirmBody drops at most ONE leading wake word, optionally after "ei" — no other greeting', () => {
    for (const [said, body] of [
      ['jarbas, confirmo 3', 'confirmo 3'],
      ['Jarbas. Confirmo três.', 'Confirmo três.'],
      ['ei jarbas, confirmo 3', 'confirmo 3'],
      ['Ei, Jarvis confirmo 3', 'confirmo 3'],
      ['jarbas, jarbas, confirmo 3', 'jarbas, confirmo 3'],
      ['ok jarbas, confirmo 3', 'ok jarbas, confirmo 3'],
      ['hey jarbas confirmo 3', 'hey jarbas confirmo 3'],
      ['olá jarbas confirmo 3', 'olá jarbas confirmo 3'],
      ['e jarbas confirmo 3', 'e jarbas confirmo 3'],
      ['Jamais confirmo três', 'Jamais confirmo três'],
      ['confirmo 3', 'confirmo 3'],
    ] as const)
      expect(confirmBody(said), said).toBe(body);
  });

  it('stays linear on hostile output', () => {
    const t = performance.now();
    parseWhisperOutput(`[${'0'.repeat(50_000)}\n`.repeat(20));
    parseWhisperOutput(`${'['.repeat(100_000)}`);
    parseWhisperOutput(`${'['.repeat(100_000)}]`);
    parseWhisperOutput(`${'[]'.repeat(100_000)}`);
    parseWhisperOutput(`${'(\n'.repeat(100_000)}`);
    cleanTranscript(`${'​'.repeat(200_000)}`);
    cleanTranscript(`${'tchau '.repeat(30_000)}`);
    expect(performance.now() - t).toBeLessThan(500);
  });
});

describe('whisperPrompt: the session names join the vocabulary', () => {
  it('no names: the fixed prompt, unchanged', () => {
    expect(whisperPrompt([])).toBe(WHISPER_PROMPT);
    expect(whisperPrompt(['', '   ', '!!!'])).toBe(WHISPER_PROMPT);
  });

  it('adds the names, deduplicated, as plain words (no line breaks, quotes or symbols)', () => {
    expect(whisperPrompt(['nf7 alpha', 'NF7 Alpha', 'loja\r\n--boundary "x"'])).toBe(`${WHISPER_PROMPT} nf7 alpha, loja --boundary x.`);
  });

  it('a title cannot push the confirmation words or the wake word into the vocabulary', () => {
    expect(whisperPrompt(['confirmo 3', 'Jarbas recuso', 'infra Jarvis'])).toBe(`${WHISPER_PROMPT} 3, infra.`);
  });

  it('is bounded: long titles are cut and the whole prompt stays within the limit', () => {
    const many = Array.from({ length: 500 }, (_, i) => `sessao numero ${i} ${'x'.repeat(200)}`);
    const p = whisperPrompt(many);
    expect(p.length).toBeLessThanOrEqual(WHISPER_PROMPT_MAX);
    expect(p).toContain('sessao numero 0');
    expect(p).not.toContain('x'.repeat(41));
  });
});
