// Runs every e2e suite, one after the other, and reports all of them: a red suite no longer hides the ones after it.
//
//   pnpm --filter @jarbas/desktop e2e:all                 (builds first, then runs this)
//   node apps/desktop/test/e2e/run-all.mjs [--only canvas,dock] [--timeout-min 30]
//
// Each suite is `node test/e2e/<name>.mjs` with its own output streamed as it runs (each one uses a temporary --data-dir
// and fake engines, never the real profile). At the end: a summary table, and exit code 1 if any suite failed.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../..');

/** The order the chained `e2e:all` used; apps/desktop/test/main/e2e-runner.test.ts checks it against the files on disk. */
export const SUITES = [
  'canvas-check',
  'island-check',
  'island-mode-check',
  'dialogs-check',
  'agents-check',
  'map-check',
  'smoke',
  'restart-check',
  'dock-check',
  'core3d-check',
  'hud-check',
  'hud-dual-check',
  'changes-real-check',
  'memory-check',
  'tasks-check',
  'autonomy-check',
  'audio-check',
  'voice-check',
  'setup-check',
  'first-run-check',
  'board-check',
  'routines-check',
  'backup-check',
  'external-check',
  'permission-check',
  'remote-check',
  'remote-phone-check',
  'brain-check',
  'system-check',
];

// On a PC with two monitors the HUD opens by itself and can be the app's first window: the suites run as on one display
// (hud-dual-check removes the variable itself).
const DEFAULT_TIMEOUT_MS = 30 * 60_000;

/** Runs one suite as a child process; resolves (never rejects) with its exit code (null: killed, or never started). */
export function runSuiteProcess(name, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join('test', 'e2e', `${name}.mjs`)], { cwd: appDir, stdio: 'inherit', windowsHide: true, env: { ...process.env, JARBAS_TEST_HUD: 'single' } });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.once('error', () => {
      clearTimeout(timer);
      resolve({ code: null, timedOut });
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut });
    });
  });
}

/** Sequential, never stops at the first failure. `run(name)` resolves `{ code, timedOut }`. */
export async function runAll({ suites = SUITES, run = runSuiteProcess, now = Date.now, log = console.log } = {}) {
  const results = [];
  for (const name of suites) {
    log(`\n===== e2e: ${name} =====`);
    const start = now();
    let outcome;
    try {
      outcome = await run(name);
    } catch {
      outcome = { code: null, timedOut: false };
    }
    results.push({ name, ok: outcome.code === 0, code: outcome.code, timedOut: outcome.timedOut === true, ms: now() - start });
  }
  return results;
}

export function formatSummary(results) {
  const width = Math.max(5, ...results.map((r) => r.name.length));
  const lines = [`${'suite'.padEnd(width)}  result   time`];
  for (const r of results) {
    const status = r.ok ? 'ok' : r.timedOut ? 'TIMEOUT' : `FAIL (${r.code ?? 'no exit code'})`;
    lines.push(`${r.name.padEnd(width)}  ${status.padEnd(7)}  ${(r.ms / 1000).toFixed(0)} s`);
  }
  const failed = results.filter((r) => !r.ok);
  lines.push('', failed.length === 0 ? `${results.length}/${results.length} suites passed` : `${results.length - failed.length}/${results.length} suites passed; failed: ${failed.map((r) => r.name).join(', ')}`);
  return lines.join('\n');
}

/** `--only canvas,dock` accepts names with or without the `-check` suffix; an unknown name is an error, not a silent skip. */
export function pickSuites(only) {
  if (!only) return SUITES;
  return only.split(',').map((raw) => {
    const n = raw.trim();
    const hit = SUITES.find((s) => s === n || s === `${n}-check`);
    if (!hit) throw new Error(`unknown e2e suite "${n}" (known: ${SUITES.join(', ')})`);
    return hit;
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const value = (flag) => {
    const i = argv.indexOf(flag);
    return i === -1 ? undefined : argv[i + 1];
  };
  let suites;
  try {
    suites = pickSuites(value('--only'));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
  const timeoutMs = Number(value('--timeout-min') ?? 30) * 60_000;
  const results = await runAll({ suites, run: (name) => runSuiteProcess(name, timeoutMs) });
  console.log(`\n===== e2e summary =====\n${formatSummary(results)}`);
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
