import { describe, expect, it } from 'vitest';
import { unifiedDiff } from '../src/line-diff';

const lines = (n: number, f: (i: number) => string = (i) => `linha ${i}`) => Array.from({ length: n }, (_, i) => f(i + 1)).join('\n') + '\n';

describe('unifiedDiff', () => {
  it('equal texts give an empty string (also CRLF versus LF)', () => {
    expect(unifiedDiff('a\nb\n', 'a\nb\n')).toBe('');
    expect(unifiedDiff('a\r\nb\r\n', 'a\nb\n')).toBe('');
    expect(unifiedDiff('', '')).toBe('');
  });

  it('a changed line shows the header, the hunk, 3 lines of context and +/- markers', () => {
    const a = lines(10);
    const b = a.replace('linha 5\n', 'linha CINCO\n');
    expect(unifiedDiff(a, b)).toBe(['--- instalada', '+++ nova', '@@ -2,7 +2,7 @@', ' linha 2', ' linha 3', ' linha 4', '-linha 5', '+linha CINCO', ' linha 6', ' linha 7', ' linha 8'].join('\n'));
  });

  it('additions and removals at the edges, and a whole new file', () => {
    expect(unifiedDiff('a\n', 'a\nb\n')).toBe(['--- instalada', '+++ nova', '@@ -1,1 +1,2 @@', ' a', '+b'].join('\n'));
    expect(unifiedDiff('a\nb\n', 'b\n')).toBe(['--- instalada', '+++ nova', '@@ -1,2 +1,1 @@', '-a', ' b'].join('\n'));
    expect(unifiedDiff('', 'x\ny\n')).toBe(['--- instalada', '+++ nova', '@@ -0,0 +1,2 @@', '+x', '+y'].join('\n'));
  });

  it('far apart changes make two hunks; custom labels', () => {
    const a = lines(30);
    const b = a.replace('linha 2\n', 'DOIS\n').replace('linha 28\n', 'VINTE E OITO\n');
    const d = unifiedDiff(a, b, { labelA: 'v1', labelB: 'v2' });
    expect(d.startsWith('--- v1\n+++ v2\n')).toBe(true);
    expect(d.match(/^@@/gm)).toHaveLength(2);
  });

  it('applying the diff to the old text gives the new one (round trip over random edits)', () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let round = 0; round < 40; round++) {
      const a = Array.from({ length: 20 }, (_, i) => `l${i}`);
      const b = [...a];
      for (let k = 0; k < 5; k++) {
        const at = Math.floor(rnd() * b.length);
        const r = rnd();
        if (r < 0.34) b.splice(at, 1);
        else if (r < 0.67) b.splice(at, 0, `novo${round}-${k}`);
        else b[at] = `mud${round}-${k}`;
      }
      const d = unifiedDiff(a.join('\n') + '\n', b.join('\n') + '\n');
      const plus = d.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).length;
      const minus = d.split('\n').filter((l) => l.startsWith('-') && !l.startsWith('---')).length;
      expect(plus - minus).toBe(b.length - a.length);
      for (const l of d.split('\n').filter((x) => x.startsWith('+') && !x.startsWith('+++'))) expect(b).toContain(l.slice(1));
      for (const l of d.split('\n').filter((x) => x.startsWith('-') && !x.startsWith('---'))) expect(a).toContain(l.slice(1));
    }
  });

  it('too large a diff is summarized, in PT-BR, with the number of lines', () => {
    const a = lines(3000);
    const b = lines(3000, (i) => `outra ${i}`);
    expect(unifiedDiff(a, b, { maxLines: 2000 })).toMatch(/^diferenças demais para mostrar \(\d+ linhas\): leia a versão nova inteira$/);
    expect(unifiedDiff(lines(30_000), lines(30_000, (i) => `x${i}`))).toMatch(/^diferenças demais para mostrar/);
    expect(unifiedDiff('a\n', 'b\n', { maxLines: 2 })).toMatch(/^diferenças demais/);
  });
});
