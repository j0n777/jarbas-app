import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { fakeEngineSet } from '../../src/main/voice/fake-gate';
import { PIPER_DISCARD_MAX_MS, PIPER_LINE_MAX, PiperEngine, piperArgs, piperHungWaitMs, piperLine } from '../../src/main/voice/piper';
import { runDirOf } from '../../src/main/voice/runner';

const fixtures = path.resolve(__dirname, '../fixtures/voice');
const voiceDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-voice-piper-')), 'voice');
const cwd = runDirOf(voiceDir, 'piper');
const markers = path.join(voiceDir, 'run');
fs.mkdirSync(markers, { recursive: true });
const engines: PiperEngine[] = [];
afterAll(async () => {
  for (const p of engines) await p.stop();
  fs.rmSync(path.dirname(voiceDir), { recursive: true, force: true, maxRetries: 5 });
});
/** The lengths of the stdin lines the fake piper received, in order. */
const lines = (): number[] => {
  try {
    return fs.readFileSync(path.join(markers, 'fake-piper-lines.txt'), 'utf8').trim().split('\n').filter(Boolean).map(Number);
  } catch {
    return [];
  }
};
const resetLines = () => fs.rmSync(path.join(markers, 'fake-piper-lines.txt'), { force: true });

function setup(o: { voice?: 'pt_BR-faber-medium' | 'pt_BR-edresson-low' } = {}) {
  const set = fakeEngineSet(fixtures);
  const got: { samples: number; rate: number }[] = [];
  const p = new PiperEngine({ cmd: () => set.piper, voice: () => set.voices[o.voice ?? 'pt_BR-faber-medium'], cwd, onPcm: (pcm, rate) => got.push({ samples: pcm.length, rate }), idleMs: 150 });
  engines.push(p);
  return { p, got, total: () => got.reduce((n, g) => n + g.samples, 0) };
}
const never = () => new AbortController().signal;

describe('piper line hygiene (one stdin line per utterance)', () => {
  it('argv', () => {
    expect(piperArgs('voz.onnx')).toEqual(['--model', 'voz.onnx', '--output-raw']);
    // twice as fast = sounds half as long
    expect(piperArgs('voz.onnx', 2)).toEqual(['--model', 'voz.onnx', '--output-raw', '--length_scale', '0.500']);
  });

  it('CR/LF and controls become spaces, the line is capped, an empty sentence is no line', () => {
    expect(piperLine('linha um\nlinha\r\ndois\rtrês')).toBe('linha um linha dois três');
    expect(piperLine('a‮b\u0007c')).not.toMatch(/[‮\u0007\r\n]/);
    expect(piperLine('x'.repeat(5000))).toHaveLength(PIPER_LINE_MAX);
    expect(PIPER_LINE_MAX).toBe(1000);
    expect(piperLine('  \n\r\t ')).toBe('');
  });

  it('a sentence with no letter or digit is no line (Piper would write 0 bytes and stall)', () => {
    expect(piperLine(':)')).toBe('');
    expect(piperLine('— ... !!')).toBe('');
    expect(piperLine('ok :)')).toBe('ok :)');
    expect(piperLine('3')).toBe('3');
    expect(piperLine('é')).toBe('é');
  });
});

describe('PiperEngine (persistent --output-raw, one line per sentence)', () => {
  it('a sentence becomes PCM at the voice sample rate; synth resolves once the audio stops', async () => {
    resetLines();
    const { p, got, total } = setup();
    await p.synth('Olá, mundo.', never());
    expect(total()).toBe(100 * 'Olá, mundo.'.length);
    expect(got.every((g) => g.rate === 22_050)).toBe(true);
    await p.synth('Segunda.', never());
    expect(total()).toBe(100 * ('Olá, mundo.'.length + 'Segunda.'.length));
    expect(lines()).toEqual(['Olá, mundo.'.length, 'Segunda.'.length]);
    await p.stop();
  });

  it('the voice sample rate comes from the table (edresson: 16 kHz)', async () => {
    const set = fakeEngineSet(fixtures);
    const got: number[] = [];
    const p = new PiperEngine({ cmd: () => set.piper, voice: () => ({ model: set.voices['pt_BR-edresson-low']!.model, sampleRate: 16_000 }), cwd, onPcm: (_pcm, rate) => got.push(rate), idleMs: 150 });
    engines.push(p);
    await p.synth('oi.', never());
    expect(got.length).toBeGreaterThan(0);
    expect(got.every((r) => r === 16_000)).toBe(true);
    await p.stop();
  });

  it('a sentence containing \\n (or \\r\\n) is exactly ONE stdin line, sanitized', async () => {
    resetLines();
    const { p, total } = setup();
    await p.synth('linha um\nlinha‮ dois', never());
    expect(total()).toBe(100 * 'linha um linha dois'.length);
    await p.synth('três\r\nquatro', never());
    expect(lines()).toEqual(['linha um linha dois'.length, 'três quatro'.length]);
    await p.stop();
  });

  it('an over-long sentence is cut to LINE_MAX; a blank one writes nothing and resolves', async () => {
    resetLines();
    const { p } = setup();
    await p.synth('y'.repeat(1500), never());
    await p.synth(' \n ', never());
    expect(lines()).toEqual([PIPER_LINE_MAX]);
    await p.stop();
  });

  it('abort resolves now and the rest of that sentence is discarded; the next sentence is whole', async () => {
    const { p, total } = setup();
    const ac = new AbortController();
    const done = p.synth('x'.repeat(2000), ac.signal);
    ac.abort();
    await done;
    const after = total();
    // the next sentence waits for the stray audio to stop, then is spoken whole
    await p.synth('ok.', never());
    expect(total() - after).toBe(300);
    await p.stop();
  });

  it('a symbols-only sentence writes no line and the next sentence is spoken whole', async () => {
    resetLines();
    const { p, total } = setup();
    const started = Date.now();
    await p.synth(':)', never());
    await p.synth('depois.', never());
    expect(lines()).toEqual(['depois.'.length]);
    expect(total()).toBe(100 * 'depois.'.length);
    expect(Date.now() - started).toBeLessThan(3000);
    await p.stop();
  });

  it('a Piper that swallows a line (no audio at all) is replaced at the discard cap and reported as a crash', async () => {
    const set = fakeEngineSet(fixtures);
    // stands in for a hung piper: reads stdin, never writes
    const mute = { ...set.piper!, argsPrefix: ['-e', 'process.stdin.resume()', '--'] };
    const crashes: string[] = [];
    let starts = 0;
    const p = new PiperEngine({ cmd: () => mute, voice: () => set.voices['pt_BR-faber-medium'], cwd, onPcm: () => {}, idleMs: 100, discardMaxMs: 300, onStart: () => starts++, onCrash: (_n, reason) => crashes.push(reason) });
    engines.push(p);
    const ac = new AbortController();
    const done = p.synth('frase engolida.', ac.signal);
    setTimeout(() => ac.abort(), 50); // the speech queue's timeout
    await done;
    await vi.waitFor(() => expect(crashes).toEqual(['hung']), { timeout: 5000 });
    await vi.waitFor(() => expect(starts).toBe(2), { timeout: 5000 });
    await p.stop();
  });

  it('the hung wait scales with the line: max(PIPER_DISCARD_MAX_MS, 5 s + 150 ms per character) (Task 8 M-a)', async () => {
    expect(piperHungWaitMs(1)).toBe(PIPER_DISCARD_MAX_MS);
    expect(piperHungWaitMs(33)).toBe(PIPER_DISCARD_MAX_MS);
    expect(piperHungWaitMs(100)).toBe(20_000);
    expect(piperHungWaitMs(PIPER_LINE_MAX)).toBe(155_000);
    // the engine asks for the cap of the written line
    const set = fakeEngineSet(fixtures);
    const mute = { ...set.piper!, argsPrefix: ['-e', 'process.stdin.resume()', '--'] };
    const asked: number[] = [];
    const p = new PiperEngine({
      cmd: () => mute,
      voice: () => set.voices['pt_BR-faber-medium'],
      cwd,
      onPcm: () => {},
      idleMs: 100,
      discardMaxFor: (chars) => (asked.push(chars), 200),
    });
    engines.push(p);
    const ac = new AbortController();
    const done = p.synth('uma frase longa.', ac.signal);
    setTimeout(() => ac.abort(), 50);
    await done;
    expect(asked).toEqual(['uma frase longa.'.length]);
    await p.stop();
  });

  it('hung replacements count toward the 3× backoff: the fourth hung child gives up (Task 8 M-b)', async () => {
    const set = fakeEngineSet(fixtures);
    const mute = { ...set.piper!, argsPrefix: ['-e', 'process.stdin.resume()', '--'] };
    const crashes: string[] = [];
    let gaveUp = 0;
    let starts = 0;
    const p = new PiperEngine({
      cmd: () => mute,
      voice: () => set.voices['pt_BR-faber-medium'],
      cwd,
      onPcm: () => {},
      idleMs: 50,
      discardMaxMs: 150,
      schedule: (fn) => {
        const t = setTimeout(fn, 10);
        return () => clearTimeout(t);
      },
      onStart: () => starts++,
      onCrash: (_n, reason) => crashes.push(reason),
      onGaveUp: () => gaveUp++,
    });
    engines.push(p);
    for (let i = 1; i <= 4; i++) {
      const ac = new AbortController();
      const done = p.synth(`frase ${i}.`, ac.signal);
      setTimeout(() => ac.abort(), 20);
      await done;
      if (i === 4) break;
      await vi.waitFor(() => expect(crashes).toHaveLength(i), { timeout: 5000 });
      await vi.waitFor(() => expect(starts).toBe(i + 1), { timeout: 5000 });
    }
    await vi.waitFor(() => expect(gaveUp).toBe(1), { timeout: 5000 });
    expect(crashes).toEqual(['hung', 'hung', 'hung']);
    expect(p.ensure()).toBe(false);
    await expect(p.synth('depois.', never())).rejects.toThrow(/piper/);
    await p.stop();
  });

  it('a flush with nothing being spoken (the stop button at rest) does not hold the next sentence', async () => {
    const { p, total } = setup();
    await p.synth('um.', never());
    p.flush();
    const started = Date.now();
    await p.synth('dois.', never());
    expect(total()).toBe(100 * ('um.'.length + 'dois.'.length));
    expect(Date.now() - started).toBeLessThan(PIPER_DISCARD_MAX_MS / 3);
    await p.stop();
  });

  it('an already-aborted signal resolves without writing', async () => {
    resetLines();
    const { p } = setup();
    const ac = new AbortController();
    ac.abort();
    await p.synth('nada.', ac.signal);
    await new Promise((r) => setTimeout(r, 200));
    expect(lines()).toEqual([]);
    await p.stop();
  });

  it('without the engine or the voice, synth rejects (the queue skips it)', async () => {
    const p = new PiperEngine({ cmd: () => undefined, voice: () => undefined, cwd, onPcm: () => {} });
    await expect(p.synth('oi', never())).rejects.toThrow(/piper/);
  });

  it('a crash mid-sentence resolves the sentence and reports it', async () => {
    const set = fakeEngineSet(fixtures);
    const crashes: number[] = [];
    let starts = 0;
    const p = new PiperEngine({ cmd: () => set.piper, voice: () => set.voices['pt_BR-faber-medium'], cwd, onPcm: () => {}, idleMs: 150, onStart: () => starts++, onCrash: (n) => crashes.push(n) });
    engines.push(p);
    await p.synth('#crash', never());
    await new Promise((r) => setTimeout(r, 300));
    expect(crashes).toEqual([1]);
    expect(starts).toBe(1);
    await p.stop();
  });
});
