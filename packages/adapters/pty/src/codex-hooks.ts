import type { SessionInfo } from '@jarbas/protocol';
import { HOOK_TIMEOUT_S } from './claude-preset';
import type { PtyPreset } from './presets';

export interface CodexHookDeps {
  hookScript: string;
  nodePath: string;
  issueHookToken(sessionId: string): string;
  hookUrl(): string;
  /** "Aprovação por missão" is on for this session's project. Read at every start and resume. */
  enabled(info: SessionInfo): boolean;
}

/** Characters that could end the quoting of the PowerShell command, of the TOML literal or of cmd.exe. */
const UNSAFE = /['"%!\r\n\0]/;

/**
 * `-c` overrides that make Codex run the Jarbas hook when it is about to ask for approval, and when a turn ends; undefined when a
 * path cannot be quoted. Codex runs the command in PowerShell on Windows, hence `&`. The text never changes between sessions (which
 * session it is travels in the environment): Codex asks the user once whether to trust it, and remembers that by its hash. No
 * double quotes: a `codex.cmd` shim goes through cmd.exe, which refuses them.
 */
export function codexHookArgs(nodePath: string, hookScript: string, os: NodeJS.Platform = process.platform): string[] | undefined {
  const [node, script] = [nodePath, hookScript].map((p) => (os === 'win32' ? p.replaceAll('\\', '/') : p)) as [string, string];
  if (UNSAFE.test(node) || UNSAFE.test(script)) return undefined;
  const command = `${os === 'win32' ? '& ' : ''}'${node}' '${script}' `;
  const entry = (timeout: number, matcher = '') => `[{${matcher}hooks=[{type='command',command='''${command}''',timeout=${timeout}}]}]`;
  return ['-c', `hooks.PermissionRequest=${entry(HOOK_TIMEOUT_S, "matcher='*',")}`, '-c', `hooks.Stop=${entry(15)}`];
}

/**
 * A codex preset whose approval requests go to jarbasd while the project has the mission approval on. The approval policy and the
 * sandbox are the preset's own, and the user's trust screen is never bypassed: until the user trusts the hook, or if it fails, Codex
 * asks in its own prompt.
 */
export function withCodexHooks(preset: PtyPreset, deps: CodexHookDeps): PtyPreset {
  const extra = (info: SessionInfo): string[] => (deps.enabled(info) ? (codexHookArgs(deps.nodePath, deps.hookScript) ?? []) : []);
  const { resumeArgs } = preset;
  return {
    ...preset,
    args: (ctx) => [...extra(ctx.info), ...preset.args(ctx)],
    ...(resumeArgs ? { resumeArgs: (ctx, state) => [...extra(ctx.info), ...resumeArgs.call(preset, ctx, state)] } : {}),
    extraEnv: (ctx) => ({
      ...preset.extraEnv?.(ctx),
      ...(extra(ctx.info).length > 0
        ? { JARBAS_HOOK_URL: deps.hookUrl(), JARBAS_HOOK_TOKEN: deps.issueHookToken(ctx.info.id), JARBAS_SESSION_ID: ctx.info.id }
        : {}),
    }),
  };
}
