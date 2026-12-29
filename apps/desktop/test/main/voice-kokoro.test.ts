import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { fakeKokoroCommand } from '../../src/main/voice/fake-gate';
import { JARBAS_BLENDS, JARBAS_SLOT, KOKORO_SAMPLE_RATE, KOKORO_SPEAKER, createKokoroEngine, kokoroArgs, louder } from '../../src/main/voice/kokoro';
import { runDirOf } from '../../src/main/voice/runner';

const fixtures = path.resolve(__dirname, '../fixtures/voice');
const worker = path.resolve(__dirname, '../../resources/voice/kokoro-worker.mjs');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-voice-kokoro-'));
const voiceDir = path.join(root, 'voice');
const markers = path.join(voiceDir, 'run');
fs.mkdirSync(markers, { recursive: true });
afterAll(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

const never = () => new AbortController().signal;
const read = (name: string): string[] => {
  try {
    return fs.readFileSync(path.join(markers, name), 'utf8').trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
};

describe('kokoroArgs (speaker ids come from the model\'s own id2speaker)', () => {
  it('the stock Brazilian voices map to their speaker ids', () => {
    expect(KOKORO_SPEAKER).toEqual({ am_onyx: 17, bm_lewis: 27, pf_dora: 42, pm_alex: 43, pm_santa: 44 });
    expect(kokoroArgs('pm_alex').slice(0, 2)).toEqual(['--sid', '43']);
    expect(kokoroArgs('pm_santa').slice(0, 2)).toEqual(['--sid', '44']);
    expect(kokoroArgs('pf_dora').slice(0, 2)).toEqual(['--sid', '42']);
    expect(kokoroArgs('pf_dora')).not.toContain('--blend');
    expect(kokoroArgs('pf_dora')).toContain('pt-br');
  });

  it('Jarbas is a 60/40 blend of pm_alex and pm_santa written into slot 53', () => {
    expect(JARBAS_SLOT).toBe(53);
    for (const blend of Object.values(JARBAS_BLENDS)) expect(blend.reduce((a, b) => a + b.weight, 0)).toBeCloseTo(1, 10);
    const a = kokoroArgs('jarbas');
    expect(a.slice(0, 2)).toEqual(['--sid', '53']);
    expect(a[a.indexOf('--blend') + 1]).toBe('53=43:0.6,44:0.4');
  });

  it('the deeper voices blend a Brazilian voicepack with a low one; a speed other than 1 reaches the worker', () => {
    const blendOf = (a: string[]) => a[a.indexOf('--blend') + 1];
    expect(blendOf(kokoroArgs('jarbas_grave'))).toBe('53=43:0.5,17:0.5');
    expect(blendOf(kokoroArgs('jarbas_britanico'))).toBe('53=43:0.5,27:0.5');
    expect(kokoroArgs('jarbas_grave')).not.toContain('--speed');
    const a = kokoroArgs('pm_alex', 1.25);
    expect(a[a.indexOf('--speed') + 1]).toBe('1.250');
  });
});

describe('louder (Kokoro is quieter than Piper)', () => {
  it('doubles the level and holds it at full scale', () => {
    expect([...louder(Int16Array.of(0, 100, -8_000, 20_000, -20_000))]).toEqual([0, 200, -16_000, 32_767, -32_768]);
  });
});

describe('createKokoroEngine (the Piper engine class over the worker protocol, 24 kHz)', () => {
  it('a sentence becomes 24 kHz PCM; the argv of the voice reaches the child', async () => {
    fs.rmSync(path.join(markers, 'fake-kokoro-args.txt'), { force: true });
    fs.rmSync(path.join(markers, 'fake-kokoro-lines.txt'), { force: true });
    const got: { samples: number; rate: number }[] = [];
    const e = createKokoroEngine({ cmd: () => fakeKokoroCommand(fixtures), voice: () => 'jarbas', cwd: runDirOf(voiceDir, 'kokoro'), onPcm: (pcm, rate) => got.push({ samples: pcm.length, rate }), idleMs: 120 });
    try {
      await e.synth('Olá, mundo.', never());
      expect(got.reduce((n, g) => n + g.samples, 0)).toBe(100 * 'Olá, mundo.'.length);
      expect(got.every((g) => g.rate === KOKORO_SAMPLE_RATE && g.rate === 24_000)).toBe(true);
      expect(read('fake-kokoro-lines.txt')).toEqual([String('Olá, mundo.'.length)]);
      const argv = JSON.parse(read('fake-kokoro-args.txt')[0]!) as string[];
      expect(argv.slice(argv.indexOf('--sid'))).toEqual(kokoroArgs('jarbas'));
    } finally {
      await e.stop();
    }
  });

  it('no command (Kokoro not installed): synth rejects, so the caller falls back to Piper', async () => {
    const e = createKokoroEngine({ cmd: () => undefined, voice: () => 'pm_alex', cwd: runDirOf(voiceDir, 'kokoro'), onPcm: () => {} });
    await expect(e.synth('oi.', never())).rejects.toThrow();
  });

  it('a worker that dies (or never starts) REJECTS the sentence at once, so the caller can speak it another way; a stop still resolves', async () => {
    const dead = { command: process.execPath, argsPrefix: ['-e', 'process.exit(2)'], extraEnv: {} };
    const e = createKokoroEngine({ cmd: () => dead, voice: () => 'jarbas', cwd: runDirOf(voiceDir, 'kokoro'), onPcm: () => {}, schedule: () => () => {} });
    try {
      const t0 = Date.now();
      await expect(e.synth('Olá, mundo.', never())).rejects.toThrow();
      expect(Date.now() - t0).toBeLessThan(10_000);
    } finally {
      await e.stop();
    }
    // an abort (barge-in) is not a failure
    const live = createKokoroEngine({ cmd: () => fakeKokoroCommand(fixtures), voice: () => 'jarbas', cwd: runDirOf(voiceDir, 'kokoro'), onPcm: () => {}, idleMs: 120 });
    try {
      await expect(live.synth('Olá.', AbortSignal.abort())).resolves.toBeUndefined();
    } finally {
      await live.stop();
    }
  });

  it('a crashed worker ends the sentence at once (no 60 s wait) and is restarted', async () => {
    const e = createKokoroEngine({
      cmd: () => fakeKokoroCommand(fixtures),
      voice: () => 'pm_santa',
      cwd: runDirOf(voiceDir, 'kokoro'),
      onPcm: () => {},
      idleMs: 120,
      schedule: (fn) => {
        const t = setTimeout(fn, 50);
        return () => clearTimeout(t);
      },
    });
    try {
      const t0 = Date.now();
      await expect(e.synth('#crash', never())).rejects.toThrow();
      expect(Date.now() - t0).toBeLessThan(10_000);
    } finally {
      await e.stop();
    }
  });
});

/** Runs the real worker script with a fake sherpa-onnx-node (no model needed) and returns what it did. */
async function runWorker(rt: string, args: string[], input: string[]): Promise<{ code: number | null; out: Buffer; err: string; cwd: string }> {
  const cwd = fs.mkdtempSync(path.join(root, 'cwd-'));
  const child = spawn(process.execPath, [worker, '--rt', rt, ...args], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  const out: Buffer[] = [];
  let err = '';
  child.stdout.on('data', (b: Buffer) => out.push(b));
  child.stderr.on('data', (b: Buffer) => (err += b.toString()));
  child.stdin.on('error', () => {});
  for (const l of input) child.stdin.write(`${l}\n`);
  child.stdin.end();
  const code = await new Promise<number | null>((r) => child.once('exit', r));
  return { code, out: Buffer.concat(out), err, cwd };
}

describe('kokoro-worker.mjs (the real script, a fake sherpa-onnx-node)', () => {
  const rt = path.join(root, 'rt');
  const SLOT = 510 * 256;
  const voices = path.join(root, 'voices.bin');
  const files = { model: path.join(root, 'model.onnx'), tokens: path.join(root, 'tokens.txt'), espeak: path.join(root, 'espeak-ng-data') };
  const addonFile = path.join(rt, 'sherpa-onnx-win-x64', 'fake-addon.js');
  const base = ['--addon', addonFile, '--model', files.model, '--voices', voices, '--tokens', files.tokens, '--espeak-data', files.espeak];
  // three voicepacks: slot k is filled with k+1 (so a blend is easy to check)
  const f = new Float32Array(3 * SLOT);
  for (let k = 0; k < 3; k++) f.fill(k + 1, k * SLOT, (k + 1) * SLOT);
  fs.writeFileSync(voices, Buffer.from(f.buffer));
  fs.mkdirSync(path.join(rt, 'sherpa-onnx-node'), { recursive: true });
  // the fake addon: generate() returns 4 samples (0.5, -0.5, 2 clipped, 0), records its config and the request, throws on "falha"
  // the wrapper as shipped searches for the addon in addon.js (here a trap: it must never run, the worker hands it the
  // verified addon by exact path); something planted where that search would look must not be loaded either
  fs.mkdirSync(path.join(rt, 'sherpa-onnx-win-x64'), { recursive: true });
  fs.mkdirSync(path.join(rt, 'build', 'Release'), { recursive: true });
  fs.writeFileSync(path.join(rt, 'build', 'Release', 'sherpa-onnx.node'), 'planted');
  fs.writeFileSync(path.join(rt, 'sherpa-onnx-node', 'addon.js'), "throw new Error('the wrapper searched for the addon');\n");
  fs.writeFileSync(path.join(rt, 'sherpa-onnx-node', 'sherpa-onnx.js'), "module.exports = { OfflineTts: require('./addon.js').OfflineTts };\n");
  fs.writeFileSync(
    addonFile,
    `const fs = require('node:fs');
exports.OfflineTts = class {
  constructor(c) { this.sampleRate = 24000; this.cfg = c; fs.writeFileSync('config.json', JSON.stringify(c)); }
  generate(r) {
    fs.appendFileSync('requests.json', JSON.stringify({ text: r.text, sid: r.sid, speed: r.speed, ext: r.enableExternalBuffer }) + '\\n');
    if (r.text === 'falha') throw new Error('boom');
    return { samples: r.text === 'vazio' ? new Float32Array(0) : new Float32Array([0.5, -0.5, 2, 0]), sampleRate: 24000 };
  }
};
`,
  );

  it('speaks each stdin line as 16-bit PCM (clipped), with the CPU config, the pt-br voice and no external buffers', async () => {
    const r = await runWorker(rt, [...base, '--sid', '43', '--threads', '4', '--lang', 'pt-br'], ['um', 'dois']);
    expect(r.code).toBe(0);
    expect(r.out.length).toBe(2 * 4 * 2);
    expect([r.out.readInt16LE(0), r.out.readInt16LE(2), r.out.readInt16LE(4), r.out.readInt16LE(6)]).toEqual([16384, -16383, 32767, 0]);
    const cfg = JSON.parse(fs.readFileSync(path.join(r.cwd, 'config.json'), 'utf8'));
    expect(cfg.model.kokoro).toMatchObject({ model: files.model, voices, tokens: files.tokens, dataDir: files.espeak, lang: 'pt-br', lexicon: '' });
    expect(cfg.model).toMatchObject({ numThreads: 4, provider: 'cpu' });
    const reqs = fs.readFileSync(path.join(r.cwd, 'requests.json'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(reqs).toEqual([
      { text: 'um', sid: 43, speed: 1, ext: false },
      { text: 'dois', sid: 43, speed: 1, ext: false },
    ]);
  });

  it('loads the verified addon by its exact path: the wrapper\'s own search (and a planted ../build/Release) never runs', async () => {
    const r = await runWorker(rt, [...base, '--sid', '1'], ['oi']);
    expect(r.code).toBe(0);
    expect(r.err).not.toContain('searched');
    expect(r.out.length).toBe(8);
  });

  it('--blend builds the slot as the weighted mean of the stock slots in a copy of voices.bin (the original is untouched)', async () => {
    const r = await runWorker(rt, [...base, '--sid', '2', '--blend', '2=0:0.6,1:0.4'], ['oi']);
    expect(r.code).toBe(0);
    const cfg = JSON.parse(fs.readFileSync(path.join(r.cwd, 'config.json'), 'utf8'));
    const blended = path.join(r.cwd, 'voices-blend.bin');
    expect(cfg.model.kokoro.voices).toBe(blended);
    const got = fs.readFileSync(blended);
    const g = new Float32Array(got.buffer, got.byteOffset, got.length / 4);
    expect(g.length).toBe(3 * SLOT);
    // slot 2 = 0.6 * 1 + 0.4 * 2 = 1.4 (float32); slots 0 and 1 unchanged
    expect(g[2 * SLOT]).toBeCloseTo(1.4, 6);
    expect(g[3 * SLOT - 1]).toBeCloseTo(1.4, 6);
    expect(g[0]).toBe(1);
    expect(g[SLOT]).toBe(2);
    expect(new Float32Array(fs.readFileSync(voices).buffer.slice(0))[2 * SLOT]).toBe(3);
  });

  it('a sentence with no samples still writes (0.1 s of silence), so the engine never waits for audio that is not coming', async () => {
    const r = await runWorker(rt, [...base, '--sid', '0'], ['vazio']);
    expect(r.code).toBe(0);
    expect(r.out.length).toBe((24_000 / 10) * 2);
    expect(r.out.every((b) => b === 0)).toBe(true);
  });

  it('a failed synthesis ends the process with code 2 (main sees a crash and restarts it)', async () => {
    const r = await runWorker(rt, [...base, '--sid', '0'], ['falha', 'depois']);
    expect(r.code).toBe(2);
    expect(r.err).toContain('synthesis failed');
    expect(r.out.length).toBe(0);
  });

  it('bad arguments are refused (64) before anything is loaded; a missing addon is code 2', async () => {
    expect((await runWorker(rt, [...base, '--sid', '-1'], [])).code).toBe(64);
    expect((await runWorker(rt, [...base, '--sid', '2', '--blend', '2=0:0.5,1:0.2'], [])).code).toBe(64);
    expect((await runWorker(rt, [...base, '--sid', '2', '--blend', '9=0:0.6,1:0.4'], [])).code).toBe(64);
    expect((await runWorker(rt, ['--model', files.model], [])).code).toBe(64);
    expect((await runWorker(path.join(root, 'nope'), [...base, '--sid', '0'], [])).code).toBe(2);
  });
});
