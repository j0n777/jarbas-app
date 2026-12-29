// TEST ONLY: stands in for `piper --model X --output-raw` (JARBAS_TEST_VOICE=fake, temporary data dir only): each stdin
// line becomes raw 16-bit PCM on stdout (100 samples of a 440 Hz tone per character, at most 10 s). A `#crash` line
// exits 1 (restart tests). Quiet on purpose (amplitude 1500 ≈ -30 dBFS: the e2e barge-in clap must beat it by 12 dB).
// Counts the lines it spoke in `fake-piper-lines.txt` of the markers dir (e2e) — `<voiceDir>/run/`, two levels above its
// fresh working directory `<voiceDir>/run/<engine>/c-XXXX/`.
// Exits 3 with ENV_LEAK when any JARBAS_* variable reached it (the runner must never pass them).
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const leak = Object.keys(process.env).filter((k) => k.toUpperCase().startsWith('JARBAS_'));
if (leak.length > 0) {
  process.stderr.write(`ENV_LEAK ${leak.join(',')}\n`);
  process.exit(3);
}
const args = process.argv.slice(2);
const mi = args.indexOf('--model');
if (!args.includes('--output-raw') || mi < 0 || !args[mi + 1]) {
  process.stderr.write('fake-piper: unexpected argv\n');
  process.exit(2);
}
const RATE = 22_050;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (line === '#crash') process.exit(1);
  const n = Math.min(100 * line.length, RATE * 10);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(1500 * Math.sin((2 * Math.PI * 440 * i) / RATE)), i * 2);
  try {
    fs.appendFileSync(path.resolve(process.cwd(), '..', '..', 'fake-piper-lines.txt'), `${line.length}\n`);
  } catch {
    // counting is best effort
  }
  process.stdout.write(buf);
});
