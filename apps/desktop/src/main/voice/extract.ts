import fs from 'node:fs';
import path from 'node:path';
import { system32 } from '@jarbas/platform';
import { runDirOf, runOnce } from './runner';

/** The system tar (bsdtar on Windows 10+ and macOS reads zip too): absolute path, argv fixed here, never a shell. */
function tarCommand(osName: NodeJS.Platform): string {
  if (osName === 'win32') return system32('tar.exe');
  for (const p of ['/usr/bin/tar', '/bin/tar']) if (fs.existsSync(p)) return p;
  throw new Error('tar não encontrado');
}

/**
 * Extracts a hash-verified archive into `into` (created). Called only after the archive's SHA-256 matched the table;
 * the extracted tree is then checked against treeSha256 before it is moved into place. tar refuses absolute and `..`
 * member paths by default (no -P); the tree check catches anything else. `cwd` is a run directory
 * (`<voiceDir>/run/<name>`, see runDirOf; default `<archive dir>/run/extract`); `signal` kills tar (cancel).
 */
export async function extractArchive(
  archive: string,
  kind: 'zip' | 'tgz',
  into: string,
  o: { osName?: NodeJS.Platform; timeoutMs?: number; cwd?: string; signal?: AbortSignal; strip?: number } = {},
): Promise<void> {
  await fs.promises.mkdir(into, { recursive: true });
  const flags = kind === 'zip' ? '-xf' : '-xzf';
  // npm tarballs keep everything under package/, the model archive under its own folder: dropped (a fixed small integer from the table)
  const strip = Number.isInteger(o.strip) && o.strip! > 0 && o.strip! <= 3 ? [`--strip-components=${o.strip}`] : [];
  const args = [flags, archive, '-C', into, ...strip];
  const r = await runOnce(
    { command: tarCommand(o.osName ?? process.platform), args, cwd: o.cwd ?? runDirOf(path.dirname(archive), 'extract') },
    { timeoutMs: o.timeoutMs ?? 10 * 60_000, ...(o.signal ? { signal: o.signal } : {}) },
  );
  if (r.code !== 0) throw new Error(`falha ao extrair (${r.error ?? `código ${r.code}`})`);
}
