import path from 'node:path';
import { createPtyFactory } from '@jarbas/adapter-pty';
import { resolveExecutable } from '@jarbas/platform';
import { AccountError, defaultAccountRun, fakeAccountProbe, realAccountProbe } from './accounts';
import { fakeLoginLauncher, windowsLoginLauncher } from './login-launcher';
import {
  brainSetupFromProbe,
  buildPtyPresets,
  CLAUDE_UNAVAILABLE,
  type ClaudeProbe,
  type AgyProbe,
  agyProbeDeps,
  probeAgy,
  type OpencodeProbe,
  probeOpencode,
  type CodexProbe,
  defaultProbeDeps,
  probeClaude,
  probeCodex,
  withUnavailablePreset,
} from './agents';
import { log, runCli } from './cli';
import { createHermesBridge } from './hermes-bridge';
import { selectBrainSetup } from './testing/scripted-gate';
import { accountsModeFor, externalHomeFor, fakeAgentPresets, fakeBridgesFor, isFakeAgentsAllowed } from './testing/test-gate';

// One probe gates the claude preset (>= 2.1.0) and, separately, the brain (>= 2.1.287 + confinement options); another
// (3S-2) gates `codex resume`. They run inside startDaemon, after argument parsing and the data-dir lock (a second
// jarbasd exits without spawning anything), and in parallel with opening the database.
let probe: Promise<ClaudeProbe> | undefined;
const claudeProbe = () => (probe ??= probeClaude(defaultProbeDeps(log)));
let codex: Promise<CodexProbe> | undefined;
const codexProbe = () => (codex ??= probeCodex(defaultProbeDeps(log)));
let agy: Promise<AgyProbe> | undefined;
const agyProbe = () => (agy ??= probeAgy(agyProbeDeps(log)));
let opencode: Promise<OpencodeProbe> | undefined;
const opencodeProbe = () => (opencode ??= probeOpencode(defaultProbeDeps(log)));

await runCli(
  async (ctx) => {
    // TEST ONLY: JARBAS_TEST_AGENTS=fake with a temporary data dir: the claude preset runs fake-agent.mjs (no probe)
    if (isFakeAgentsAllowed(process.env, ctx.dataDir)) {
      log('TEST ONLY: fake agents enabled (JARBAS_TEST_AGENTS=fake with a temporary data dir)');
      return { pty: createPtyFactory(fakeAgentPresets(ctx)) };
    }
    const [p, cx, ag, oc] = await Promise.all([claudeProbe(), codexProbe(), agyProbe(), opencodeProbe()]);
    ctx.skillsSupported = p.ok && p.skills;
    const pty = createPtyFactory(buildPtyPresets(ctx, { claude: p.ok, codexResume: cx.ok, agyResume: ag.ok, opencode: oc, skills: p.ok && p.skills }));
    return { pty: p.ok ? pty : withUnavailablePreset(pty, 'claude', `${CLAUDE_UNAVAILABLE}: ${p.reason}`) };
  },
  {
    // JARBAS_TEST_BRAIN=scripted with a temporary data dir: the scripted test brain (loaded only then); else the real one
    brain: (ctx) =>
      selectBrainSetup({ env: process.env, dataDir: ctx.dataDir, real: async () => brainSetupFromProbe(await claudeProbe(), log), log }),
    // Item 0 §1: accounts. A real data dir probes the real tools (read-only); a temporary one never does (fake file or inert)
    accounts: (ctx) => {
      const mode = accountsModeFor(process.env, ctx.dataDir);
      if (mode.kind === 'real') {
        return {
          probe: realAccountProbe({ resolve: (name) => resolveExecutable(name), run: defaultAccountRun, log }),
          launcher: windowsLoginLauncher({ resolve: (name) => resolveExecutable(name) }),
        };
      }
      if (mode.kind === 'fake') {
        return {
          probe: fakeAccountProbe(mode.file),
          launcher: fakeLoginLauncher({ logFile: path.join(ctx.dataDir, 'fake-login.log'), accountsFile: mode.file }),
        };
      }
      return {
        probe: async (provider) => ({ provider, state: 'unknown' }),
        launcher: {
          launch: async () => {
            throw new AccountError('unsupported_platform');
          },
        },
      };
    },
    // Hermes bridge: only with a real data dir (a temporary one, i.e. a test, never reaches the user's real `hermes`:
    // stand-ins under JARBAS_TEST_BRIDGES=fake, else none)
    hermes: (ctx) => (accountsModeFor(process.env, ctx.dataDir).kind === 'real' ? createHermesBridge() : fakeBridgesFor(process.env, ctx.dataDir)?.hermes),
    // Grok Bot and Muse: same rule (nothing of a test leaves this computer)
    remoteBridges: (ctx) => (accountsModeFor(process.env, ctx.dataDir).kind === 'real' ? {} : fakeBridgesFor(process.env, ctx.dataDir)?.remote),
    // Media keys and the Spotify search: same rule (a test data dir never presses a key of the user's machine)
    media: (ctx) => (accountsModeFor(process.env, ctx.dataDir).kind === 'real' ? {} : undefined),
    // Programs, links and one PowerShell command: same rule — a test data dir never launches anything on the user's machine
    pc: (ctx) => (accountsModeFor(process.env, ctx.dataDir).kind === 'real' ? {} : undefined),
    // Plan 3S-2: the home to scan (JARBAS_TEST_HOME only under the temporary-data-dir rule) and what can be resumed
    external: async (ctx) => {
      // a temporary data dir scans only an accepted JARBAS_TEST_HOME, else nothing — never the real home
      const homeDir = externalHomeFor(process.env, ctx.dataDir);
      if (homeDir === undefined) log('external sessions: no home to scan (temporary data dir without an accepted JARBAS_TEST_HOME)');
      if (isFakeAgentsAllowed(process.env, ctx.dataDir)) return { homeDir, resumable: { claude: true, codex: false } };
      const [p, cx] = await Promise.all([claudeProbe(), codexProbe()]);
      return { homeDir, resumable: { claude: p.ok, codex: cx.ok } };
    },
  },
);
