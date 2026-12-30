import type { Platform } from '@jarbas/platform';
import type { SessionInfo } from '@jarbas/protocol';

export interface PresetContext {
  info: SessionInfo;
  platform: Platform;
  /** Already filtered: minimal allowlist + the preset's `envAllow`, without any JARBAS_* variable. */
  baseEnv: NodeJS.ProcessEnv;
  /**
   * Item 0: a request handed over when the session is RESUMED by the brain (`claude --resume <id> -- "<request>"`).
   * One-shot and explicit: `info.initialPrompt` is never replayed on a resume (a daemon restart must not repeat it).
   */
  resumePrompt?: string;
}

export interface PtyPreset {
  /** Matches `SessionSpec.preset`. */
  id: string;
  /** Executable name or absolute path. Empty string = the platform's default shell. */
  command: string;
  args(ctx: PresetContext): string[];
  /** Extra environment variable names passed through on top of the minimal base allowlist. */
  envAllow: readonly string[];
  extraEnv?(ctx: PresetContext): Record<string, string>;
  /**
   * Pause between writing the text and the separate Enter in `send()`. TUIs that read a single burst
   * of text + CR as a paste would otherwise insert a newline instead of submitting. Default 30 ms.
   */
  submitDelayMs?: number;
  /**
   * The preset's `args()` already passes `SessionInfo.initialPrompt` to the program (e.g. as its positional
   * prompt argument), so it is never typed into the terminal. Default false: the manager types it.
   */
  initialPromptAsArg?: boolean;
  /** When present the session is resumable; receives the opaque state from `resumeState()`. */
  resumeArgs?(ctx: PresetContext, state: string): string[];
}

export const shellPreset: PtyPreset = {
  id: 'shell',
  command: '', // resolved from platform.defaultShell()
  args: (ctx) => ctx.platform.defaultShell().args,
  envAllow: [],
};

/**
 * Codex and Hermes run in their interactive mode with their own approval prompts. Never add
 * `--yolo` / `--dangerously-bypass-approvals-and-sandbox`; Jarbas never answers their prompts.
 */
export const codexPreset: PtyPreset = {
  id: 'codex',
  command: 'codex',
  args: () => ['--ask-for-approval', 'on-request', '--sandbox', 'workspace-write'],
  envAllow: ['OPENAI_API_KEY', 'CODEX_HOME'],
  // Codex reads an Enter that follows the text within a few ms as part of a paste (a new line), and nothing is submitted
  submitDelayMs: 300,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Codex with native continuation (Plan 3S-2): `codex <same options> resume <session id>`. Offered by jarbasd only when
 * the boot probe found the executable and `codex --help` names the `resume` subcommand. The state is a UUID (anything
 * else could be read as a flag or a path). Codex has no hook: its own approval prompts stay, as in codexPreset.
 */
export const codexResumablePreset: PtyPreset = {
  ...codexPreset,
  resumeArgs(ctx, state) {
    if (!UUID.test(state)) throw new Error(`estado de retomada inválido: ${JSON.stringify(state)}`);
    return [...codexPreset.args(ctx), 'resume', state];
  },
};

export const hermesPreset: PtyPreset = { id: 'hermes', command: 'hermes', args: () => [], envAllow: ['HERMES_HOME'] };

/**
 * Gemini CLI (`gemini --help`, 0.68): interactive by default; `--approval-mode default` states "prompt for approval" (never
 * `--yolo` / `yolo` / `auto_edit`: Jarbas never answers its prompts). Installed as an npm `.cmd` shim on Windows, whose
 * command line cmd.exe would reinterpret, so the initial prompt is typed (the help offers `-i/--prompt-interactive`, but
 * not a way that survives cmd quoting for any text). Login (OAuth) lives in the user's home; the key variables are the
 * ones the CLI documents.
 */
export const geminiPreset: PtyPreset = {
  id: 'gemini',
  command: 'gemini',
  args: () => ['--approval-mode', 'default'],
  envAllow: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_GENAI_USE_VERTEXAI'],
};

/** Below cmd.exe's 8191-character limit (the same bound as the claude preset). */
const AGY_MAX_PROMPT = 8000;

/**
 * Antigravity CLI (`agy --help`, 1.5.20, a native `agy.exe`): interactive by default, asks for permissions unless
 * `--dangerously-skip-permissions` (never passed). The initial prompt goes in the one documented way,
 * `--prompt-interactive` ("Run an initial prompt interactively and continue the session"), in the `=` form so that no
 * text can be read as another option; it is never typed.
 */
export const antigravityPreset: PtyPreset = {
  id: 'antigravity',
  command: 'agy',
  args: ({ info }) => {
    const prompt = info.initialPrompt;
    if (prompt === undefined) return [];
    if (prompt.length === 0 || prompt.length > AGY_MAX_PROMPT || prompt.includes('\0')) {
      throw new Error(`prompt inicial inválido para o Antigravity (vazio, com mais de ${AGY_MAX_PROMPT} caracteres ou com NUL)`);
    }
    return [`--prompt-interactive=${prompt}`];
  },
  envAllow: [],
  initialPromptAsArg: true,
};

export const isAgyConversationId = (id: string): boolean => UUID.test(id);

/**
 * Antigravity with native continuation: `agy --conversation=<id>`, the id its hook reported. Offered by jarbasd only when
 * `agy --help` lists the flag. A UUID only (anything else could be read as a flag or a path).
 */
export const antigravityResumablePreset: PtyPreset = {
  ...antigravityPreset,
  resumeArgs(ctx, state) {
    if (!isAgyConversationId(state)) throw new Error(`estado de retomada inválido: ${JSON.stringify(state)}`);
    const request = ctx.resumePrompt === undefined ? [] : antigravityPreset.args({ ...ctx, info: { ...ctx.info, initialPrompt: ctx.resumePrompt } });
    return [`--conversation=${state}`, ...request];
  },
};
