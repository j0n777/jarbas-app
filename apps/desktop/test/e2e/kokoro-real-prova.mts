// Real-engine proof for Kokoro, WITHOUT Electron, microphone or speakers: the app's own downloader (hash-checked against
// the pinned engine table), engine resolver and Kokoro engine, writing WAV files to disk.
//   npx tsx apps/desktop/test/e2e/kokoro-real-prova.mts <voiceDir> <outDir> [download]
// <voiceDir> is a throwaway voice root (never the real profile). "download" fetches the pinned Kokoro items first.
import fs from 'node:fs';
import path from 'node:path';
import { itemsFor } from '@jarbas/voice';
import { downloadItem } from '../../src/main/voice/downloader';
import { checkItem, resolveEngines } from '../../src/main/voice/engines';
import { createKokoroEngine, KOKORO_SAMPLE_RATE } from '../../src/main/voice/kokoro';
import { nodeFetch } from '../../src/main/voice/node-fetch';
import { runDirOf } from '../../src/main/voice/runner';

const [voiceDir, outDir, mode] = process.argv.slice(2);
if (!voiceDir || !outDir) throw new Error('usage: kokoro-real-prova.mts <voiceDir> <outDir> [download]');
const real = path.join(process.env.APPDATA ?? '', 'Jarbas');
if (path.resolve(voiceDir).toLowerCase().startsWith(real.toLowerCase())) throw new Error('refusing to use the real profile');
fs.mkdirSync(outDir, { recursive: true });
const worker = path.resolve(import.meta.dirname, '../../resources/voice/kokoro-worker.mjs');
const specs = itemsFor(process.platform, process.arch).filter((s) => s.engine === 'kokoro');
const log = (...a: unknown[]) => console.log(...a);

if (mode === 'download') {
  for (const s of specs) {
    const t0 = Date.now();
    let last = 0;
    await downloadItem(s, {
      fetch: nodeFetch,
      voiceDir,
      onProgress: (r, t) => {
        if (Date.now() - last > 15_000) {
          last = Date.now();
          log(`  ${s.id}: ${Math.round((r / t) * 100)}%`);
        }
      },
    });
    log(`downloaded ${s.id} ${s.bytes} bytes from ${new URL(s.url).host} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }
}

const { set, checks, errors } = await resolveEngines(voiceDir, specs, undefined, { kokoroWorker: worker });
for (const s of specs) log(`check ${s.id}: ${await checkItem(voiceDir, s)} (${s.bytes} bytes, sha256 ${s.sha256})`);
log('checks', JSON.stringify(checks), 'errors', JSON.stringify(errors));
if (!set.kokoro) throw new Error('Kokoro not ready in the resolved set');

const SENTENCES: Record<string, string> = {
  curta: 'Bom dia, Jonata. Está tudo pronto.',
  numeros: 'Você tem 3 tarefas pendentes, a reunião é às 14h30 e o orçamento fechou em R$ 1.250,90.',
  longa: 'Hoje o tempo está firme em Porto Alegre, com sol entre nuvens e máxima de vinte e oito graus, e eu já organizei a agenda da tarde, conferi os e-mails que chegaram durante a madrugada e deixei as pendências mais urgentes no topo da lista para você resolver com calma.',
};
const VOICES = ['jarbas', 'jarbas_grave', 'jarbas_britanico', 'pm_alex', 'pm_santa', 'pf_dora'] as const;

function wav(pcm: Int16Array, rate: number): Buffer {
  const data = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

const results: unknown[] = [];
for (const voice of VOICES) {
  let chunks: Int16Array[] = [];
  let firstAt = 0;
  let rate = 0;
  const tStart = Date.now();
  const engine = createKokoroEngine({
    // KOKORO_RUNTIME: run the worker under another binary (the app's electron.exe, with ELECTRON_RUN_AS_NODE as in production)
    cmd: () => (process.env.KOKORO_RUNTIME && set.kokoro ? { ...set.kokoro, command: process.env.KOKORO_RUNTIME } : set.kokoro),
    voice: () => voice,
    cwd: runDirOf(voiceDir, 'kokoro'),
    onPcm: (pcm, sr) => {
      if (chunks.length === 0) firstAt = Date.now();
      chunks.push(pcm.slice());
      rate = sr;
    },
    onCrash: (n, r) => log(`CRASH voice=${voice} attempt=${n} reason=${r}`),
  });
  for (const [name, text] of Object.entries(SENTENCES)) {
    chunks = [];
    firstAt = 0;
    const t0 = Date.now();
    await engine.synth(text, new AbortController().signal);
    const total = chunks.reduce((a, c) => a + c.length, 0);
    const all = new Int16Array(total);
    let o = 0;
    for (const c of chunks) {
      all.set(c, o);
      o += c.length;
    }
    let sum = 0;
    let peak = 0;
    for (const v of all) {
      sum += v * v;
      peak = Math.max(peak, Math.abs(v));
    }
    const rms = total ? Math.sqrt(sum / total) / 32768 : 0;
    const file = path.join(outDir, `${voice}-${name}.wav`);
    fs.writeFileSync(file, wav(all, rate || KOKORO_SAMPLE_RATE));
    const r = { voice, sentence: name, file, rate, seconds: +(total / (rate || KOKORO_SAMPLE_RATE)).toFixed(2), synthMs: firstAt ? firstAt - t0 : -1, sinceEngineStartMs: firstAt - tStart, rms: +rms.toFixed(4), peak: +(peak / 32768).toFixed(3) };
    log(JSON.stringify(r));
    results.push(r);
  }
  await engine.stop();
}
fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(results, null, 2));
log('done');
