import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getPlatform } from '@jarbas/platform';
import type { SessionInfo } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeBrainProvider } from '@jarbas/brain';
import {
  BRAIN_HELP_FLAGS,
  brainSetupFromProbe,
  buildPtyPresets, probeAgy,
  HANDOFF_HELP_FLAGS,
  helpListsResume,
  helpSupportsPromptTool,
  isVersionAtLeast,
  MIN_BRAIN_VERSION,
  MIN_CLAUDE_PRESET_VERSION,
  missingHelpFlags,
  parseClaudeVersion,
  PRESET_HELP_FLAGS,
  SKILLS_HELP_FLAGS,
  probeClaude,
  probeCodex, probeOpencode,
} from '../src/agents';
import { HookRegistry } from '../src/hook-registry';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

type LogCall = { msg: string; extra?: Record<string, unknown> };
const logger = () => {
  const calls: LogCall[] = [];
  return { calls, log: (msg: string, extra?: Record<string, unknown>) => void calls.push({ msg, ...(extra ? { extra } : {}) }) };
};

const HELP_OK = [
  'Usage: claude [options] [command] [prompt]',
  '  --allowedTools, --allowed-tools <tools...>  Comma or space-separated list of tool names to allow',
  '  --disable-slash-commands        Disable all skills',
  '  --include-partial-messages      Include partial message chunks as they arrive (only works with --print and --output-format=stream-json)',
  '  --mcp-config <configs...>       Load MCP servers from JSON files or strings',
  '  --no-session-persistence        Disable session persistence',
  '  --permission-mode <mode>        Permission mode to use for the session',
  '  --permission-prompts <target>   Who answers permission prompts',
  '  --plugin-dir <path>             Load plugins from a directory for this session only (repeatable)',
  '  --restricted                    Restricted mode: removes the built-in',
  '                                  --tools names them, and ignores user settings',
  '  -r, --resume [value]            Resume a conversation by session ID',
  '  --setting-sources <sources>     Comma-separated list of setting sources',
  '  --settings <file-or-json>       Path to a settings JSON file',
  '  --strict-mcp-config             Only use MCP servers from --mcp-config',
  '  --tools <tools...>              Specify the list of available tools',
].join('\n');
const without = (flag: string) =>
  HELP_OK.split('\n')
    .filter((l) => !new RegExp(`^ {2}(?:-\\w, )?${flag}(?![\\w-])`).test(l))
    .join('\n');

describe('claude version and options', () => {
  it('parses the version printed by `claude --version`', () => {
    expect(parseClaudeVersion('2.1.181 (Claude Code)\n')).toEqual([2, 1, 181]);
    expect(parseClaudeVersion('  10.0.3\r\n')).toEqual([10, 0, 3]);
    expect(parseClaudeVersion('Claude Code')).toBeUndefined();
    expect(parseClaudeVersion('')).toBeUndefined();
    expect(parseClaudeVersion('v2.1')).toBeUndefined();
  });

  it('gates the claude preset on >=2.1.0 and the brain on >=2.1.287', () => {
    expect(MIN_CLAUDE_PRESET_VERSION).toEqual([2, 1, 0]);
    expect(MIN_BRAIN_VERSION).toEqual([2, 1, 287]);
    expect(isVersionAtLeast([2, 1, 287], MIN_BRAIN_VERSION)).toBe(true);
    expect(isVersionAtLeast([2, 1, 300], MIN_BRAIN_VERSION)).toBe(true);
    expect(isVersionAtLeast([3, 0, 0], MIN_BRAIN_VERSION)).toBe(true);
    expect(isVersionAtLeast([2, 1, 286], MIN_BRAIN_VERSION)).toBe(false);
    expect(isVersionAtLeast([2, 0, 999], MIN_BRAIN_VERSION)).toBe(false);
    expect(isVersionAtLeast([2, 1, 0], MIN_CLAUDE_PRESET_VERSION)).toBe(true);
    expect(isVersionAtLeast([2, 0, 99], MIN_CLAUDE_PRESET_VERSION)).toBe(false);
  });

  it('lists the options each gate needs', () => {
    expect(PRESET_HELP_FLAGS).toEqual(['--settings', '--setting-sources', '--permission-mode', '--resume']);
    expect(HANDOFF_HELP_FLAGS).toEqual(['--no-session-persistence']);
    expect(BRAIN_HELP_FLAGS).toEqual([
      '--tools', '--strict-mcp-config', '--permission-prompts', '--restricted', '--mcp-config', '--allowedTools', '--disable-slash-commands',
    ]);
    expect(missingHelpFlags(HELP_OK, PRESET_HELP_FLAGS)).toEqual([]);
    expect(missingHelpFlags(HELP_OK, BRAIN_HELP_FLAGS)).toEqual([]);
  });

  it('finds missing flags only on option lines (two-space indent), as whole options', () => {
    expect(missingHelpFlags(without('--permission-prompts'), BRAIN_HELP_FLAGS)).toEqual(['--permission-prompts']);
    // a longer option does not count as the required one
    expect(missingHelpFlags(HELP_OK.replace('--tools <tools...>', '--toolsets <sets>'), BRAIN_HELP_FLAGS)).toEqual(['--tools']);
    expect(missingHelpFlags(HELP_OK.replace('--tools <tools...>', '--tools-x <sets>'), BRAIN_HELP_FLAGS)).toEqual(['--tools']);
    // a flag mentioned in a description continuation line (deep indent) or in prose is not an option
    const prose = `${without('--tools')}\n                                  --tools <tools...>  mentioned in a description`;
    expect(missingHelpFlags(prose, BRAIN_HELP_FLAGS)).toEqual(['--tools']);
    expect(missingHelpFlags(`${without('--restricted')}\n  --safe        like --restricted, but safer`, BRAIN_HELP_FLAGS)).toEqual(['--restricted']);
    expect(missingHelpFlags('--tools --strict-mcp-config --permission-prompts --restricted', BRAIN_HELP_FLAGS)).toEqual([...BRAIN_HELP_FLAGS]);
    // the short-alias form `-x, --flag` counts
    expect(missingHelpFlags(HELP_OK.replace('  --tools <tools...>', '  -t, --tools <tools...>'), BRAIN_HELP_FLAGS)).toEqual([]);
    expect(missingHelpFlags(HELP_OK.replace('  -r, --resume', '  --resume'), PRESET_HELP_FLAGS)).toEqual([]);
  });
});

// the real `claude --help` of 2.1.326: no option line for --permission-prompt-tool, only the description of --permission-prompts
const HELP_PROMPTS = [
  '  --permission-prompts <target>         Who answers permission prompts with',
  '                                        --print: "host" (the SDK host or',
  '                                        --permission-prompt-tool) or "none"',
  '                                        (nobody: anything that would prompt is',
  '                                        denied automatically)',
  '  --plugin-dir <path>                   Load a plugin from a directory',
].join('\n');

describe('helpSupportsPromptTool (Conexões)', () => {
  it('accepts the option line, or the name inside the --permission-prompts description (hidden option, 2.1.326)', () => {
    expect(helpSupportsPromptTool(`${HELP_OK}
  --permission-prompt-tool <tool>  MCP tool to use for permission prompts`)).toBe(true);
    expect(helpSupportsPromptTool(`${without('--permission-prompts')}
${HELP_PROMPTS}`)).toBe(true);
  });
  it('refuses when neither is there, or the name is only in another option or in prose', () => {
    expect(helpSupportsPromptTool(HELP_OK)).toBe(false);
    expect(helpSupportsPromptTool(`${HELP_OK}
  --plugin-dir <path>  mentions --permission-prompt-tool in passing`)).toBe(false);
    expect(helpSupportsPromptTool(`${HELP_OK}
  --permission-prompts <target>  Who answers
  --other  --permission-prompt-tool`)).toBe(false);
    expect(helpSupportsPromptTool('')).toBe(false);
  });
  it('the probe carries it to the brain setup, which is the only thing that lets servers load', async () => {
    const { log } = logger();
    const abs = path.resolve('/x/claude.exe');
    const run = (help: string) => async (_f: string, args: string[]) => (args[0] === '--version' ? '2.1.326 (Claude Code)' : help);
    const ok = await probeClaude({ resolve: async () => abs, run: run(`${without('--permission-prompts')}
${HELP_PROMPTS}`), log });
    const no = await probeClaude({ resolve: async () => abs, run: run(HELP_OK), log });
    if (!ok.ok || !no.ok || !ok.brain.ok || !no.brain.ok) throw new Error('expected ok');
    expect(ok.brain.promptTool).toBe(true);
    expect(no.brain.promptTool).toBe(false);
    const a = brainSetupFromProbe(ok, () => {});
    const b = brainSetupFromProbe(no, () => {});
    expect('promptTool' in a && a.promptTool).toBe(true);
    expect('promptTool' in b && b.promptTool).toBe(false);
  });
});

describe('probeClaude', () => {
  const abs = path.resolve('/opt/bin/claude');
  const run = (version: string, help = HELP_OK) => async (_file: string, args: string[]) => (args[0] === '--version' ? version : help);

  it('accepts a supported version and help for both, running the resolved absolute path', async () => {
    const { calls, log } = logger();
    const runs: Array<{ file: string; args: string[] }> = [];
    const probe = await probeClaude({
      resolve: async (name) => (name === 'claude' ? abs : undefined),
      run: async (file, args) => {
        runs.push({ file, args });
        return args[0] === '--version' ? '2.1.287 (Claude Code)\n' : HELP_OK;
      },
      log,
    });
    expect(probe).toEqual({ ok: true, path: abs, version: '2.1.287', skills: true, brain: { ok: true, handoff: true, partial: true, promptTool: false } });
    expect(runs).toEqual([
      { file: abs, args: ['--version'] },
      { file: abs, args: ['--help'] },
    ]);
    expect(calls).toContainEqual({ msg: 'claude detectado', extra: { path: abs, version: '2.1.287' } });
  });

  it('is unavailable (logged) when claude is not installed', async () => {
    const { calls, log } = logger();
    let ran = false;
    const probe = await probeClaude({
      resolve: async () => undefined,
      run: async () => {
        ran = true;
        return '';
      },
      log,
    });
    expect(probe).toEqual({ ok: false, reason: 'claude não encontrado' });
    expect(ran).toBe(false);
    expect(calls.map((c) => c.msg)).toEqual(['claude não encontrado; cérebro e preset claude desativados']);
  });

  it.each([
    ['too old for the preset', '2.0.99 (Claude Code)', /versão do claude 2\.0\.99 antiga demais \(mínimo 2\.1\.0\)/],
    ['unparseable', 'something went wrong', /versão do claude ilegível/],
  ])('disables both when the version is %s', async (_label, out, reason) => {
    const { calls, log } = logger();
    const probe = await probeClaude({ resolve: async () => abs, run: run(out), log });
    expect(probe.ok).toBe(false);
    if (!probe.ok) expect(probe.reason).toMatch(reason);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.msg).toMatch(/cérebro e preset claude desativados/);
    expect(calls[0]!.extra).toMatchObject({ path: abs, required: '>=2.1.0' });
  });

  it('Front 4: --plugin-dir listed as an option line makes skills true; absent (or only in prose) makes it false with the preset and the brain kept', async () => {
    expect(SKILLS_HELP_FLAGS).toEqual(['--plugin-dir']);
    const { calls, log } = logger();
    const probe = await probeClaude({ resolve: async () => abs, run: run('2.1.300', without('--plugin-dir')), log });
    expect(probe).toEqual({ ok: true, path: abs, version: '2.1.300', skills: false, brain: { ok: true, handoff: true, partial: true, promptTool: false } });
    expect(calls.some((c) => /sem --plugin-dir/.test(c.msg))).toBe(true);
    const prose = `${without('--plugin-dir')}\n    (use --plugin-dir to load a plugin)`;
    expect(await probeClaude({ resolve: async () => abs, run: run('2.1.300', prose), log })).toMatchObject({ ok: true, skills: false });
    expect(await probeClaude({ resolve: async () => abs, run: run('2.1.300'), log })).toMatchObject({ ok: true, skills: true });
  });

  it('keeps the preset but disables the brain on a version below 2.1.287', async () => {
    const { calls, log } = logger();
    const probe = await probeClaude({ resolve: async () => abs, run: run('2.1.200 (Claude Code)'), log });
    expect(probe).toEqual({
      ok: true, path: abs, version: '2.1.200', skills: true,
      brain: { ok: false, reason: 'versão do claude 2.1.200 antiga demais para o cérebro (mínimo 2.1.287)' },
    });
    expect(calls.some((c) => /cérebro desativado \(preset claude mantido\)/.test(c.msg))).toBe(true);
    expect(calls.some((c) => /cérebro e preset claude desativados/.test(c.msg))).toBe(false);
  });

  it('keeps the preset but disables the brain when `claude --help` lacks a brain option', async () => {
    const { calls, log } = logger();
    const probe = await probeClaude({ resolve: async () => abs, run: run('2.1.300', without('--permission-prompts')), log });
    expect(probe).toEqual({ ok: true, path: abs, version: '2.1.300', skills: true, brain: { ok: false, reason: 'claude sem suporte a --permission-prompts' } });
    const c = calls.find((x) => /cérebro desativado/.test(x.msg));
    expect(c?.extra).toMatchObject({ missing: ['--permission-prompts'] });
  });

  it('keeps the brain but withholds the hand-off summary when `claude --help` lacks --no-session-persistence', async () => {
    const { calls, log } = logger();
    const probe = await probeClaude({ resolve: async () => abs, run: run('2.1.300', without('--no-session-persistence')), log });
    expect(probe).toEqual({ ok: true, path: abs, version: '2.1.300', skills: true, brain: { ok: true, handoff: false, partial: true, promptTool: false } });
    expect(calls.find((x) => /resumo de transferência/.test(x.msg))?.extra).toMatchObject({ missing: ['--no-session-persistence'] });
    if (!probe.ok) throw new Error('expected ok');
    const setup = brainSetupFromProbe(probe, () => {});
    if (!('createProvider' in setup)) throw new Error('expected a provider factory');
    expect(setup.summarize).toBeUndefined();
    expect(setup.reflect).toBeUndefined();
  });

  it('keeps the brain without streaming when `claude --help` lacks --include-partial-messages (the flag is never passed)', async () => {
    const { calls, log } = logger();
    const probe = await probeClaude({ resolve: async () => abs, run: run('2.1.300', without('--include-partial-messages')), log });
    expect(probe).toEqual({ ok: true, path: abs, version: '2.1.300', skills: true, brain: { ok: true, handoff: true, partial: false, promptTool: false } });
    expect(calls.find((x) => /texto parcial/.test(x.msg))?.extra).toMatchObject({ missing: ['--include-partial-messages'] });
    if (!probe.ok) throw new Error('expected ok');
    const setup = brainSetupFromProbe(probe, () => {});
    if (!('createProvider' in setup)) throw new Error('expected a provider factory');
    const args = (setup.createProvider({ workDir: path.resolve('/w'), mcpConfigPath: path.resolve('/m/mcp.json'), systemPrompt: 'P' }) as ClaudeBrainProvider).buildArgs();
    expect(args).not.toContain('--include-partial-messages');
  });

  it('passes --include-partial-messages and the chosen model to the provider when the probe saw the flag', async () => {
    const { log } = logger();
    const probe = await probeClaude({ resolve: async () => abs, run: run('2.1.300'), log });
    if (!probe.ok) throw new Error('expected ok');
    const setup = brainSetupFromProbe(probe, () => {});
    if (!('createProvider' in setup)) throw new Error('expected a provider factory');
    const cfg = { workDir: path.resolve('/w'), mcpConfigPath: path.resolve('/m/mcp.json'), systemPrompt: 'P' };
    const withModel = (setup.createProvider({ ...cfg, model: 'sonnet' }) as ClaudeBrainProvider).buildArgs();
    expect(withModel).toContain('--include-partial-messages');
    expect(withModel[withModel.indexOf('--model') + 1]).toBe('sonnet');
    expect((setup.createProvider(cfg) as ClaudeBrainProvider).buildArgs()).not.toContain('--model');
  });

  it('disables both when `claude --help` lacks a preset option', async () => {
    const { calls, log } = logger();
    const probe = await probeClaude({ resolve: async () => abs, run: run('2.1.300', without('--setting-sources')), log });
    expect(probe).toEqual({ ok: false, reason: 'claude sem suporte a --setting-sources' });
    expect(calls[0]!.msg).toMatch(/cérebro e preset claude desativados/);
    expect(calls[0]!.extra).toMatchObject({ missing: ['--setting-sources'] });
  });

  it('disables both when `claude --version` or `--help` fails or times out', async () => {
    const { calls, log } = logger();
    const probe = await probeClaude({
      resolve: async () => abs,
      run: async () => {
        throw new Error('timed out');
      },
      log,
    });
    expect(probe).toEqual({ ok: false, reason: 'falha ao executar o claude' });
    expect(calls[0]!.msg).toMatch(/cérebro e preset claude desativados/);
    expect(calls[0]!.extra).toMatchObject({ error: 'timed out' });
    const help = await probeClaude({
      resolve: async () => abs,
      run: async (_f, args) => {
        if (args[0] === '--help') throw new Error('boom');
        return '2.1.287';
      },
      log,
    });
    expect(help).toEqual({ ok: false, reason: 'falha ao executar o claude' });
  });
});

describe('brainSetupFromProbe', () => {
  const exe = path.resolve('/opt/bin/claude.exe');
  it('carries the probe failure reason', () => {
    expect(brainSetupFromProbe({ ok: false, reason: 'claude não encontrado' }, () => {})).toEqual({ unavailable: 'claude não encontrado' });
  });

  it('carries the brain-only failure reason (the preset may still be offered)', () => {
    const probe = { ok: true as const, path: exe, version: '2.1.200', brain: { ok: false as const, reason: 'antiga demais' } };
    expect(brainSetupFromProbe(probe, () => {})).toEqual({ unavailable: 'antiga demais' });
  });

  it('refuses a batch shim (the brain needs the native executable)', () => {
    const setup = brainSetupFromProbe({ ok: true, path: path.resolve('/opt/bin/claude.cmd'), version: '2.1.287', skills: true, brain: { ok: true } }, () => {});
    expect(setup).toEqual({ unavailable: 'o cérebro exige o executável nativo do claude (encontrado claude.cmd)' });
  });

  it('creates ClaudeBrainProviders on the probed path, inside <dataDir>/brain', () => {
    // fail-closed: a probe without the hand-off verdict never gets a summarizer; with it, it does
    const bare = brainSetupFromProbe({ ok: true, path: exe, version: '2.1.287', skills: true, brain: { ok: true } }, () => {});
    expect('createProvider' in bare && bare.summarize).toBeFalsy();
    const setup = brainSetupFromProbe({ ok: true, path: exe, version: '2.1.287', skills: true, brain: { ok: true, handoff: true } }, () => {});
    if (!('createProvider' in setup)) throw new Error('expected a provider factory');
    expect(typeof setup.summarize).toBe('function');
    // Front 3: the reflection rides on the same verdict (same confined call)
    expect(typeof setup.reflect).toBe('function');
    expect('createProvider' in bare && bare.reflect).toBeFalsy();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-agents-brain-'));
    dirs.push(dataDir);
    const provider = setup.createProvider({
      workDir: path.join(dataDir, 'brain', 'work'),
      mcpConfigPath: path.join(dataDir, 'brain', 'mcp.json'),
      systemPrompt: 'PROMPT COM ALMA',
    });
    expect(provider).toBeInstanceOf(ClaudeBrainProvider);
    const args = (provider as ClaudeBrainProvider).buildArgs();
    expect(args[args.indexOf('--mcp-config') + 1]).toBe(path.join(dataDir, 'brain', 'mcp.json'));
    // the prompt goes by file (never argv), next to the MCP config
    expect(args).not.toContain('--system-prompt');
    expect(args[args.indexOf('--system-prompt-file') + 1]).toBe(path.join(dataDir, 'brain', 'system-prompt.md'));
  });
});

describe('probeAgy', () => {
  const deps = (help: string, file: string | undefined = '/bin/agy') => ({ resolve: async () => file, run: async () => help, log: () => {} });

  it('resumes only when the help lists --conversation as a flag', async () => {
    expect(await probeAgy(deps('Usage:\n  --continue     x\n  --conversation   Resume a previous conversation by ID\n'))).toEqual({ ok: true, path: '/bin/agy' });
    expect((await probeAgy(deps('  --continue  like --conversation\n'))).ok).toBe(false);
    expect((await probeAgy(deps('', undefined))).ok).toBe(false);
  });
});

describe('buildPtyPresets', () => {
  const info = (id: string, root: string): SessionInfo => ({
    id, nodeId: 'local', kind: 'pty', preset: 'claude', projectRoot: root, title: 't', role: 'worker', status: 'starting', createdAt: 1, updatedAt: 1,
  });

  it('always offers shell, codex, hermes, gemini, antigravity and opencode; claude only when enabled', () => {
    const hooks = new HookRegistry();
    const ctx = { hooks, hookUrl: () => '', dataDir: os.tmpdir() };
    expect(buildPtyPresets(ctx, { claude: false }).map((p) => p.id)).toEqual(['shell', 'codex', 'hermes', 'gemini', 'antigravity', 'opencode']);
    expect(buildPtyPresets(ctx, { claude: true }).map((p) => p.id)).toEqual(['shell', 'codex', 'hermes', 'gemini', 'antigravity', 'opencode', 'claude']);
  });

  it('agy: the Jarbas hook only with the mission approval on, resume only when the probe saw the flag', () => {
    const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-agents-agy-')));
    dirs.push(dataDir);
    const agy = (mission: boolean, agyResume: boolean) =>
      buildPtyPresets({ hooks: new HookRegistry(), hookUrl: () => '', dataDir, missionApproval: () => mission }, { claude: false, agyResume }).find((p) => p.id === 'antigravity')!;
    const run = { info: info('a1', dataDir), platform: getPlatform(), baseEnv: {} };
    expect(agy(false, false).args(run)).toEqual([]);
    expect(agy(false, false).resumeArgs).toBeUndefined();
    expect(agy(true, true).args(run)).toEqual([`--add-dir=${path.join(dataDir, 'agy-hook')}`]);
    expect(agy(true, true).resumeArgs).toBeDefined();
  });

  it('passes the project permission mode to the claude preset', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-agents-plan-'));
    dirs.push(dataDir);
    const claude = buildPtyPresets(
      { hooks: new HookRegistry(), hookUrl: () => '', dataDir, claudePermissionMode: (root) => (root === dataDir ? 'plan' : 'default') },
      { claude: true },
    ).find((p) => p.id === 'claude')!;
    const ctx = (root: string) => ({ info: info('sess1', root), platform: getPlatform(), baseEnv: {} });
    expect(claude.args(ctx(dataDir)).join(' ')).toContain('--permission-mode plan');
    expect(claude.args(ctx(os.tmpdir())).join(' ')).toContain('--permission-mode default');
  });

  it('Front 4: the skill base reaches the claude preset only when the probe saw --plugin-dir; an unusable base (or none) leaves the argv as it was', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-agents-skills-'));
    dirs.push(dataDir);
    const base = path.join(dataDir, 'skillbase');
    fs.mkdirSync(base);
    const calls: string[] = [];
    let dirsNow: string[] = [base];
    const ctxOf = () => ({ hooks: new HookRegistry(), hookUrl: () => '', dataDir, skillPluginDirs: () => (calls.push('verify'), dirsNow) });
    const run = { info: info('sk1', dataDir), platform: getPlatform(), baseEnv: {} };
    const on = buildPtyPresets(ctxOf(), { claude: true, skills: true }).find((p) => p.id === 'claude')!;
    const argsOn = on.args(run);
    expect(argsOn[argsOn.indexOf('--plugin-dir') + 1]).toBe(base.split(path.sep).join('/'));
    expect(on.resumeArgs!(run, 'abc').filter((a) => a === '--plugin-dir')).toHaveLength(1);
    expect(calls).toHaveLength(2); // checked again at each start and resume
    dirsNow = []; // the daemon found a problem: the next session opens without skills
    expect(on.args(run)).not.toContain('--plugin-dir');
    // probe without --plugin-dir (skills not passed), or no daemon binding: never the flag, and the check is not even called
    calls.length = 0;
    const off = buildPtyPresets(ctxOf(), { claude: true }).find((p) => p.id === 'claude')!;
    expect(off.args(run)).not.toContain('--plugin-dir');
    const unbound = buildPtyPresets({ hooks: new HookRegistry(), hookUrl: () => '', dataDir }, { claude: true, skills: true }).find((p) => p.id === 'claude')!;
    expect(unbound.args(run)).not.toContain('--plugin-dir');
    expect(calls).toEqual([]);
  });

  it('wires the claude preset to the hook registry, the live hook URL and <dataDir>/sessions', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-agents-'));
    dirs.push(dataDir);
    const hooks = new HookRegistry();
    let url = '';
    const claude = buildPtyPresets({ hooks, hookUrl: () => url, dataDir }, { claude: true }).find((p) => p.id === 'claude')!;
    const ctx = { info: info('sess1', dataDir), platform: getPlatform(), baseEnv: {} };

    const args = claude.args(ctx);
    const settingsFile = args[args.indexOf('--settings') + 1]!;
    expect(path.resolve(settingsFile)).toBe(path.join(dataDir, 'sessions', 'sess1', 'claude-settings.json'));
    const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8')) as { hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> } };
    const command = settings.hooks.PreToolUse[0]!.hooks[0]!.command;
    expect(command).toContain(process.execPath.replace(/\\/g, '/'));
    expect(command).toContain('jarbas-hook.mjs');

    url = 'http://127.0.0.1:4242'; // read lazily: the server port is only known after listen
    const env = claude.extraEnv!(ctx);
    expect(env.JARBAS_HOOK_URL).toBe('http://127.0.0.1:4242');
    expect(env.JARBAS_SESSION_ID).toBe('sess1');
    expect(hooks.verify('sess1', env.JARBAS_HOOK_TOKEN!)).toBe(true);
  });
});

describe('claude unavailable at boot', () => {
  it('rehydrates claude sessions into a clear not_resumable error and keeps their resume state', async () => {
    const { AuditLog, EventLog, RulesRepo, SessionManager, SessionRepo, Store } = await import('@jarbas/core');
    const { createPtyFactory, PtyAdapter } = await import('@jarbas/adapter-pty');
    const { withUnavailablePreset, CLAUDE_UNAVAILABLE } = await import('../src/agents');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-agents-stub-'));
    dirs.push(root);
    const store = Store.open(':memory:');
    const sessions = new SessionRepo(store);
    const events = new EventLog(store);
    sessions.insert({ id: 'c1', nodeId: 'local', kind: 'pty', preset: 'claude', projectRoot: root, title: 't', role: 'worker', status: 'running', createdAt: 1, updatedAt: 1 });
    sessions.setResumeState('c1', '2f0e3c1a-0b7d-4a8e-9a39-3f7a3c0d9b11');
    const ctx = { hooks: new HookRegistry(), hookUrl: () => '', dataDir: root };
    const factory = withUnavailablePreset(createPtyFactory(buildPtyPresets(ctx, { claude: false })), 'claude', CLAUDE_UNAVAILABLE);
    const manager = new SessionManager({ nodeId: 'local', sessions, events, audit: new AuditLog(store), rules: new RulesRepo(store), factories: { pty: factory } });
    await manager.rehydrate();
    expect(CLAUDE_UNAVAILABLE).toBe('claude indisponível na inicialização');
    expect(manager.get('c1')?.status).toBe('error');
    const err = events.forSession('c1').find((e) => e.event.type === 'error')?.event;
    expect(err).toEqual({ type: 'error', message: CLAUDE_UNAVAILABLE, code: 'not_resumable' });
    expect(sessions.getResumeState('c1')).toBe('2f0e3c1a-0b7d-4a8e-9a39-3f7a3c0d9b11');
    // other presets are untouched; a new claude spawn fails with the same clear error
    const shell = factory.create({ id: 's', nodeId: 'local', kind: 'pty', preset: 'shell', projectRoot: root, title: 't', role: 'worker', status: 'starting', createdAt: 1, updatedAt: 1 });
    expect(shell).toBeInstanceOf(PtyAdapter);
    const spawned = await manager.spawn({ kind: 'pty', preset: 'claude', projectRoot: root, title: 'x' }, { actor: 'user' });
    expect(spawned.status).toBe('error');
    store.close();
  });
});

describe('probeOpencode', () => {
  const probe = (out: string) => probeOpencode({ resolve: async () => '/usr/bin/opencode', run: async () => out, log: () => {} });

  it('accepts version 2.7 and later of line 2, as printed with its v', async () => {
    expect(await probe('opencode v2.7.0\n')).toEqual({ ok: true, version: '2.7.0' });
    expect((await probe('opencode v2.12.3')).ok).toBe(true);
  });

  it.each(['1.3.4', 'opencode v2.6.9', 'v3.0.0', 'nada'])('refuses %s with what to install', async (out) => {
    expect(await probe(out)).toMatchObject({ ok: false, unsupported: true });
  });

  it('absent is not "unsupported": the factory says it is not installed', async () => {
    const r = await probeOpencode({ resolve: async () => undefined, run: async () => '', log: () => {} });
    expect(r).toEqual({ ok: false, reason: 'opencode não encontrado' });
  });
});

describe('probeCodex (3S-2: codex resume only when the CLI says so)', () => {
  const CODEX_HELP = ['Codex CLI', '', 'Usage: codex [OPTIONS] [PROMPT]', '', 'Commands:', '  exec     Run Codex non-interactively', '  resume   Resume a previous interactive session', '  login    Manage login', ''].join('\n');
  it('ok when the executable resolves and --help lists the resume subcommand', async () => {
    const { log } = logger();
    const r = await probeCodex({ resolve: async () => '/usr/bin/codex', run: async (_f, args) => (args[0] === '--help' ? CODEX_HELP : ''), log });
    expect(r).toEqual({ ok: true, path: '/usr/bin/codex' });
  });
  it('not ok: executable missing, help without resume (a word in prose does not count), or a failing run', async () => {
    const { log } = logger();
    expect((await probeCodex({ resolve: async () => undefined, run: async () => CODEX_HELP, log })).ok).toBe(false);
    const prose = CODEX_HELP.replace('  resume   Resume a previous interactive session\n', 'Use the app to resume a chat.\n');
    expect((await probeCodex({ resolve: async () => '/usr/bin/codex', run: async () => prose, log })).ok).toBe(false);
    expect((await probeCodex({ resolve: async () => '/usr/bin/codex', run: async () => { throw new Error('boom'); }, log })).ok).toBe(false);
  });
  it('resume counts only on the command column of the Commands: section', () => {
    expect(helpListsResume(CODEX_HELP)).toBe(true);
    expect(helpListsResume(CODEX_HELP.replace(/\n/g, '\r\n'))).toBe(true);
    // a wrapped description line that starts with "resume", deeper than the command column
    const wrapped = CODEX_HELP.replace('  resume   Resume a previous interactive session\n', '  exec     Run Codex and later\n           resume it from the app\n');
    expect(helpListsResume(wrapped)).toBe(false);
    expect(helpListsResume(CODEX_HELP.replace('  resume   Resume', '  resume-foo   Resume'))).toBe(false);
    // the same line outside Commands: (an Options: section, or no Commands: section at all)
    const options = CODEX_HELP.replace('  resume   Resume a previous interactive session\n', '').concat('Options:\n  resume   not a command\n');
    expect(helpListsResume(options)).toBe(false);
    expect(helpListsResume('Usage: codex\n\n  resume   Resume\n')).toBe(false);
  });
  it('buildPtyPresets offers the resumable codex preset only with codexResume', () => {
    const ctx = { hooks: new HookRegistry(), hookUrl: () => 'http://127.0.0.1:1', dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-agents-')) };
    dirs.push(ctx.dataDir);
    expect(buildPtyPresets(ctx, { claude: false }).find((p) => p.id === 'codex')?.resumeArgs).toBeUndefined();
    expect(buildPtyPresets(ctx, { claude: false, codexResume: true }).find((p) => p.id === 'codex')?.resumeArgs).toBeTypeOf('function');
  });
});
