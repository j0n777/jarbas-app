import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { codexPreset, hermesPreset, type PtyPreset, shellPreset } from '@jarbas/adapter-pty';
import { claudePresetFor } from '../agents';
import type { FactoryContext, RemoteBridgesSetup } from '../daemon';
import { createHermesBridge, type HermesBridge } from '../hermes-bridge';
import { isInsideOrSame, isTemporaryDataDir, realLocation, samePath, type ScriptedGateDirs } from './scripted-gate';

/*
 * TEST ONLY switches of Plan 3S-2, all behind the temporary-data-dir rule (isTemporaryDataDir):
 * - JARBAS_TEST_HOME: a stand-in for `~` (where the external session folders are scanned); never the real home;
 * - JARBAS_TEST_AGENTS=fake: the claude preset launches fake-agent.mjs (a Node script that records its argv and echoes
 *   stdin) instead of `claude`, so an e2e can prove `--resume <id>` reached the adapter without any real agent.
 */
export const FAKE_AGENT_LOG_ENV = 'JARBAS_FAKE_AGENT_LOG';
export const FAKE_AGENT_SCRIPT = fileURLToPath(new URL('./fake-agent.mjs', import.meta.url));
/** Where the fake agent appends one JSON line per launch ({at, argv}). */
export const fakeAgentLog = (dataDir: string): string => path.join(dataDir, 'fake-agent.log');

/**
 * The e2e's stand-in for `~`: JARBAS_TEST_HOME, only with a temporary data dir, absolute, strictly inside the temp dir
 * and neither inside nor holding the data dir (real locations). Undefined otherwise (the caller then uses os.homedir()).
 */
export function testHomeIfAllowed(env: NodeJS.ProcessEnv, dataDir: string, dirs: ScriptedGateDirs = {}): string | undefined {
  if (!isTemporaryDataDir(dataDir, dirs)) return undefined;
  const raw = env.JARBAS_TEST_HOME;
  if (!raw || !path.isAbsolute(raw)) return undefined;
  const tmp = realLocation(dirs.tmpDir ?? os.tmpdir());
  const home = realLocation(raw);
  const data = realLocation(dataDir);
  if (!tmp || !home || !data) return undefined;
  if (!isInsideOrSame(tmp, home) || samePath(tmp, home)) return undefined;
  if (isInsideOrSame(data, home) || isInsideOrSame(home, data)) return undefined;
  return home;
}

/**
 * The home the external-session scan reads (Plan 3S-2). A temporary data dir (every e2e, every TEST ONLY gate) never
 * scans the real home: it gets the accepted JARBAS_TEST_HOME or nothing at all (undefined). A real data dir scans
 * os.homedir() and ignores JARBAS_TEST_HOME.
 */
export function externalHomeFor(env: NodeJS.ProcessEnv, dataDir: string, dirs: ScriptedGateDirs = {}): string | undefined {
  if (isTemporaryDataDir(dataDir, dirs)) return testHomeIfAllowed(env, dataDir, dirs);
  return dirs.homeDir ?? os.homedir();
}

/** TEST ONLY (Item 0): the file the fake account probe reads, inside the accepted test home. */
export const FAKE_ACCOUNTS_FILE = '.jarbas-fake-accounts.json';

/**
 * How the daemon learns the accounts (Item 0 §1). A real data dir probes the real tools. A temporary data dir NEVER does
 * (the e2e and every test must not run, or even see, the real `claude`/`codex`): with JARBAS_TEST_ACCOUNTS=fake and an
 * accepted JARBAS_TEST_HOME it reads `<testHome>/.jarbas-fake-accounts.json`; otherwise nothing is probed (all unknown).
 */
export function accountsModeFor(env: NodeJS.ProcessEnv, dataDir: string, dirs: ScriptedGateDirs = {}): { kind: 'real' } | { kind: 'fake'; file: string } | { kind: 'none' } {
  if (!isTemporaryDataDir(dataDir, dirs)) return { kind: 'real' };
  if (env.JARBAS_TEST_ACCOUNTS !== 'fake') return { kind: 'none' };
  const home = testHomeIfAllowed(env, dataDir, dirs);
  return home === undefined ? { kind: 'none' } : { kind: 'fake', file: path.join(home, FAKE_ACCOUNTS_FILE) };
}

/** TEST ONLY: what the stand-in bridges run, inside the accepted test home. */
export const FAKE_BRIDGES_FILE = '.jarbas-fake-bridges.json';

/**
 * Stand-ins for the bridges to other agents, so an e2e can use their screen. A temporary data dir NEVER reaches the
 * user's real `hermes`, a Grok routine or `muse-assistant`: with JARBAS_TEST_BRIDGES=fake and an accepted
 * JARBAS_TEST_HOME, `<testHome>/.jarbas-fake-bridges.json` names the Node to run, the arguments of the two fake programs
 * and the file that receives each Grok POST (nothing is sent anywhere). Undefined otherwise: no bridge at all.
 */
export function fakeBridgesFor(env: NodeJS.ProcessEnv, dataDir: string, dirs: ScriptedGateDirs = {}): { hermes: HermesBridge; remote: RemoteBridgesSetup } | undefined {
  if (env.JARBAS_TEST_BRIDGES !== 'fake') return undefined;
  const home = testHomeIfAllowed(env, dataDir, dirs);
  if (home === undefined) return undefined;
  const f = JSON.parse(fs.readFileSync(path.join(home, FAKE_BRIDGES_FILE), 'utf8')) as { node: string; hermes: string[]; muse: string[]; grokLog: string };
  return {
    hermes: createHermesBridge({ binary: { file: f.node, args: f.hermes } }),
    remote: {
      grok: {
        fetch: async (url, init) => {
          fs.appendFileSync(f.grokLog, `${JSON.stringify({ url, headers: init.headers, body: init.body })}\n`);
          return new Response('', { status: 200 });
        },
      },
      muse: { binary: { file: f.node, args: f.muse } },
    },
  };
}

export function isFakeAgentsAllowed(env: NodeJS.ProcessEnv, dataDir: string, dirs: ScriptedGateDirs = {}): boolean {
  return env.JARBAS_TEST_AGENTS === 'fake' && isTemporaryDataDir(dataDir, dirs);
}

/**
 * The presets under JARBAS_TEST_AGENTS=fake: shell, codex and hermes as usual (codex without resume: the probe never
 * ran), and the claude preset run by this very Node on fake-agent.mjs with the real hook settings/env (so the session
 * is created, resumed and audited exactly like a real one). The log path goes through extraEnv (JARBAS_* in extraEnv
 * reaches the child; the preset's base env never carries it).
 */
export function fakeAgentPresets(ctx: FactoryContext): PtyPreset[] {
  const claude = claudePresetFor(ctx);
  const logFile = fakeAgentLog(ctx.dataDir);
  const resumeArgs = claude.resumeArgs;
  const fake: PtyPreset = {
    ...claude,
    command: process.execPath,
    args: (c) => [FAKE_AGENT_SCRIPT, ...claude.args(c)],
    ...(resumeArgs ? { resumeArgs: (c, state) => [FAKE_AGENT_SCRIPT, ...resumeArgs.call(claude, c, state)] } : {}),
    extraEnv: (c) => ({ ...(claude.extraEnv?.(c) ?? {}), [FAKE_AGENT_LOG_ENV]: logFile, ELECTRON_RUN_AS_NODE: '1' }),
  };
  return [shellPreset, codexPreset, hermesPreset, fake];
}
