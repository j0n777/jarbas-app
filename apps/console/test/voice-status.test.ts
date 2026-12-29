import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { VoiceItemSpec } from '@jarbas/voice';
import { afterAll, describe, expect, it } from 'vitest';
import { consoleDataDir, voiceStatus } from '../src/voice-status';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-console-voice-'));
afterAll(() => fs.rmSync(dataDir, { recursive: true, force: true }));
const voiceDir = path.join(dataDir, 'voice');
const specs: VoiceItemSpec[] = [
  { id: 'ggml-small', engine: 'whisper', role: 'model', label: 'Whisper small (padrão)', url: 'https://huggingface.co/x/ggml-small.bin', bytes: 5, sha256: 'a'.repeat(64), kind: 'file', dest: 'models/ggml-small.bin', model: 'small' },
  { id: 'ggml-tiny', engine: 'whisper', role: 'model', label: 'Whisper tiny', url: 'https://huggingface.co/x/ggml-tiny.bin', bytes: 9, sha256: 'b'.repeat(64), kind: 'file', dest: 'models/ggml-tiny.bin', model: 'tiny' },
  {
    id: 'piper',
    engine: 'piper',
    role: 'piper',
    label: 'Piper',
    url: 'https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_windows_amd64.zip',
    bytes: 1,
    sha256: 'c'.repeat(64),
    kind: 'zip',
    dest: 'engines/piper',
    exe: 'piper/piper.exe',
    treeSha256: 'd'.repeat(64),
  },
];

describe('pnpm console → voice status', () => {
  it('without the app: says so; lists every item with its pinned URL and hash, present or missing', async () => {
    fs.mkdirSync(path.join(voiceDir, 'models'), { recursive: true });
    fs.writeFileSync(path.join(voiceDir, 'models', 'ggml-small.bin'), '12345');
    fs.writeFileSync(path.join(voiceDir, 'models', 'ggml-tiny.bin'), '123');
    const out = (await voiceStatus(dataDir, { specs })).join('\n');
    expect(out).toContain('o app não registrou estado');
    expect(out).toContain(`ggml-small  presente (tamanho confere)  sha256 ${'a'.repeat(64)}`);
    expect(out).toContain('ggml-tiny  tamanho diferente');
    expect(out).toContain(`piper  faltando  sha256 ${'c'.repeat(64)}  árvore ${'d'.repeat(64)}`);
    expect(out).toContain('https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_windows_amd64.zip');
  });

  it('an extracted archive with its executable is "extraído"; without it "incompleto"', async () => {
    fs.mkdirSync(path.join(voiceDir, 'engines', 'piper', 'piper'), { recursive: true });
    expect((await voiceStatus(dataDir, { specs })).join('\n')).toContain('piper  incompleto');
    fs.writeFileSync(path.join(voiceDir, 'engines', 'piper', 'piper', 'piper.exe'), 'x');
    expect((await voiceStatus(dataDir, { specs })).join('\n')).toContain('piper  extraído');
  });

  it('with a live app: its phase, mic and engines; a dead pid is "last known"', async () => {
    const status = { pid: 4242, updatedAt: 1000, phase: 'listening', mic: 'listening', enabled: true, muted: false, engines: { whisper: 'ready', piper: 'error', wake: 'missing' }, cpuFallback: true };
    fs.writeFileSync(path.join(voiceDir, 'status.json'), JSON.stringify(status));
    const live = (await voiceStatus(dataDir, { specs, isAlive: () => true, now: () => 2000 })).join('\n');
    expect(live).toContain('estado: ouvindo · microfone ouvindo');
    expect(live).not.toContain('último estado conhecido');
    expect(live).toContain('whisper pronto · piper erro · palavra faltando');
    expect(live).toContain('transcrição em CPU');
    const dead = (await voiceStatus(dataDir, { specs, isAlive: () => false })).join('\n');
    expect(dead).toContain('último estado conhecido (o app não está rodando)');
    const off = { ...status, enabled: false, phase: 'off', mic: 'off', muted: true, cpuFallback: false };
    fs.writeFileSync(path.join(voiceDir, 'status.json'), JSON.stringify(off));
    const o = (await voiceStatus(dataDir, { specs, isAlive: () => true })).join('\n');
    expect(o).toContain('estado: desligada · microfone desligado (mudo)');
    expect(o).not.toContain('transcrição em CPU');
  });

  it('a status file with extra keys (text) or broken JSON is ignored', async () => {
    fs.writeFileSync(path.join(voiceDir, 'status.json'), JSON.stringify({ pid: 1, heard: 'segredo' }));
    let out = (await voiceStatus(dataDir, { specs })).join('\n');
    expect(out).toContain('o app não registrou estado');
    expect(out).not.toContain('segredo');
    fs.writeFileSync(path.join(voiceDir, 'status.json'), '{"pid": 1, "pha');
    out = (await voiceStatus(dataDir, { specs })).join('\n');
    expect(out).toContain('o app não registrou estado');
  });

  it('read-only: nothing is created or changed under the data dir', async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-console-voice-ro-'));
    try {
      const out = (await voiceStatus(empty, { specs })).join('\n');
      expect(out).toContain('ggml-small  faltando');
      expect(fs.readdirSync(empty)).toEqual([]);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });

  it('the default table is this platform’s (itemsFor)', async () => {
    const out = await voiceStatus(dataDir, { isAlive: () => false });
    if (process.platform === 'win32' && process.arch === 'x64') expect(out.join('\n')).toContain('ggml-medium');
    expect(out[0]).toBe('Voz do Jarbas');
  });

  it('the data dir: --data-dir as forwarded to the daemon, else the platform default', () => {
    expect(consoleDataDir(['--data-dir', 'C:/x/data'], 'D:/default')).toBe('C:/x/data');
    expect(consoleDataDir(['--', '--data-dir', 'C:/y'], 'D:/default')).toBe('C:/y');
    expect(consoleDataDir(['--data-dir=C:/z'], 'D:/default')).toBe('C:/z');
    expect(consoleDataDir([], 'D:/default')).toBe('D:/default');
    expect(consoleDataDir(['--outra', 'x'], 'D:/default')).toBe('D:/default');
  });
});
