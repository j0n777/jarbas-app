import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { system32 } from '@jarbas/platform';
import type { Log } from '../layout-store';
import { type FetchLike, downloadItem } from '../voice/downloader';
import { extractArchive } from '../voice/extract';
import { type SpawnFn, runDirOf, spawnFixed } from '../voice/runner';
import { freeLoopbackPort } from '../voice/whisper-server';
import type { LLAMA_RUNTIME, LocalModel } from './catalog';
import { type Hardware, type RunCommand, detectHardware } from './hardware';
import type { LocalModelDeps, ServerProc } from './service';

/** What the e2e fixture replaces (test gate only: fake-gate.ts): hardware, catalog and the "llama-server" a runtime zip carries. */
export interface FakeLocalModel {
  hardware: Hardware;
  models: readonly LocalModel[];
  /** The fixture's download URL of each model id (the real catalog builds its own). */
  modelUrls: Record<string, string>;
  runtime: typeof LLAMA_RUNTIME;
  /** File name, inside the runtime folder, of the Node script that answers like llama-server. */
  serverScript: string;
}

export const SERVER_EXE = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
const FIND_DEPTH = 2;
const RUN_TIMEOUT_MS = 8000;

/** `llama-server` in the runtime folder, or one folder down (a zip may keep its files under a folder of its own). */
export function findServerExe(dir: string, name: string = SERVER_EXE, depth = FIND_DEPTH): string | undefined {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const hit = entries.find((e) => e.isFile() && e.name.toLowerCase() === name.toLowerCase());
  if (hit) return path.join(dir, hit.name);
  if (depth <= 1) return undefined;
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const found = findServerExe(path.join(dir, e.name), name, depth - 1);
    if (found) return found;
  }
  return undefined;
}

/** Windows: the two commands detectHardware runs, by absolute path (never resolved through the current directory or PATH). */
function absolute(cmd: string): string {
  if (process.platform !== 'win32') return cmd;
  if (cmd === 'nvidia-smi') return system32('nvidia-smi.exe');
  if (cmd === 'powershell.exe') return system32(path.join('WindowsPowerShell', 'v1.0', 'powershell.exe'));
  return cmd;
}

/** A command with a time limit, no shell, hidden window; the output is read whole (small). */
export const runWithTimeout: RunCommand = (cmd, args) =>
  new Promise((resolve, reject) => {
    execFile(absolute(cmd), args, { timeout: RUN_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024, cwd: process.platform === 'win32' ? path.dirname(system32('cmd.exe')) : undefined }, (err, stdout) => {
      if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') return reject(err);
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1) : 0;
      resolve({ code, stdout: String(stdout) });
    });
  });

function lineSplitter(cb: (line: string) => void): (chunk: Buffer) => void {
  let rest = '';
  return (chunk) => {
    rest += chunk.toString('utf8');
    const parts = rest.split(/\r?\n/);
    rest = parts.pop() ?? '';
    for (const l of parts) if (l.trim() !== '') cb(l);
  };
}

function healthStatus(port: number, signal?: AbortSignal): Promise<number> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'));
    const req = http.request({ host: '127.0.0.1', port, path: '/health', method: 'GET', agent: false, timeout: 2000 }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
      res.on('error', reject);
    });
    const onAbort = () => req.destroy(new Error('aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.on('close', () => signal?.removeEventListener('abort', onAbort));
    req.end();
  });
}

export interface RealDepsOptions {
  dir: string;
  fetch: FetchLike;
  voiceOnGpuMb(): number;
  audit?(detail: { includeUnfiltered: boolean }): void;
  log: Log;
  fake?: FakeLocalModel;
  spawn?: SpawnFn;
  run?: RunCommand;
}

/** The service's real dependencies: network through the voice downloader, processes through the voice runner (killed with the app), the OS clock. */
export function realLocalModelDeps(o: RealDepsOptions): LocalModelDeps {
  const fake = o.fake;
  const exeIn = (runtimeDir: string): string | undefined => (fake ? (fs.existsSync(path.join(runtimeDir, fake.serverScript)) ? path.join(runtimeDir, fake.serverScript) : undefined) : findServerExe(runtimeDir));
  return {
    dir: o.dir,
    ...(fake ? { models: fake.models, runtime: fake.runtime, urlOf: (m: LocalModel) => fake.modelUrls[m.id] ?? '' } : {}),
    detect: () => (fake ? Promise.resolve(fake.hardware) : detectHardware(o.run ?? runWithTimeout)),
    voiceOnGpuMb: o.voiceOnGpuMb,
    download: (spec, d) => downloadItem(spec, { fetch: o.fetch, voiceDir: o.dir, signal: d.signal, onProgress: d.onProgress, ...(fake ? { policy: { allowHttpLoopback: true } } : {}) }),
    extract: (archive, into, signal) => extractArchive(archive, 'zip', into, { cwd: runDirOf(o.dir, 'extract'), signal }),
    freeBytes: async (dir) => {
      const s = await fs.promises.statfs(dir);
      return Number(s.bavail) * Number(s.bsize);
    },
    serverExists: (runtimeDir) => exeIn(runtimeDir) !== undefined,
    launch: (runtimeDir, args): ServerProc => {
      const exe = exeIn(runtimeDir);
      if (!exe) throw new Error('llama-server não encontrado');
      // fake gate: the script is run by this very binary as Node (the same trick as the Kokoro worker); real: llama-server itself
      const child = spawnFixed(
        fake ? { command: process.execPath, args: [exe, ...args], cwd: runtimeDir, extraEnv: { ELECTRON_RUN_AS_NODE: '1' } } : { command: exe, args, cwd: path.dirname(exe) },
        o.spawn,
      );
      return {
        onExit: (cb) => {
          child.once('exit', (code) => cb(code));
          child.once('error', () => cb(null));
        },
        onLine: (cb) => {
          child.stdout?.on('data', lineSplitter(cb));
          child.stderr?.on('data', lineSplitter(cb));
        },
        kill: () => {
          try {
            child.kill('SIGKILL');
          } catch {
            // already gone
          }
        },
      };
    },
    health: healthStatus,
    freePort: freeLoopbackPort,
    sleep: (ms, signal) =>
      new Promise((resolve) => {
        const t = setTimeout(done, ms);
        function done() {
          clearTimeout(t);
          signal?.removeEventListener('abort', done);
          resolve();
        }
        signal?.addEventListener('abort', done, { once: true });
      }),
    now: Date.now,
    ...(o.audit ? { audit: o.audit } : {}),
  };
}
