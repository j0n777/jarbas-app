import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { antigravityPreset, antigravityResumablePreset, withAgyHooks, codexPreset, codexResumablePreset, withCodexHooks, createClaudePreset, geminiPreset, opencodeNative, opencodePreset, type OpencodePreset, HOOK_SCRIPT_PATH, hermesPreset, type PtyPreset, shellPreset, toSpawnCommand } from '@jarbas/adapter-pty';
import { ClaudeBrainProvider, runCommitDraft, runGrounding, runHandoffSummary, runMissionReview, runReflection, runSessionOrganizer } from '@jarbas/brain';
import type { AdapterFactory, SessionAdapter } from '@jarbas/core';
import { minimalEnv, resolveExecutable } from '@jarbas/platform';
import type { SessionInfo } from '@jarbas/protocol';
import type { BrainSetup, FactoryContext } from './daemon';
import type { Logger } from './server';

const execFileAsync = promisify(execFile);

export type Version = readonly [number, number, number];

/**
 * Minimum Claude Code for the claude preset: `--setting-sources` and the hook events it relies on
 * (PostToolBatch / PostToolUseFailure) exist since 2.1.
 */
export const MIN_CLAUDE_PRESET_VERSION: Version = [2, 1, 0];
/** Minimum Claude Code for the brain: its confinement flags and the stream-json control handshake were verified on 2.1.287. */
export const MIN_BRAIN_VERSION: Version = [2, 1, 287];
/** Options the claude preset passes (`--settings`, `--setting-sources`, `--permission-mode`, `--resume`). */
export const PRESET_HELP_FLAGS = ['--settings', '--setting-sources', '--permission-mode', '--resume'] as const;
/**
 * The brain's confinement options. The control handshake cannot be probed without starting a session; it is implied
 * by the minimum version and verified fail-closed at runtime by the brain provider.
 */
export const BRAIN_HELP_FLAGS = [
  '--tools', '--strict-mcp-config', '--permission-prompts', '--restricted', '--mcp-config', '--allowedTools', '--disable-slash-commands',
] as const;
/**
 * Plan 3S-2: options the hand-off summary needs on top of the brain's. `--no-session-persistence` keeps each one-shot
 * `claude -p` from writing the (untrusted, third-party) excerpt and the summary as a session file under the user's
 * Claude home. Absent: the summarizer is withheld (handoff_summary answers summary_failed); the brain keeps working.
 */
export const HANDOFF_HELP_FLAGS = ['--no-session-persistence'] as const;
/**
 * Voice latency: the option that makes the CLI stream the text as it is written (`stream_event` deltas), so the first
 * sentence can be spoken before the message ends. Absent: the brain keeps working, only without streaming.
 */
export const STREAM_HELP_FLAGS = ['--include-partial-messages'] as const;
/**
 * Front 4: the option that loads a plugin (the Jarbas skill base) for one session only. Absent: sessions do not get the skills,
 * `rodar_skill` / `run_skill` answer "indisponível" and the interface says why (the base itself stays manageable).
 */
export const SKILLS_HELP_FLAGS = ['--plugin-dir'] as const;
/**
 * "Conexões" (user-registered MCP servers): the option that lets the host answer permission prompts with an MCP tool. Claude
 * Code 2.1.326 registers it hidden — no option line in `--help` — and names it only in the description of
 * `--permission-prompts` ("host (the SDK host or --permission-prompt-tool)"). Absent from both: external servers are not loaded
 * (the brain keeps working, confined to `jarbas`, and the UI says why).
 */
export const PROMPT_TOOL_FLAG = '--permission-prompt-tool';
export function helpSupportsPromptTool(help: string): boolean {
  if (missingHelpFlags(help, [PROMPT_TOOL_FLAG]).length === 0) return true;
  const lines = help.split(/\r?\n/);
  const start = lines.findIndex((l) => /^ {2}--permission-prompts(?![\w-])/.test(l));
  if (start < 0) return false;
  const block = [lines[start]!];
  for (const l of lines.slice(start + 1)) {
    if (!/^ {10,}\S/.test(l)) break; // the next option (two spaces of indent) ends the description
    block.push(l);
  }
  return /--permission-prompt-tool(?![\w-])/.test(block.join('\n'));
}
const PROBE_TIMEOUT_MS = 10_000;
const DISABLED = 'cérebro e preset claude desativados';
const BRAIN_DISABLED = 'cérebro desativado (preset claude mantido)';
const atLeast = (v: Version) => `>=${v.join('.')}`;

/** `claude --version` prints e.g. `2.1.181 (Claude Code)`. */
export function parseClaudeVersion(output: string): [number, number, number] | undefined {
  const m = /^\s*(\d{1,6})\.(\d{1,6})\.(\d{1,9})(?:\s|$)/.exec(output);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

export function isVersionAtLeast(v: Version, min: Version): boolean {
  for (let i = 0; i < 3; i++) {
    if (v[i]! !== min[i]!) return v[i]! > min[i]!;
  }
  return true;
}

/**
 * The options of `flags` absent from `claude --help`. Only option lines count — exactly two spaces of indent, then
 * `--flag` or `-x, --flag` — as whole options (`--toolsets` is not `--tools`); a flag merely mentioned in a
 * description (continuation lines are indented much deeper) or in prose does not.
 */
export function missingHelpFlags(help: string, flags: readonly string[]): string[] {
  return flags.filter((flag) => !new RegExp(`^ {2}(?:-[A-Za-z0-9], )?${flag}(?![\\w-])`, 'm').test(help));
}

export interface ProbeDeps {
  resolve(name: string): Promise<string | undefined>;
  /** Runs an absolute executable and returns its stdout (with a timeout). */
  run(file: string, args: string[]): Promise<string>;
  log: Logger;
}

/**
 * Outcome of the single claude probe. `ok: false` disables both the claude preset and the brain; `ok: true` offers
 * the preset, and `brain` says separately whether the brain may run on this claude.
 */
export type ClaudeProbe =
  | {
      ok: true;
      path: string;
      version: string;
      /** Front 4: SKILLS_HELP_FLAGS are listed (`--plugin-dir`); false: sessions get no skills and running one is unavailable. */
      skills?: boolean;
      /** `handoff` (3S-2): the hand-off summary's extra options are listed (HANDOFF_HELP_FLAGS); absent/false withholds it. */
      brain:
        | {
            ok: true;
            handoff?: boolean;
            /** STREAM_HELP_FLAGS are listed: the brain may stream its text; absent/false: no streaming. */
            partial?: boolean;
            /** helpSupportsPromptTool: registered MCP servers may be loaded (their calls go to the card tool); absent/false: they are not. */
            promptTool?: boolean;
          }
        | { ok: false; reason: string };
    }
  | { ok: false; reason: string };

/** Runs `<absolute claude> <args>` with a timeout, a minimal environment and no shell (cmd shims go through cmd.exe, fail closed). */
export async function runProbe(file: string, args: string[], opts2: { stderr?: boolean } = {}): Promise<string> {
  const cmd = toSpawnCommand(file, args);
  const opts = {
    env: minimalEnv(process.env, ['CLAUDE_CONFIG_DIR']),
    cwd: path.dirname(file),
    timeout: PROBE_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  };
  const { stdout, stderr } =
    typeof cmd.args === 'string'
      ? await execFileAsync(cmd.file, [cmd.args], { ...opts, windowsVerbatimArguments: true })
      : await execFileAsync(cmd.file, cmd.args, opts);
  return opts2.stderr ? `${stdout}\n${stderr}` : stdout;
}

/**
 * Whether the claude preset (>= 2.1.0 and its options) and, separately, the brain (>= 2.1.287 and its confinement
 * options) may be offered on the `claude` found on PATH.
 */
export async function probeClaude(deps: ProbeDeps): Promise<ClaudeProbe> {
  const fail = (reason: string, logMsg: string, extra: Record<string, unknown>): ClaudeProbe => {
    deps.log(`${logMsg}; ${DISABLED}`, extra);
    return { ok: false, reason };
  };
  const file = await deps.resolve('claude');
  if (!file) return fail('claude não encontrado', 'claude não encontrado', {});
  const required = atLeast(MIN_CLAUDE_PRESET_VERSION);
  try {
    const output = await deps.run(file, ['--version']);
    const version = parseClaudeVersion(output);
    if (!version) {
      return fail('versão do claude ilegível', 'versão do claude ilegível', { path: file, required, output: output.slice(0, 200) });
    }
    const text = version.join('.');
    if (!isVersionAtLeast(version, MIN_CLAUDE_PRESET_VERSION)) {
      return fail(`versão do claude ${text} antiga demais (mínimo ${MIN_CLAUDE_PRESET_VERSION.join('.')})`, 'versão do claude antiga demais', {
        path: file,
        required,
        version: text,
      });
    }
    const help = await deps.run(file, ['--help']);
    const missing = missingHelpFlags(help, PRESET_HELP_FLAGS);
    if (missing.length > 0) {
      return fail(`claude sem suporte a ${missing.join(', ')}`, 'claude sem as opções exigidas', { path: file, version: text, missing });
    }
    deps.log('claude detectado', { path: file, version: text });
    const skills = missingHelpFlags(help, SKILLS_HELP_FLAGS).length === 0;
    if (!skills) deps.log('claude sem --plugin-dir; skills do Jarbas não chegam às sessões (preset mantido)', { path: file, version: text });
    return { ok: true, path: file, version: text, skills, brain: brainGate(deps, file, version, help) };
  } catch (err) {
    return fail('falha ao executar o claude', 'falha ao executar o claude', {
      path: file,
      required,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function brainGate(deps: ProbeDeps, file: string, version: Version, help: string): { ok: true; handoff: boolean; partial: boolean; promptTool: boolean } | { ok: false; reason: string } {
  const text = version.join('.');
  if (!isVersionAtLeast(version, MIN_BRAIN_VERSION)) {
    deps.log(`versão do claude antiga demais para o cérebro; ${BRAIN_DISABLED}`, { path: file, required: atLeast(MIN_BRAIN_VERSION), version: text });
    return { ok: false, reason: `versão do claude ${text} antiga demais para o cérebro (mínimo ${MIN_BRAIN_VERSION.join('.')})` };
  }
  const missing = missingHelpFlags(help, BRAIN_HELP_FLAGS);
  if (missing.length > 0) {
    deps.log(`claude sem as opções de confinamento do cérebro; ${BRAIN_DISABLED}`, { path: file, version: text, missing });
    return { ok: false, reason: `claude sem suporte a ${missing.join(', ')}` };
  }
  const handoffMissing = missingHelpFlags(help, HANDOFF_HELP_FLAGS);
  if (handoffMissing.length > 0) {
    deps.log('claude sem as opções do resumo de transferência; resumo desativado (cérebro mantido)', { path: file, version: text, missing: handoffMissing });
  }
  const streamMissing = missingHelpFlags(help, STREAM_HELP_FLAGS);
  if (streamMissing.length > 0) {
    deps.log('claude sem a opção de texto parcial; voz sem fala em fluxo (cérebro mantido)', { path: file, version: text, missing: streamMissing });
  }
  const promptTool = helpSupportsPromptTool(help);
  if (!promptTool) deps.log('claude sem --permission-prompt-tool; conexões MCP do usuário desativadas (cérebro mantido)', { path: file, version: text });
  return { ok: true, handoff: handoffMissing.length === 0, partial: streamMissing.length === 0, promptTool };
}

export type CodexProbe = { ok: true; path: string } | { ok: false; reason: string };

/**
 * Whether a clap-style help lists the `resume` subcommand: only inside the `Commands:` section (up to the next
 * unindented line), on the command column — exactly two spaces, `resume`, then whitespace or the end of the line. A
 * wrapped description line (indented deeper), `resume-foo`, or "resume" in prose or under `Options:` does not count.
 */
export function helpListsResume(help: string): boolean {
  const lines = help.split(/\r?\n/);
  const start = lines.findIndex((l) => /^Commands:\s*$/.test(l));
  if (start < 0) return false;
  for (const l of lines.slice(start + 1)) {
    if (/^\S/.test(l)) break; // the next section
    if (/^ {2}resume(?:\s|$)/.test(l)) return true;
  }
  return false;
}

/**
 * Plan 3S-2: Codex sessions are continued natively (`codex resume <id>`) only when the `codex` executable resolves AND
 * `codex --help` lists the `resume` subcommand (a word in prose does not count). Otherwise they are hand-off only.
 */
export async function probeCodex(deps: ProbeDeps): Promise<CodexProbe> {
  const file = await deps.resolve('codex');
  if (!file) return { ok: false, reason: 'codex não encontrado' };
  try {
    const help = await deps.run(file, ['--help']);
    if (!helpListsResume(help)) {
      deps.log('codex sem o subcomando resume; sessões do Codex só por transferência', { path: file });
      return { ok: false, reason: 'codex sem o subcomando resume' };
    }
    deps.log('codex detectado com resume', { path: file });
    return { ok: true, path: file };
  } catch (err) {
    deps.log('falha ao executar o codex; sessões do Codex só por transferência', { path: file, error: err instanceof Error ? err.message : String(err) });
    return { ok: false, reason: 'falha ao executar o codex' };
  }
}

export type AgyProbe = { ok: true; path: string } | { ok: false; reason: string };

/**
 * agy sessions are continued natively (`agy --conversation=<id>`) only when the `agy` executable resolves AND `agy --help`
 * (printed on stderr) lists the flag.
 */
export async function probeAgy(deps: ProbeDeps): Promise<AgyProbe> {
  const file = await deps.resolve('agy');
  if (!file) return { ok: false, reason: 'agy não encontrado' };
  try {
    if (!/^\s*--conversation(?:\s|$)/m.test(await deps.run(file, ['--help']))) return { ok: false, reason: 'agy sem a opção --conversation' };
    return { ok: true, path: file };
  } catch (err) {
    deps.log('falha ao executar o agy; sessões do agy sem retomada', { path: file, error: err instanceof Error ? err.message : String(err) });
    return { ok: false, reason: 'falha ao executar o agy' };
  }
}

export type OpencodeProbe = { ok: true; version: string } | { ok: false; reason: string; unsupported?: true };

/** Only OpenCode 2 (2.7 or later) is supported: version 1 has another command line and another permission model. */
export async function probeOpencode(deps: ProbeDeps): Promise<OpencodeProbe> {
  const file = await deps.resolve('opencode');
  if (!file) return { ok: false, reason: 'opencode não encontrado' };
  try {
    const found = /(?<![\d.])(\d+)\.(\d+)\.\d+/.exec(await deps.run(opencodeNative(file), ['--version']));
    if (found && Number(found[1]) === 2 && Number(found[2]) >= 7) return { ok: true, version: found[0] };
    const reason = `o OpenCode instalado (${found?.[0] ?? 'versão ilegível'}) não é compatível: o Jarbas exige o OpenCode 2.7 ou mais novo da linha 2 (npm install -g @opencode/cli)`;
    deps.log('opencode incompatível', { path: file, version: found?.[0] });
    return { ok: false, unsupported: true, reason };
  } catch (err) {
    deps.log('falha ao executar o opencode', { path: file, error: err instanceof Error ? err.message : String(err) });
    return { ok: false, unsupported: true, reason: 'falha ao executar o opencode' };
  }
}

/**
 * The brain setup for jarbasd: unavailable with the probe's reason, or when the probe found only a batch shim
 * (the provider never runs a shell); otherwise ClaudeBrainProviders on the probed native executable.
 */
export function brainSetupFromProbe(probe: ClaudeProbe, log: Logger): BrainSetup {
  if (!probe.ok) return { unavailable: probe.reason };
  if (!probe.brain.ok) return { unavailable: probe.brain.reason };
  if (/\.(cmd|bat)$/i.test(probe.path)) {
    return { unavailable: `o cérebro exige o executável nativo do claude (encontrado ${path.basename(probe.path)})` };
  }
  const claudePath = probe.path;
  // only when the probe saw the option: fail-closed, like the hand-off summary below
  const partialMessages = probe.brain.partial === true;
  return {
    // the registered MCP servers load only when the probe saw the card option (fail-closed: otherwise the host never passes them)
    promptTool: probe.brain.promptTool === true,
    createProvider: ({ workDir, mcpConfigPath, systemPrompt, model, external }) =>
      new ClaudeBrainProvider({
        claudePath,
        workDir,
        mcpConfigPath,
        systemPrompt,
        log,
        webSearch: true,
        ...(model !== undefined ? { model } : {}),
        ...(partialMessages ? { partialMessages: true } : {}),
        ...(external ? { external } : {}),
      }),
    // Plan 3S-2: the same native claude, one separate `-p` per summary, no tools, no MCP, no session file
    // (runHandoffSummary) — only when the probe saw HANDOFF_HELP_FLAGS (fail-closed: otherwise summary_failed)
    ...(probe.brain.handoff === true
      ? {
          summarize: (excerpt: string, { workDir }: { workDir: string }) => runHandoffSummary(excerpt, { claudePath, workDir, log }),
          // Front 3: the reflection is the same confined call with its own prompt (and a cheap model alias when the settings name one)
          reflect: (excerpt: string, { workDir, model, skills }: { workDir: string; model?: string; skills?: readonly { name: string; description: string }[] }) =>
            runReflection(excerpt, { claudePath, workDir, log, ...(model !== undefined ? { model } : {}), ...(skills !== undefined ? { skills } : {}) }),
          // the grounding check of the automatic memory: the same confined call, haiku
          ground: (excerpt: string, { workDir }: { workDir: string }) => runGrounding(excerpt, { claudePath, workDir, log }),
          // "Aprovação por missão": does a session's command serve what the user asked it (the same confined call, haiku)
          mission: (state: string, { workDir }: { workDir: string }) => runMissionReview(state, { claudePath, workDir, log }),
          // session board: groups and short names from titles and folder names (the same confined call, haiku)
          organize: (state: string, { workDir }: { workDir: string }) => runSessionOrganizer(state, { claudePath, workDir, log }),
          // Fase 4: the title and body of a commit / PR from the diff (the same confined call, haiku; the diff is untrusted)
          draft: (excerpt: string, { workDir }: { workDir: string }) => runCommitDraft(excerpt, { claudePath, workDir, log }),
        }
      : {}),
  };
}

export const defaultProbeDeps = (log: Logger): ProbeDeps => ({ resolve: (name) => resolveExecutable(name), run: (file, args) => runProbe(file, args), log });
/** agy writes its help to stderr. */
export const agyProbeDeps = (log: Logger): ProbeDeps => ({ ...defaultProbeDeps(log), run: (file, args) => runProbe(file, args, { stderr: true }) });

/** The claude preset for jarbasd: the Jarbas hook, settings under `<dataDir>/sessions`, the project's permission mode. */
export function claudePresetFor(ctx: FactoryContext, opts: { skills?: boolean } = {}): PtyPreset {
  return createClaudePreset({
    hookScript: HOOK_SCRIPT_PATH,
    nodePath: process.execPath,
    settingsDir: path.join(ctx.dataDir, 'sessions'),
    issueHookToken: (sessionId) => ctx.hooks.issue(sessionId),
    hookUrl: ctx.hookUrl,
    permissionMode: (info) => ctx.claudePermissionMode?.(info.projectRoot) ?? 'default',
    // Front 4: the skill base, only when the probe saw --plugin-dir; the daemon verifies it at every start
    ...(opts.skills === true && ctx.skillPluginDirs ? { pluginDirs: () => ctx.skillPluginDirs!(), ...(ctx.log ? { onPluginDirSkipped: (why: string) => ctx.log!('skills do Jarbas fora desta sessão', { why }) } : {}) } : {}),
  });
}

/** The PTY presets jarbasd offers. `codexResume` / `agyResume`: that preset with `resumeArgs` (its probe ok). */
export function buildPtyPresets(ctx: FactoryContext, opts: { claude: boolean; codexResume?: boolean; agyResume?: boolean; opencode?: OpencodeProbe; skills?: boolean }): PtyPreset[] {
  const codex = withCodexHooks(opts.codexResume === true ? codexResumablePreset : codexPreset, {
    hookScript: HOOK_SCRIPT_PATH,
    nodePath: process.execPath,
    issueHookToken: (sessionId) => ctx.hooks.issue(sessionId),
    hookUrl: ctx.hookUrl,
    enabled: (info) => ctx.missionApproval?.(info.projectRoot) === true,
  });
  const agy = withAgyHooks(opts.agyResume === true ? antigravityResumablePreset : antigravityPreset, {
    hookScript: HOOK_SCRIPT_PATH,
    nodePath: process.execPath,
    hookDir: path.join(ctx.dataDir, 'agy-hook'),
    issueHookToken: (sessionId) => ctx.hooks.issue(sessionId),
    hookUrl: ctx.hookUrl,
    enabled: (info) => ctx.missionApproval?.(info.projectRoot) === true,
    onSkipped: (why) => ctx.log?.('sessão do agy sem o hook do Jarbas', { why }),
  });
  const opencode: OpencodePreset = {
    ...opencodePreset,
    // not installed is reported by the factory's own preflight
    ...(opts.opencode?.ok === false && opts.opencode.unsupported ? { unavailable: opts.opencode.reason } : {}),
    opencode: {
      enabled: (info) => ctx.missionApproval?.(info.projectRoot) === true,
      host: () => ctx.sessionHooks?.(),
      onSkipped: (why) => ctx.log?.('sessão do OpenCode sem o Jarbas', { why }),
    },
  };
  const presets = [shellPreset, codex, hermesPreset, geminiPreset, agy, opencode];
  if (!opts.claude) return presets;
  return [...presets, claudePresetFor(ctx, { skills: opts.skills === true })];
}

export const CLAUDE_UNAVAILABLE = 'claude indisponível na inicialização';

class UnavailableError extends Error {
  readonly code = 'not_resumable';
}

/** Stands in for a preset that could not be offered at boot: never launches anything, never touches the stored resume state. */
class UnavailableAdapter implements SessionAdapter {
  constructor(private readonly why: string) {}
  async start(): Promise<void> {
    throw new UnavailableError(this.why);
  }
  async resume(_state: string): Promise<void> {
    throw new UnavailableError(this.why);
  }
  async send(): Promise<void> {
    throw new UnavailableError(this.why);
  }
  async respondPermission(): Promise<void> {
    throw new UnavailableError(this.why);
  }
  async stop(): Promise<void> {}
  onEvent(): () => void {
    return () => {};
  }
  resumeState(): string | undefined {
    return undefined; // the manager then keeps the persisted state as is
  }
}

/**
 * When the claude probe fails at boot, sessions of that preset (new or rehydrated) fail with a clear
 * `not_resumable` error instead of "unknown preset"; their resume state stays in the database so a
 * later boot with a working claude still has it.
 */
export function withUnavailablePreset(factory: AdapterFactory, presetId: string, why: string): AdapterFactory {
  return {
    create: (info: SessionInfo) => (info.preset === presetId ? new UnavailableAdapter(why) : factory.create(info)),
    ...(factory.preflight ? { preflight: (info) => (info.preset === presetId ? Promise.resolve(undefined) : factory.preflight!(info)) } : {}),
  };
}
