import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SessionInfo } from '@jarbas/protocol';
import { HOOK_TIMEOUT_S } from './claude-preset';
import type { PtyPreset } from './presets';

export interface AgyHookDeps {
  hookScript: string;
  nodePath: string;
  /** A folder of the Jarbas's own, inside the protected data dir; it holds only `.agents/hooks.json`. */
  hookDir: string;
  issueHookToken(sessionId: string): string;
  hookUrl(): string;
  /** "Aprovação por missão" is on for this session's project. Read at every start and resume. */
  enabled(info: SessionInfo): boolean;
  /** Told why a session opens without the hook (a log line). */
  onSkipped?(reason: string): void;
}

/** Inside double quotes cmd.exe still expands `%` and `!`; a quote or a line break would end the argument. */
const CMD_PATH_UNSAFE = /["%!\r\n\0]/;
const SH_PATH_UNSAFE = /['\r\n\0]/;

/**
 * The hook command line. agy runs it through cmd.exe on Windows and `sh` elsewhere. Undefined when a path cannot be quoted so
 * that the shell reads it as written.
 */
export function agyHookCommand(nodePath: string, hookScript: string, os: NodeJS.Platform = process.platform): string | undefined {
  const win = os === 'win32';
  const paths = [nodePath, hookScript].map((p) => (win ? p.replaceAll('\\', '/') : p));
  if (paths.some((p) => (win ? CMD_PATH_UNSAFE : SH_PATH_UNSAFE).test(p))) return undefined;
  const q = win ? '"' : "'";
  return `${paths.map((p) => `${q}${p}${q}`).join(' ')} --agy`;
}

const AGY_ROOTS = ['.agents', '.agent', '_agents', '_agent'];

/**
 * Whether agy would load hooks of the project's own in `folder` or above it. Such a hook runs beside Jarbas's: a `deny` of ours
 * still blocks, but one answering `auto_approve` runs what we hand back to agy's prompt (checked with agy 1.6.6), so the
 * session opens without mission approval. Existence only; the files are never read. jarbas-hook.mjs makes the same check.
 */
export function hasAgyProjectHooks(folder: string): boolean {
  for (let dir = path.resolve(folder); ; dir = path.dirname(dir)) {
    for (const root of AGY_ROOTS) {
      const base = path.join(dir, root);
      if (fs.existsSync(path.join(base, 'hooks.json'))) return true;
      try {
        if (fs.readdirSync(path.join(base, 'plugins')).some((p) => fs.existsSync(path.join(base, 'plugins', p, 'hooks.json')))) return true;
      } catch {
        // no plugins folder
      }
    }
    if (path.dirname(dir) === dir) return false;
  }
}

/** A real directory at exactly this path (created when missing): a link or a junction could point anywhere. */
function ownDirectory(dir: string): void {
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  const real = path.join(fs.realpathSync(path.dirname(dir)), path.basename(dir));
  if (!fs.lstatSync(dir).isDirectory() || path.relative(fs.realpathSync(dir), real) !== '') throw new Error('a pasta do hook é um link');
}

/** Anything else in the folder agy is given (rules, skills, other hooks) is removed; a link is removed, never followed. */
function keepOnly(dir: string, name: string): void {
  for (const entry of fs.readdirSync(dir)) {
    if (entry !== name) fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
  }
}

/** `<hookDir>/.agents/hooks.json` with exactly `content`, written atomically and read back. */
function writeHookDir(hookDir: string, content: string): void {
  const agents = path.join(hookDir, '.agents');
  const file = path.join(agents, 'hooks.json');
  ownDirectory(hookDir);
  keepOnly(hookDir, '.agents');
  ownDirectory(agents);
  keepOnly(agents, 'hooks.json');
  const good = () => {
    try {
      return fs.lstatSync(file).isFile() && fs.readFileSync(file, 'utf8') === content;
    } catch {
      return false;
    }
  };
  if (good()) return;
  const tmp = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  if (!good()) throw new Error('hooks.json não confere depois de escrito');
}

/**
 * An agy preset whose tool calls go to jarbasd while the project has the mission approval on. agy loads the hooks of a folder
 * given with `--add-dir`, so nothing is written in the user's project or in agy's own configuration. agy's permission mode is
 * its own and is never widened: if the hook is missing or fails, agy asks as it usually does.
 */
export function withAgyHooks(preset: PtyPreset, deps: AgyHookDeps): PtyPreset {
  const hookDir = path.resolve(deps.hookDir);
  // unguessable: a project's hooks file with the same name would replace or switch off ours
  const name = `jarbas-${randomBytes(8).toString('hex')}`;
  /** Read at every start and resume: false means this session opens without the hook. */
  const prepare = (info: SessionInfo): boolean => {
    if (!deps.enabled(info)) return false;
    if (hasAgyProjectHooks(info.worktree?.path ?? info.projectRoot)) {
      deps.onSkipped?.('o projeto tem hooks próprios do agy');
      return false;
    }
    const command = agyHookCommand(deps.nodePath, deps.hookScript);
    if (command === undefined) {
      deps.onSkipped?.('caminho com caracteres que o shell interpretaria');
      return false;
    }
    const hook = { type: 'command', command, timeout: HOOK_TIMEOUT_S };
    const toolEntry = [{ matcher: '*', hooks: [hook] }];
    try {
      writeHookDir(hookDir, JSON.stringify({ [name]: { PreToolUse: toolEntry, PostToolUse: toolEntry, Stop: [{ ...hook, timeout: 15 }] } }, null, 2));
      return true;
    } catch (err) {
      deps.onSkipped?.(err instanceof Error ? err.message : String(err));
      return false;
    }
  };
  const extra = (info: SessionInfo): string[] => (prepare(info) ? [`--add-dir=${hookDir}`] : []);
  const { resumeArgs } = preset;
  return {
    ...preset,
    args: (ctx) => [...extra(ctx.info), ...preset.args(ctx)],
    ...(resumeArgs ? { resumeArgs: (ctx, state) => [...extra(ctx.info), ...resumeArgs.call(preset, ctx, state)] } : {}),
    extraEnv: (ctx) => ({
      ...preset.extraEnv?.(ctx),
      ...(prepare(ctx.info)
        ? { JARBAS_HOOK_URL: deps.hookUrl(), JARBAS_HOOK_TOKEN: deps.issueHookToken(ctx.info.id), JARBAS_SESSION_ID: ctx.info.id }
        : {}),
    }),
  };
}
