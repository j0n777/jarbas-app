import { MEDIA_KEY_ACTIONS } from '@jarbas/brain';
import { describe, expect, it } from 'vitest';
import {
  buildKeyCommand,
  buildSpotifyCommand,
  createBrainMediaPort,
  MEDIA_KEY_CODES,
  MEDIA_UNSUPPORTED,
  type MediaCommand,
  spotifySearchUri,
} from '../src/brain-media';

// A FAKE runner: no key is ever pressed and no app is ever opened in these tests.
function world(o: { platform?: NodeJS.Platform; fail?: boolean } = {}) {
  const runs: MediaCommand[] = [];
  const audits: { actor: string; action: string; detail: Record<string, unknown> }[] = [];
  const port = createBrainMediaPort({
    audit: (actor, action, detail) => audits.push({ actor, action, detail }),
    run: async (cmd) => {
      runs.push(cmd);
      if (o.fail) throw new Error('boom: C:\\secret\\path');
    },
    platform: o.platform ?? 'win32',
    env: { SystemRoot: 'C:\\Windows' },
  });
  return { port, runs, audits };
}
const decode = (b64: string) => Buffer.from(b64, 'base64').toString('utf16le');

describe('media key whitelist', () => {
  it('maps exactly the six keys to their Windows virtual-key codes', () => {
    expect(MEDIA_KEY_CODES).toEqual({ tocar_pausar: 0xb3, proxima: 0xb0, anterior: 0xb1, volume_mais: 0xaf, volume_menos: 0xae, mudo: 0xad });
    expect(Object.keys(MEDIA_KEY_CODES).sort()).toEqual([...MEDIA_KEY_ACTIONS].sort());
  });

  it('refuses any action outside the table and any count outside 1–10', () => {
    for (const a of ['spotify_buscar', 'calc', '0xB3', '', '__proto__', 'constructor', 'toString', 'tocar_pausar; calc']) {
      expect(() => buildKeyCommand(a, 1), a).toThrow('pedido de mídia inválido');
    }
    for (const n of [0, 11, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => buildKeyCommand('volume_mais', n), String(n)).toThrow('pedido de mídia inválido');
    }
  });

  it('every key builds a fixed command: absolute powershell, fixed flags, the script is the only encoded argument, its only variables are the code and the count', () => {
    for (const action of MEDIA_KEY_ACTIONS) {
      const c = buildKeyCommand(action, 3, { SystemRoot: 'C:\\Windows' });
      expect(c.file).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
      expect(c.args.slice(0, 4)).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
      expect(c.args).toHaveLength(5);
      const script = decode(c.args[4]!);
      expect(script).toBe(c.script);
      const hex = `0x${MEDIA_KEY_CODES[action].toString(16).toUpperCase()}`;
      expect(script).toContain(`1..3 | ForEach-Object`);
      expect(script.split(hex).length - 1).toBe(2); // key down + key up, nothing else carries the code
      // the same script for every key once the two variables are blanked out
      expect(script.replaceAll(hex, 'KEY').replace('1..3', '1..N')).toBe(buildKeyCommand('tocar_pausar', 3).script.replaceAll('0xB3', 'KEY').replace('1..3', '1..N'));
    }
  });

  it('a hostile SystemRoot is refused (it would become the executable path)', () => {
    for (const root of ['C:\\Windows" & calc', 'C:\\Windows;calc', '\\\\evil\\share', 'C:\\Win dows', '']) {
      expect(() => buildKeyCommand('mudo', 1, { SystemRoot: root }), root).toThrow();
    }
  });
});

describe('Spotify search URI', () => {
  it('encodes text down to unreserved characters and %', () => {
    expect(spotifySearchUri('Legião Urbana')).toBe('spotify:search:Legi%C3%A3o%20Urbana');
    expect(spotifySearchUri("rock's (live)! *")).toBe('spotify:search:rock%27s%20%28live%29%21%20%2A');
  });

  it('injection attempts stay inside the URI: no quote, space, ampersand, semicolon, caret or percent-free metacharacter survives', () => {
    for (const evil of ['"; calc', '& calc.exe', '| whoami', '^&', '`calc`', '$(calc)', '%PATH%', '\\..\\..\\x', '" --flag', 'a\nb&c', '<script>', "' OR '1'='1", 'file:///c:/x', 'spotify:search:x\u0000y']) {
      const uri = spotifySearchUri(evil);
      expect(uri.startsWith('spotify:search:'), evil).toBe(true);
      expect(uri.slice('spotify:search:'.length), evil).toMatch(/^[A-Za-z0-9\-_.~%]+$/);
      const cmd = buildSpotifyCommand(evil, { SystemRoot: 'C:\\Windows' });
      expect(cmd.args, evil).toEqual(['url.dll,FileProtocolHandler', uri]);
    }
    expect(spotifySearchUri('"; calc')).toBe('spotify:search:%22%3B%20calc');
  });

  it('length cap: at most 120 characters of text are encoded; control characters are dropped; empty is refused', () => {
    expect(spotifySearchUri('a'.repeat(500))).toBe(`spotify:search:${'a'.repeat(120)}`);
    expect(spotifySearchUri('a\u0000b\u0007c\u202Ed')).toBe('spotify:search:abcd');
    for (const empty of ['', '   ', '\u0000\u0007', '\u200B']) expect(() => spotifySearchUri(empty)).toThrow('pedido de mídia inválido');
  });

  it('a lone surrogate cannot crash the encoder: a fixed error', () => {
    try {
      expect(spotifySearchUri('ab\ud800')).toMatch(/^spotify:search:[A-Za-z0-9\-_.~%]+$/);
    } catch (e) {
      expect((e as Error).message).toBe('pedido de mídia inválido');
    }
  });

  it('the opener is rundll32 with exactly two fixed-shape arguments (no shell, no cmd /c start)', () => {
    const c = buildSpotifyCommand('Legião Urbana', { SystemRoot: 'C:\\Windows' });
    expect(c.file).toBe('C:\\Windows\\System32\\rundll32.exe');
    expect(c.args).toEqual(['url.dll,FileProtocolHandler', 'spotify:search:Legi%C3%A3o%20Urbana']);
  });
});

describe('brain media port (fake runner)', () => {
  it('a key: one run with the fixed command, audited by action name only', async () => {
    const { port, runs, audits } = world();
    await port.key('volume_mais', 5);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.file).toMatch(/powershell\.exe$/);
    expect(audits).toEqual([{ actor: 'brain', action: 'brain_midia', detail: { acao: 'volume_mais', ok: true } }]);
  });

  it('a search: one run, the audit has the action and the outcome — never the text', async () => {
    const { port, runs, audits } = world();
    await port.spotifySearch('Legião Urbana secreta');
    expect(runs).toHaveLength(1);
    expect(runs[0]!.args[1]).toBe('spotify:search:Legi%C3%A3o%20Urbana%20secreta');
    expect(audits).toEqual([{ actor: 'brain', action: 'brain_midia', detail: { acao: 'spotify_buscar', ok: true } }]);
    const log = JSON.stringify(audits);
    expect(log).not.toContain('Legi');
    expect(log).not.toContain('secreta');
  });

  it('not Windows: "não suportado neste sistema", nothing runs, audited as unsupported', async () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const { port, runs, audits } = world({ platform });
      await expect(port.key('mudo', 1)).rejects.toThrow(MEDIA_UNSUPPORTED);
      await expect(port.spotifySearch('x')).rejects.toThrow(MEDIA_UNSUPPORTED);
      expect(runs).toEqual([]);
      expect(audits.map((a) => a.detail)).toEqual([
        { acao: 'mudo', ok: false, code: 'unsupported' },
        { acao: 'spotify_buscar', ok: false, code: 'unsupported' },
      ]);
    }
  });

  it('a failing run: a fixed PT-BR reason (never the process error or a path), audited as failed', async () => {
    const { port, audits } = world({ fail: true });
    await expect(port.key('proxima', 1)).rejects.toThrow('não consegui enviar a tecla de mídia');
    await expect(port.spotifySearch('x')).rejects.toThrow('não consegui abrir o Spotify');
    expect(JSON.stringify(audits)).not.toContain('secret');
    expect(audits.map((a) => a.detail)).toEqual([
      { acao: 'proxima', ok: false, code: 'failed' },
      { acao: 'spotify_buscar', ok: false, code: 'failed' },
    ]);
  });

  it('an invalid request never reaches the runner', async () => {
    const { port, runs } = world();
    await expect(port.key('calc' as never, 1)).rejects.toThrow('pedido de mídia inválido');
    await expect(port.key('mudo', 99)).rejects.toThrow('pedido de mídia inválido');
    await expect(port.spotifySearch('   ')).rejects.toThrow('pedido de mídia inválido');
    expect(runs).toEqual([]);
  });
});
