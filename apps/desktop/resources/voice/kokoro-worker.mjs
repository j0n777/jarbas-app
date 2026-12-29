// Kokoro speech worker (run by main as Node: ELECTRON_RUN_AS_NODE). Same wire protocol as Piper's `--output-raw`:
// one UTF-8 line on stdin = one sentence; its audio goes to stdout as raw 16-bit mono PCM at 24 kHz.
//
//   --rt <dir>         engines/kokoro-rt: holds sherpa-onnx-node/ and sherpa-onnx-win-x64/ (verified by main)
//   --addon <file>     the native sherpa-onnx.node, loaded by this exact path (see below)
//   --model --voices --tokens <file>   kokoro-multi-lang-v1_0 files (verified by main)
//   --espeak-data <dir>                espeak-ng's data folder (verified by main)
//   --sid <n>          speaker id of the voice
//   --blend <spec>     optional: "SLOT=SID:W,SID:W" builds that speaker slot as the weighted mean of stock voicepacks
//                      (Jarbas's own voice) into a voices file in this process's working directory (a fresh, empty run dir)
//   --speed <x> --threads <n> --lang <espeak voice>
//
// A failed sentence ends the process (exit 2): main sees a crash and restarts it, instead of waiting for audio that
// will never come.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const SAMPLE_RATE = 24_000;
/** One Kokoro voicepack: 510 style vectors of 256 float32 (the layout of k2-fsa's voices.bin). */
const SLOT_FLOATS = 510 * 256;

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}
const fail = (code, msg) => {
  process.stderr.write(`kokoro-worker: ${msg}\n`);
  process.exit(code);
};

const rt = arg('rt');
const addonFile = arg('addon');
const model = arg('model');
const voicesFile = arg('voices');
const tokens = arg('tokens');
const espeakData = arg('espeak-data');
const sid = Number(arg('sid', '0'));
const speed = Number(arg('speed', '1'));
const threads = Number(arg('threads', '4'));
const lang = arg('lang', 'pt-br');
if (!rt || !addonFile || !model || !voicesFile || !tokens || !espeakData || !Number.isInteger(sid) || sid < 0 || !(speed > 0.25 && speed < 4) || !Number.isInteger(threads) || threads < 1 || threads > 16) {
  fail(64, 'bad arguments');
}

/** "53=43:0.6,44:0.4" → voices file with slot 53 replaced by 0.6*slot43 + 0.4*slot44 (Float32 arithmetic, deterministic). */
function blendedVoices(spec) {
  const m = /^(\d{1,3})=((?:\d{1,3}:\d(?:\.\d+)?,?)+)$/.exec(spec);
  if (!m) fail(64, 'bad --blend');
  const slot = Number(m[1]);
  const parts = m[2].split(',').filter(Boolean).map((p) => {
    const [s, w] = p.split(':');
    return { sid: Number(s), w: Number(w) };
  });
  const src = fs.readFileSync(voicesFile);
  if (src.length % (SLOT_FLOATS * 4) !== 0) fail(2, 'voices.bin has an unexpected size');
  const slots = src.length / (SLOT_FLOATS * 4);
  const sum = parts.reduce((a, p) => a + p.w, 0);
  if (slot >= slots || parts.some((p) => p.sid >= slots) || Math.abs(sum - 1) > 1e-6) fail(64, 'bad --blend values');
  const all = new Float32Array(src.buffer, src.byteOffset, src.length / 4);
  const out = new Float32Array(all);
  for (let i = 0; i < SLOT_FLOATS; i++) {
    let v = 0;
    for (const p of parts) v += p.w * all[p.sid * SLOT_FLOATS + i];
    out[slot * SLOT_FLOATS + i] = v;
  }
  const file = path.join(process.cwd(), 'voices-blend.bin');
  fs.writeFileSync(file, Buffer.from(out.buffer));
  return file;
}

let tts;
try {
  const voices = arg('blend') ? blendedVoices(arg('blend')) : voicesFile;
  const req = createRequire(import.meta.url);
  // The wrapper's addon.js searches a list of relative paths (../build/Release, ./node_modules/..., then fallbacks), so
  // something planted next to the verified packages could win. Load the verified .node by its exact path and hand it to
  // the wrapper through the module cache: addon.js itself never runs.
  const addon = req(addonFile);
  const addonJs = req.resolve(path.join(rt, 'sherpa-onnx-node', 'addon.js'));
  req.cache[addonJs] = { id: addonJs, filename: addonJs, loaded: true, exports: addon, children: [], paths: [] };
  const sherpa = req(path.join(rt, 'sherpa-onnx-node', 'sherpa-onnx.js'));
  tts = new sherpa.OfflineTts({
    model: {
      kokoro: {
        model,
        voices,
        tokens,
        dataDir: espeakData,
        lexicon: '',
        lang,
        lengthScale: 1,
      },
      numThreads: threads,
      provider: 'cpu',
    },
    maxNumSentences: 1,
  });
  if (tts.sampleRate !== SAMPLE_RATE) fail(2, 'unexpected sample rate');
} catch (e) {
  fail(2, `could not start: ${e instanceof Error ? e.message : String(e)}`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
// lines are handled one at a time, in order (generate is synchronous; stdin buffers the rest)
rl.on('line', (line) => {
  const text = line.trim();
  if (text.length === 0) return;
  try {
    // Electron forbids external buffers (the addon's default): copy the samples instead
    const audio = tts.generate({ text, sid, speed, enableExternalBuffer: false });
    const f = audio.samples;
    // never zero bytes for a written line: main would wait for audio that never comes
    const pcm = Buffer.alloc((f.length === 0 ? SAMPLE_RATE / 10 : f.length) * 2);
    for (let i = 0; i < f.length; i++) pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, f[i])) * 32767), i * 2);
    process.stdout.write(pcm);
  } catch (e) {
    fail(2, `synthesis failed: ${e instanceof Error ? e.message : String(e)}`);
  }
});
rl.on('close', () => process.exit(0));
