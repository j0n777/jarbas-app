import { describe, expect, it } from 'vitest';
import { quote, sanitize, sanitizeBlock } from '../src/sanitize';

describe('sanitize', () => {
  it('strips ANSI sequences and control characters', () => {
    expect(sanitize('\u001b[31mred\u001b[0m')).toBe('red');
    expect(sanitize('a\u001b]0;evil title\u0007b')).toBe('ab');
    expect(sanitize('a\u001b]0;evil\u001b' +String.fromCharCode(92) + 'b')).toBe('ab');
    expect(sanitize('a\u0007b\u0000c\u007fd\u009be')).toBe('abcde');
    expect(sanitize('line1\r\nline2\tx')).toBe('line1 line2 x');
  });

  it('truncates with an ellipsis', () => {
    expect(sanitize('x'.repeat(400), 300)).toBe(`${'x'.repeat(299)}…`);
    expect(sanitize('short', 300)).toBe('short');
  });
});

describe('sanitizeBlock and quote', () => {
  it('keeps newlines but strips escapes', () => {
    expect(sanitizeBlock('a\u001b[2Jb\r\nc\u0007\u009bd')).toBe('ab\ncd');
  });

  it('quote echoes exactly, escaping invisible characters', () => {
    expect(quote('git  status "x"')).toBe('"git  status \\"x\\""');
    expect(quote('a\u009bb\u001bc')).toBe('"a\\u009bb\\u001bc"');
  });
});

describe('invisible characters', () => {
  it('strips bidi controls and zero-width characters', () => {
    const evil = 'a‮b⁦c⁩d​e‏f﻿g؜h‌x‍y';
    expect(sanitize(evil)).toBe('abcdefghxy');
    expect(sanitizeBlock(`${evil}\nz`)).toBe('abcdefghxy\nz');
  });
});

describe('more invisible characters', () => {
  it('strips word joiner, soft hyphen and the Unicode line/paragraph separators', () => {
    const evil = 'a\u2060b\u00adc\u2028d\u2029e';
    expect(sanitize(evil)).toBe('abcde');
    expect(sanitizeBlock(`${evil}\nz`)).toBe('abcde\nz');
  });
});

describe('Tag characters, variation selectors, fillers and invisible operators', () => {
  it('strips U+E0000–E007F (invisible ASCII), variation selectors, Hangul fillers, U+180E and U+2061–2064', () => {
    const tagged = `a${'\u{E0041}\u{E0042}\u{E007F}'}b`;
    expect(sanitize(tagged)).toBe('ab');
    expect(sanitize('a️b\u{E0100}c\u{E01EF}d')).toBe('abcd');
    expect(sanitize('aㅤbᅟcᅠd᠎e')).toBe('abcde');
    expect(sanitize('a⁡b⁢c⁣d⁤e')).toBe('abcde');
    expect(sanitizeBlock(`x\u{E0041}\ny︀ㅤz`)).toBe('x\nyz');
  });
  it('keeps ordinary astral text (emoji without selectors) and the length cut', () => {
    expect(sanitize('ok 😀')).toBe('ok 😀');
    expect(sanitize(`${'\u{E0041}'.repeat(50)}abc`, 10)).toBe('abc');
  });
});
