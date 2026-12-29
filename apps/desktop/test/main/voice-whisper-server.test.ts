import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WHISPER_PROMPT, encodeWav } from '@jarbas/voice';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { WhisperVariant } from '../../src/main/voice/engines';
import { liveChildCount, runDirOf } from '../../src/main/voice/runner';
import {
  SERVER_HOST,
  WhisperServer,
  freeLoopbackPort,
  inferenceFields,
  multipartBody,
  newRoutePrefix,
  serverArgs,
  serverCommandFor,
} from '../../src/main/voice/whisper-server';

const script = path.resolve(__dirname, '../fixtures/voice/fake-whisper-server.mjs');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-voice-wsrv-'));
const voiceDir = path.join(root, 'voice');
afterAll(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

describe('pure pieces', () => {
  it('serverCommandFor: whisper-server next to the verified whisper-cli, same OS suffix; any other name has none', () => {
    expect(serverCommandFor('C:\\v\\engines\\whisper-cuda\\Release\\whisper-cli.exe')).toBe('C:\\v\\engines\\whisper-cuda\\Release\\whisper-server.exe');
    expect(serverCommandFor('/v/engines/whisper-cpu/whisper-cli')).toBe('/v/engines/whisper-cpu/whisper-server');
    expect(serverCommandFor('C:\\v\\Release\\evil.exe')).toBeUndefined();
    expect(serverCommandFor('whisper-cli.exe')).toBeUndefined();
    expect(serverCommandFor('C:\\v\\Release\\whisper-cli.exe.bat')).toBeUndefined();
  });

  it('newRoutePrefix: "/" + 128 random bits as hex, different every time', () => {
    const a = newRoutePrefix();
    const b = newRoutePrefix();
    expect(a).toMatch(/^\/[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
  });

  it('serverArgs: loopback only, the secret route prefix, an explicit public dir, no conversion/ffmpeg, no listen-all', () => {
    const a = serverArgs({ model: 'm.bin', port: 4242, prefix: '/abc', publicDir: 'E:\\empty', threads: 4 });
    expect(a).toEqual(['-m', 'm.bin', '--host', '127.0.0.1', '--port', '4242', '--request-path', '/abc', '--public', 'E:\\empty', '-l', 'pt', '-nt', '-t', '4']);
    expect(SERVER_HOST).toBe('127.0.0.1');
    expect(a).not.toContain('--convert');
    expect(a).not.toContain('0.0.0.0');
    expect(a.some((x) => /^--tmp-dir|--api|--ov/.test(x))).toBe(false);
  });

  it('inferenceFields: plain text, Portuguese, no timestamps; the final carries the domain prompt; fast and partials skip the fallback', () => {
    expect(inferenceFields('final', false)).toEqual({ response_format: 'text', language: 'pt', no_timestamps: 'true', temperature: '0.0', prompt: WHISPER_PROMPT });
    expect(inferenceFields('final', true)).toMatchObject({ temperature_inc: '0.0', prompt: WHISPER_PROMPT });
    const p = inferenceFields('partial', false);
    expect(p.temperature_inc).toBe('0.0');
    expect(p.prompt).toBeUndefined();
  });

  it('multipartBody: the text fields, then the WAV bytes intact as `file`, then the closing boundary', () => {
    const wav = encodeWav(new Int16Array([1, -2, 3, 32767, -32768]));
    const body = multipartBody({ language: 'pt', response_format: 'text' }, wav, 'BOUND');
    const s = body.toString('latin1');
    expect(s.startsWith('--BOUND\r\nContent-Disposition: form-data; name="language"\r\n\r\npt\r\n')).toBe(true);
    expect(s).toContain('name="file"; filename="turn.wav"\r\nContent-Type: audio/wav\r\n\r\nRIFF');
    expect(s.endsWith('\r\n--BOUND--\r\n')).toBe(true);
    const at = body.indexOf(Buffer.from('RIFF'));
    expect(body.subarray(at, at + wav.length).equals(Buffer.from(wav))).toBe(true);
  });

  it('freeLoopbackPort: a usable port number', async () => {
    const p = await freeLoopbackPort();
    expect(Number.isInteger(p) && p > 1023 && p < 65536).toBe(true);
  });
});

const variant = (flags: string[] = [], v: 'cuda' | 'cpu' = 'cuda'): WhisperVariant => ({ command: process.execPath, argsPrefix: [script, ...flags], variant: v, extraEnv: {} });
const servers: WhisperServer[] = [];
function make(extra: Partial<ConstructorParameters<typeof WhisperServer>[0]> = {}) {
  const logs: [string, unknown][] = [];
  const s = new WhisperServer({
    cwd: runDirOf(voiceDir, 'whisper-server'),
    publicDir: path.join(voiceDir, 'run', 'whisper-server-public'),
    log: (m, e) => void logs.push([m, e]),
    commandFor: () => process.execPath,
    healthTimeoutMs: 15_000,
    healthPollMs: 50,
    // a crashing child is not restarted by the runner's backoff in these tests
    childOptions: { schedule: () => () => {} },
    ...extra,
  });
  servers.push(s);
  return { s, logs };
}
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop();
  expect(liveChildCount()).toBe(0);
});

const wav = encodeWav(new Int16Array(1600).fill(300));
const raw = (port: number, p: string): Promise<number> =>
  new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p, agent: false }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    }).on('error', reject);
  });

describe('WhisperServer (a fake whisper-server child, the real runner)', () => {
  it('starts, becomes ready on /health under its secret prefix, transcribes a WAV, stops', async () => {
    const argvFile = path.join(root, 'argv.json');
    const { s } = make({ pickPort: freeLoopbackPort });
    expect(s.ready).toBe(false);
    expect(await s.start([variant([`argv-out=${argvFile}`])], 'small', 'E:\\models\\ggml-small.bin')).toBe(true);
    expect(s.ready).toBe(true);
    expect(s.model).toBe('small');
    expect(s.variant).toBe('cuda');
    const r = await s.transcribe(wav, { stage: 'final', fast: true, timeoutMs: 10_000 });
    expect(r).toMatchObject({ ok: true, cpu: false });
    expect((r as { text: string }).text).toMatch(/^\s*ouvido \d+ text\s*$/);
    // the argv the child really received: loopback, a random 32-hex prefix, the empty public dir, nothing else exposed
    const argv = JSON.parse(fs.readFileSync(argvFile, 'utf8')) as string[];
    expect(argv[argv.indexOf('--host') + 1]).toBe('127.0.0.1');
    expect(argv[argv.indexOf('--request-path') + 1]).toMatch(/^\/[0-9a-f]{32}$/);
    expect(argv[argv.indexOf('--public') + 1]).toBe(path.join(voiceDir, 'run', 'whisper-server-public'));
    expect(argv).not.toContain('--convert');
    expect(fs.readdirSync(path.join(voiceDir, 'run', 'whisper-server-public'))).toEqual([]);
    // the transcript left no file behind
    await s.stop();
    expect(s.ready).toBe(false);
    expect(await s.transcribe(wav, { stage: 'final', fast: false, timeoutMs: 1000 })).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('without the secret prefix every route is a 404: a page or a process that only found the port gets nothing', async () => {
    let port = 0;
    const { s } = make({ pickPort: async () => (port = await freeLoopbackPort()) });
    expect(await s.start([variant()], 'small', 'm.bin')).toBe(true);
    expect(await raw(port, '/health')).toBe(404);
    expect(await raw(port, '/')).toBe(404);
    expect(await raw(port, '/inference')).toBe(404);
    expect(await raw(port, '/load')).toBe(404);
    expect(await raw(port, '/0123456789abcdef0123456789abcdef/health')).toBe(404);
  });

  it('a server that answers WITHOUT its prefix (it ignored --request-path) is refused and killed: the CLI keeps the job', async () => {
    const { s, logs } = make();
    expect(await s.start([variant(['leaky'])], 'small', 'm.bin')).toBe(false);
    expect(s.ready).toBe(false);
    expect(logs.some(([m]) => /without its secret prefix/.test(m))).toBe(true);
    await s.stop();
    expect(liveChildCount()).toBe(0);
  });

  it('no whisper-server next to the CLI (not in the verified tree): not started, nothing spawned', async () => {
    const { s, logs } = make({ commandFor: () => path.join(root, 'nope', 'whisper-server.exe') });
    expect(await s.start([variant()], 'small', 'm.bin')).toBe(false);
    expect(liveChildCount()).toBe(0);
    expect(logs[0]?.[0]).toBe('voice: whisper-server unavailable');
  });

  it('a variant that dies before it is healthy is dropped; the next one is tried (CUDA first, then CPU)', async () => {
    const { s } = make();
    expect(await s.start([variant(['die'], 'cuda'), variant([], 'cpu')], 'small', 'm.bin')).toBe(true);
    expect(s.variant).toBe('cpu');
    expect(s.cpu).toBe(true);
    expect(liveChildCount()).toBe(1);
  });

  it('an abort cancels the request in flight; a timeout is reported as such', async () => {
    const { s } = make();
    expect(await s.start([variant(['slow'])], 'small', 'm.bin')).toBe(true);
    const ac = new AbortController();
    const p = s.transcribe(wav, { stage: 'final', fast: false, signal: ac.signal, timeoutMs: 10_000 });
    setTimeout(() => ac.abort(), 100);
    expect(await p).toEqual({ ok: false, reason: 'aborted' });
    expect(await s.transcribe(wav, { stage: 'partial', fast: true, timeoutMs: 200 })).toEqual({ ok: false, reason: 'timeout' });
    const done = new AbortController();
    done.abort();
    expect(await s.transcribe(wav, { stage: 'final', fast: false, signal: done.signal, timeoutMs: 1000 })).toEqual({ ok: false, reason: 'aborted' });
  });

  it('start() again replaces the running server (another model): one child only', async () => {
    const { s } = make();
    expect(await s.start([variant()], 'small', 'a.bin')).toBe(true);
    expect(await s.start([variant()], 'medium', 'b.bin')).toBe(true);
    expect(s.model).toBe('medium');
    expect(liveChildCount()).toBe(1);
  });
});

describe('the persistent engine takes the prompt of the call', () => {
  it('a final sends the given prompt; a partial none', () => {
    expect(inferenceFields('final', false, 'Jarbas, infra.')).toMatchObject({ prompt: 'Jarbas, infra.' });
    expect(inferenceFields('partial', true, 'Jarbas, infra.')).not.toHaveProperty('prompt');
  });
});
