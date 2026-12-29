import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getPlatform } from '@jarbas/platform';
import type { BrainSetup } from '../brain-host';

type Logger = (msg: string, extra?: Record<string, unknown>) => void;

/** The brain is reported unavailable with this when the test switch is set but the data dir is not temporary. */
export const SCRIPTED_REFUSED = 'JARBAS_TEST_BRAIN=scripted recusado: o diretório de dados não é temporário';

/**
 * The real location of `p` with every symlink/junction resolved, also for a path not created yet: its nearest
 * existing ancestor is resolved and the missing tail appended. Undefined when a component exists but cannot be
 * resolved (e.g. a dangling link): never decided by string.
 */
export function realLocation(p: string): string | undefined {
  let cur = path.resolve(p);
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...tail);
    } catch {
      try {
        fs.lstatSync(cur);
        return undefined; // exists (a link) but does not resolve
      } catch {
        // does not exist: try its parent
      }
      const parent = path.dirname(cur);
      if (parent === cur) return undefined;
      tail.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

/** Where the directories the gate compares come from (the real OS values by default; overridable in tests). */
export interface ScriptedGateDirs {
  tmpDir?: string;
  homeDir?: string;
  /** The platform's default Jarbas data dir (the user's real data). */
  defaultDataDir?: string;
}

/**
 * The directory rule every TEST ONLY switch shares: a data dir strictly inside the OS temp dir (real locations), never
 * the user's real data dir (nor inside/holding it), and never when the temp dir is (or contains) the home dir — a
 * TEMP/TMPDIR override would make all the user's files "temporary".
 */
export function isTemporaryDataDir(dataDir: string, dirs: ScriptedGateDirs = {}): boolean {
  const tmp = realLocation(dirs.tmpDir ?? os.tmpdir());
  const home = realLocation(dirs.homeDir ?? os.homedir());
  const real = realLocation(dirs.defaultDataDir ?? getPlatform(process.platform, process.env).dataDir());
  const data = realLocation(dataDir);
  if (tmp === undefined || home === undefined || real === undefined || data === undefined) return false;
  if (isInsideOrSame(tmp, home)) return false;
  if (isInsideOrSame(real, data) || isInsideOrSame(data, real)) return false;
  return isInsideOrSame(tmp, data) && !samePath(tmp, data);
}

/** Only with JARBAS_TEST_BRAIN=scripted AND a temporary data dir (isTemporaryDataDir). */
export function isScriptedBrainAllowed(env: NodeJS.ProcessEnv, dataDir: string, dirs: ScriptedGateDirs = {}): boolean {
  if (env.JARBAS_TEST_BRAIN !== 'scripted') return false;
  return isTemporaryDataDir(dataDir, { ...dirs, defaultDataDir: dirs.defaultDataDir ?? getPlatform(process.platform, env).dataDir() });
}

const fold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);

export function samePath(a: string, b: string): boolean {
  return path.relative(fold(a), fold(b)) === '';
}

/** `child` is `parent` itself or somewhere below it (both already resolved). */
export function isInsideOrSame(parent: string, child: string): boolean {
  const rel = path.relative(fold(parent), fold(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * The CLI's brain: the real one, unless the test switch is set. With JARBAS_TEST_BRAIN=scripted the test-only
 * scripted brain is loaded (dynamic import: never otherwise) when the data dir is temporary; with any other data dir
 * the brain is unavailable — neither the scripted brain nor, surprisingly, the real one.
 */
export async function selectBrainSetup(o: {
  env: NodeJS.ProcessEnv;
  dataDir: string;
  real: () => Promise<BrainSetup>;
  log: Logger;
}): Promise<BrainSetup> {
  if (o.env.JARBAS_TEST_BRAIN !== 'scripted') return o.real();
  if (!isScriptedBrainAllowed(o.env, o.dataDir)) {
    o.log(
      'TEST ONLY: scripted brain refused (JARBAS_TEST_BRAIN=scripted needs a data dir inside the OS temp dir, away from the default data dir, with the temp dir outside the home dir)',
    );
    return { unavailable: SCRIPTED_REFUSED };
  }
  const { scriptedBrainSetup } = await import('./scripted-brain');
  o.log('TEST ONLY: scripted brain enabled (JARBAS_TEST_BRAIN=scripted with a temporary data dir)');
  return scriptedBrainSetup();
}
