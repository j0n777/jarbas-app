import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SessionInfo } from '@jarbas/protocol';
import { CMD_UNSAFE, PtyAdapter, type PtyAdapterDeps } from './pty-adapter';
import type { PresetContext, PtyPreset } from './presets';

/** Absolute path of the dependency-free hook script Claude Code runs on PreToolUse/PostToolUse. */
export const HOOK_SCRIPT_PATH = fileURLToPath(new URL('../hook/jarbas-hook.mjs', import.meta.url));

export interface ClaudePresetDeps {
  /** Path of `jarbas-hook.mjs`. */
  hookScript: string;
  /** Node executable that runs the hook script. */
  nodePath: string;
  /** Per-session settings live in `<settingsDir>/<sessionId>/`; must be inside the protected data dir. */
  settingsDir: string;
  /** Issues (or replaces) the hook credential of that session. */
  issueHookToken(sessionId: string): string;
  /** Base URL of jarbasd's hook routes (known only after the server listens). */
  hookUrl(): string;
  /**
   * Claude Code's permission mode for this session (spec 3M §5.1): 'plan' when its project is in "Planejar", else
   * 'default'. Read at every start and resume. Absent: 'default'. Anything else throws (never bypassPermissions).
   */
  permissionMode?(info: SessionInfo): 'default' | 'plan';
  /**
   * Front 4: plugin roots loaded for this session only (`--plugin-dir <dir>`, never installed): the Jarbas skill base. Read at
   * every start and resume. The caller verifies the base first and returns [] when it has a problem; a path that is not absolute,
   * does not exist or carries a character a shell could read is left out (the session opens without skills, never fails because of them).
   */
  pluginDirs?(): readonly string[];
  /** Told why a plugin directory was left out (a log line; never fails the session). */
  onPluginDirSkipped?(reason: string): void;
}

/** A decision may wait for the mission review (up to 60 s) and a permission card (90 s, PERMISSION_CARD_TTL_MS in jarbasd); the hook process (165 s) must outlive both. */
export const HOOK_TIMEOUT_S = 180;
/** Below cmd.exe's 8191-character command-line limit, with room for the other arguments. */
const MAX_PROMPT_ARG = 8000;
/** Characters that bash (`$`, backtick, `\`) or cmd (`%`, `!`, `^`, `&`, `|`, `<`, `>`) could interpret inside double quotes. */
const SHELL_UNSAFE = /["$`%!^&|<>\r\n\0]/;
/** Session ids become a directory name. */
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;
/** Claude session ids are UUIDs; anything starting with `-` would be parsed as a flag. */
const SAFE_EXTERNAL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

export const isSafeClaudeSessionId = (id: string): boolean => SAFE_EXTERNAL_ID.test(id);

/**
 * The initial prompt becomes Claude's positional prompt argument (never typed: typed text plus Enter
 * could answer a permission prompt). It must survive cmd.exe quoting for `.cmd` shims, so the same
 * CMD_UNSAFE characters are refused (fail closed: the spawn fails with this error), as is anything a CLI
 * parser could read as a flag.
 */
function promptArg(prompt: string): string {
  const why =
    prompt.length === 0
      ? 'vazio'
      : prompt.length > MAX_PROMPT_ARG
        ? `mais de ${MAX_PROMPT_ARG} caracteres`
        : CMD_UNSAFE.test(prompt)
          ? 'contém aspas, %, !, quebra de linha ou NUL'
          : prompt.startsWith('-')
            ? 'começa com "-"'
            : undefined;
  if (why) throw new Error(`prompt inicial recusado para a linha de comando do claude (${why}); inicie sem prompt e use say/attach`);
  return prompt;
}

const toSlashes = (p: string) => p.replace(/\\/g, '/');

function quotedForShell(p: string, what: string): string {
  const slashed = toSlashes(p);
  if (slashed.length === 0 || SHELL_UNSAFE.test(slashed)) throw new Error(`caminho inseguro para o hook (${what}): ${JSON.stringify(p)}`);
  return `"${slashed}"`;
}

/**
 * The official Claude Code CLI in a pty. Tool permissions go through jarbasd: a PreToolUse hook asks
 * the daemon's PermissionGate (allow / ask / deny); PostToolUse, PostToolUseFailure, PostToolBatch and Stop report what
 * happened so terminal asks can be closed; UserPromptSubmit marks the session busy (a turn starts).
 * Never add `--dangerously-skip-permissions` or `bypassPermissions`.
 *
 * Fail-safe limits: when the hook script runs but cannot reach jarbasd it answers "ask". When the hook
 * itself cannot run (node missing, script moved, timeout), Claude Code ignores the failed hook and falls
 * back to its own default permission prompting (`--permission-mode default`), not to a Jarbas "ask":
 * nothing is auto-approved, but the decision is no longer recorded by Jarbas.
 */
export function createClaudePreset(deps: ClaudePresetDeps): PtyPreset {
  // Paths use `/` so the same command works when Claude Code runs it via bash (Git Bash) or cmd.
  const command = `${quotedForShell(deps.nodePath, 'node')} ${quotedForShell(deps.hookScript, 'script')}`;
  const hook = { type: 'command', command, timeout: HOOK_TIMEOUT_S };
  const toolEntry = [{ matcher: '*', hooks: [hook] }];
  // disableSkillShellExecution (Front 4, honored from --settings on claude 2.1.327): a skill's !`command` never runs a shell in a Jarbas
  // session, a second barrier beside the refusal at install time.
  // disableAllHooks is pinned explicitly: --settings outranks user settings, so a user/project
  // `disableAllHooks: true` cannot silently turn the Jarbas gate off.
  const settings = JSON.stringify(
    { disableAllHooks: false, disableSkillShellExecution: true, hooks: { PreToolUse: toolEntry, PostToolUse: toolEntry, PostToolUseFailure: toolEntry, PostToolBatch: [{ hooks: [hook] }], Stop: [{ hooks: [hook] }], UserPromptSubmit: [{ hooks: [hook] }] } },
    null,
    2,
  );

  const writeSettings = (info: SessionInfo): string => {
    if (!SAFE_SEGMENT.test(info.id)) throw new Error(`id de sessão inválido: ${JSON.stringify(info.id)}`);
    const dir = path.join(path.resolve(deps.settingsDir), info.id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, 'claude-settings.json');
    fs.writeFileSync(file, settings, { mode: 0o600 });
    return toSlashes(file);
  };
  // `--setting-sources user` (Claude Code >= 2.1, checked with `claude --help` on 2.1.287): project
  // (.claude/settings.json) and local (.claude/settings.local.json) settings of the repository are NOT
  // loaded, so a cloned repo cannot add allow rules, hooks or env to bypass the gate. Trade-off: legit
  // project-level Claude settings (shared hooks, permissions, env, MCP entries) are ignored in Jarbas
  // sessions; user settings, managed (enterprise) settings and our --settings still apply. Residual: the
  // user's own ~/.claude settings (e.g. allow rules) still load; the PreToolUse hook still runs first.
  const permissionMode = (info: SessionInfo): 'default' | 'plan' => {
    const mode: string = deps.permissionMode?.(info) ?? 'default';
    if (mode !== 'default' && mode !== 'plan') throw new Error(`modo de permissão inválido: ${JSON.stringify(mode)}`);
    return mode;
  };
  const baseArgs = (ctx: PresetContext) => {
    // the mode first: an invalid one throws before any settings file is written
    const mode = permissionMode(ctx.info);
    return ['--settings', writeSettings(ctx.info), '--setting-sources', 'user', '--permission-mode', mode, ...pluginDirArgs()];
  };
  /** `--plugin-dir <dir>` per usable directory (Front 4); [] when there is none, so the argv is exactly the former one. */
  const pluginDirArgs = (): string[] => {
    const out: string[] = [];
    let dirs: readonly string[] = [];
    try {
      dirs = deps.pluginDirs?.() ?? [];
    } catch {
      deps.onPluginDirSkipped?.('falha ao preparar a base de skills');
      return [];
    }
    for (const dir of dirs) {
      const why = !path.isAbsolute(dir)
        ? 'caminho não absoluto'
        : SHELL_UNSAFE.test(toSlashes(dir))
          ? 'caminho com aspas, %, !, $ ou outro caractere de shell'
          : !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()
            ? 'pasta inexistente'
            : undefined;
      if (why) deps.onPluginDirSkipped?.(why);
      else out.push('--plugin-dir', toSlashes(dir));
    }
    return out;
  };

  return {
    id: 'claude',
    command: 'claude',
    args: (ctx) => {
      const args = baseArgs(ctx);
      const prompt = ctx.info.initialPrompt;
      return prompt === undefined ? args : [...args, '--', promptArg(prompt)];
    },
    initialPromptAsArg: true,
    // Claude Code's prompt treats text + CR arriving together as a paste (the CR is not a submit).
    submitDelayMs: 150,
    resumeArgs(ctx, state) {
      if (!isSafeClaudeSessionId(state)) throw new Error(`estado de retomada inválido: ${JSON.stringify(state)}`);
      const base = [...baseArgs(ctx), '--resume', state];
      // only an explicit one-shot request (the brain resuming by name); info.initialPrompt is never replayed
      return ctx.resumePrompt === undefined ? base : [...base, '--', promptArg(ctx.resumePrompt)];
    },
    // Git Bash location (Windows), corporate proxies and CA bundles; never JARBAS_* (filtered by the adapter).
    envAllow: ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_GIT_BASH_PATH', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS'],
    extraEnv: (ctx) => ({
      JARBAS_HOOK_URL: deps.hookUrl(),
      JARBAS_HOOK_TOKEN: deps.issueHookToken(ctx.info.id),
      JARBAS_SESSION_ID: ctx.info.id,
    }),
  };
}

/** Claude (and agy) sessions resume through the agent's own session id, learned from the hook payloads. */
export class ClaudePtyAdapter extends PtyAdapter {
  private externalSessionId: string | undefined;

  constructor(info: SessionInfo, preset: PtyPreset, deps: PtyAdapterDeps = {}, private readonly validId = isSafeClaudeSessionId) {
    super(info, preset, deps);
    const resume = this.resume;
    if (resume) {
      this.resume = async (state, o) => {
        this.noteExternalSessionId(state); // keep the state while no hook has reported the id yet
        await resume(state, o);
      };
    }
  }

  noteExternalSessionId(id: string): void {
    if (this.validId(id)) this.externalSessionId = id;
  }

  override resumeState(): string | undefined {
    return this.externalSessionId;
  }
}
