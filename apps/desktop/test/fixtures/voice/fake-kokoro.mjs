// TEST ONLY: stands in for resources/voice/kokoro-worker.mjs (same wire protocol as fake-piper: each stdin line becomes
// raw 16-bit mono PCM on stdout, here 24 kHz, 100 samples of an 880 Hz tone per character, at most 10 s). It records its
// argv in `fake-kokoro-args.txt` of the markers dir (`<voiceDir>/run/`, two levels above its fresh working directory) and
// the lines it spoke in `fake-kokoro-lines.txt`. A `#crash` line exits 2 (the worker's failure code).
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const leak = Object.keys(process.env).filter((k) => k.toUpperCase().startsWith('JARBAS_'));
if (leak.length > 0) {
  process.stderr.write(`ENV_LEAK ${leak.join(',')}\n`);
  process.exit(3);
}
const markers = path.resolve(process.cwd(), '..', '..');
try {
  fs.appendFileSync(path.join(markers, 'fake-kokoro-args.txt'), `${JSON.stringify(process.argv.slice(2))}\n`);
} catch {
  // best effort
}
const RATE = 24_000;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (line === '#crash') process.exit(2);
  const n = Math.min(100 * line.length, RATE * 10);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(1500 * Math.sin((2 * Math.PI * 880 * i) / RATE)), i * 2);
  try {
    fs.appendFileSync(path.join(markers, 'fake-kokoro-lines.txt'), `${line.length}\n`);
  } catch {
    // best effort
  }
  process.stdout.write(buf);
});
