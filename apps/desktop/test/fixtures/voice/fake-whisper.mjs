// TEST ONLY: stands in for whisper-cli (JARBAS_TEST_VOICE=fake, temporary data dir only). Reads a WAV from stdin
// (`-f -`), answers with the text in `fake-transcript.txt` of the markers dir — `<voiceDir>/run/`, two levels above its
// fresh working directory `<voiceDir>/run/<engine>/c-XXXX/`: the tiny model gets the first half of the words (the
// provisional pass). `#slow` hangs (timeout tests), `#crash` exits 1. The CUDA variant fails like a missing CUDA runtime
// while `fake-cuda-broken` exists in the markers dir.
// Exits 3 with ENV_LEAK when any JARBAS_* variable reached it (the runner must never pass them).
import fs from 'node:fs';
import path from 'node:path';

const markers = path.resolve(process.cwd(), '..', '..');
const marker = (name) => path.join(markers, name);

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
const model = at('-m') ?? '';
if (at('-f') !== '-' || at('-l') !== 'pt' || !args.includes('-nt')) {
  process.stderr.write('fake-whisper: unexpected argv\n');
  process.exit(2);
}
const cuda = args.includes('--fake-variant=cuda');
if (cuda && fs.existsSync(marker('fake-cuda-broken'))) {
  process.stderr.write('ggml_cuda_init: failed to initialize CUDA: no CUDA-capable device is detected\n');
  process.exit(1);
}
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const wav = Buffer.concat(chunks);
  if (wav.length < 44 || wav.toString('latin1', 0, 4) !== 'RIFF') {
    process.stderr.write('fake-whisper: stdin is not a WAV\n');
    process.exit(2);
  }
  let text = '';
  try {
    text = fs.readFileSync(marker('fake-transcript.txt'), 'utf8').trim();
  } catch {
    // no transcript: silence
  }
  if (text === '#slow') {
    setTimeout(() => {}, 600_000);
    return;
  }
  if (text === '#crash') process.exit(1);
  // like the real whisper-cli v1.9.2: with `-f -` and no `-of` the output "file" is stdout, reserved — it prints nothing
  if (at('-of') === undefined) {
    process.stderr.write("warning: '--output-file -' used without any other '--output-*'\n");
    process.exit(0);
  }
  const words = text.split(/\s+/).filter(Boolean);
  const out = path.basename(model).includes('tiny') ? words.slice(0, Math.ceil(words.length / 2)).join(' ') : text;
  process.stderr.write(cuda ? 'whisper_backend_init_gpu: using CUDA0 backend\n' : 'whisper_backend_init_gpu: no GPU found\n');
  process.stdout.write(` ${out}\n`);
});
