// TEST ONLY: stands in for tools/wakeword/run_pipeline.py (JARBAS_TEST_VOICE=fake, temporary data dir only). Run by
// Electron as Node (ELECTRON_RUN_AS_NODE) with argv `--fake-model <onnx> --user-dir <dir> --out <dir> --json-progress`,
// or `--prepare-env` (stands in for setup.ps1). Emits the same JSON progress lines as run_pipeline.py, copies the given
// model (a real ONNX: the audio window must be able to load it) to <out>/jarbas-user.onnx, writes <out>/RESULTS.md and
// ends with the `done` line. The mode comes from `fake-train.txt` in the markers dir `<out>/../../run/` (like
// fake-whisper): `#fail-train`, `#fail-verify`, `#bad-sha`, `#slow` (hangs), `#garbage` (a non-JSON line, then hangs;
// `--fake-exit-now` makes it exit instead, for the unit test). `--fail-at <step>` (fetch|generate|train|evaluate|verify)
// fails that step the way run_pipeline.py does (verify: the `done` line with verify_ok false). Writes nothing outside
// --out. Exits 3 with ENV_LEAK when any JARBAS_* variable reached it (the runner must never pass them).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const leak = Object.keys(process.env).filter((k) => k.toUpperCase().startsWith('JARBAS_'));
if (leak.length > 0) {
  process.stderr.write(`ENV_LEAK ${leak.join(',')}\n`);
  process.exit(3);
}
const args = process.argv.slice(2);
const at = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const line = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (args.includes('--prepare-env')) {
  process.stderr.write('fake setup.ps1: venv ok\n');
  process.exit(0);
}
const userDir = at('--user-dir');
const out = at('--out');
const model = at('--fake-model');
if (!userDir || !out || !model || !args.includes('--json-progress')) {
  process.stderr.write('fake-pipeline: unexpected argv\n');
  process.exit(2);
}
const failAt = at('--fail-at');
if (args.includes('--fail-at') && !['fetch', 'generate', 'train', 'evaluate', 'verify'].includes(failAt ?? '')) {
  process.stderr.write('fake-pipeline: --fail-at needs fetch|generate|train|evaluate|verify\n');
  process.exit(2);
}
if (!fs.statSync(userDir, { throwIfNoEntry: false })?.isDirectory()) {
  process.stderr.write('fake-pipeline: --user-dir is not a folder\n');
  process.exit(2);
}
const clips = fs.readdirSync(userDir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.wav')).length;
if (clips < 12) {
  process.stderr.write(`fake-pipeline: --user-dir has ${clips} clips (minimum 12)\n`);
  process.exit(2);
}
let mode = '';
try {
  mode = fs.readFileSync(path.resolve(out, '..', '..', 'run', 'fake-train.txt'), 'utf8').trim();
} catch {
  // no marker: success
}
if (mode === '#garbage') {
  process.stdout.write('this is not json\n');
  if (args.includes('--fake-exit-now')) process.exit(0);
  await sleep(600_000);
}
for (const [step, start, end] of [
  ['fetch', 0, 5],
  ['generate', 5, 40],
  ['train', 40, 85],
  ['evaluate', 85, 95],
]) {
  line({ step, pct: start, detail: 'start' });
  process.stderr.write(`fake ${step}\n`);
  if (mode === '#slow') await sleep(600_000);
  if ((mode === '#fail-train' && step === 'train') || failAt === step) {
    line({ step, pct: start, detail: 'failed (exit 1)' });
    process.exit(1);
  }
  await sleep(10);
  line({ step, pct: end, detail: 'ok' });
}
line({ step: 'verify', pct: 95, detail: 'start' });
fs.mkdirSync(out, { recursive: true });
const dest = path.join(out, 'jarbas-user.onnx');
fs.copyFileSync(model, dest);
fs.writeFileSync(path.join(out, 'RESULTS.md'), `# Modelo da voz do usuário (falso)\n\n${clips} gravações\n`);
const sha = createHash('sha256').update(fs.readFileSync(dest)).digest('hex');
const ok = mode !== '#fail-verify' && failAt !== 'verify';
line({
  step: 'done',
  pct: 100,
  detail: ok ? 'ok' : 'verify failed',
  result: { verify_ok: ok, detection: 0.93, false_per_hour: 0.4, model: 'jarbas-user.onnx', sha256: mode === '#bad-sha' ? '0'.repeat(64) : sha },
});
process.exit(ok ? 0 : 1);
