import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getPlatform } from '@jarbas/platform';
import type { SessionInfo } from '@jarbas/protocol';
import { afterAll, describe, expect, it } from 'vitest';
import { ClaudePtyAdapter, createClaudePreset, createPtyFactory, HOOK_SCRIPT_PATH } from '../src/index';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-claude-preset-'));
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

const info = (id = 'sess-1', initialPrompt?: string): SessionInfo => ({
  ...(initialPrompt !== undefined ? { initialPrompt } : {}),
  id, nodeId: 'local', kind: 'pty', preset: 'claude', projectRoot: base, title: 't', role: 'worker', status: 'starting', createdAt: 1, updatedAt: 1,
});

function make(permissionMode?: (info: SessionInfo) => 'default' | 'plan') {
  const issued: Array<{ sessionId: string; token: string }> = [];
  const settingsDir = path.join(base, 'settings');
  const preset = createClaudePreset({
    hookScript: 'C:\\jarbas\\hook\\jarbas-hook.mjs',
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    settingsDir,
    issueHookToken: (sessionId) => {
      const token = `tok-${sessionId}-${issued.length}`;
      issued.push({ sessionId, token });
      return token;
    },
    hookUrl: () => 'http://127.0.0.1:4567',
    ...(permissionMode ? { permissionMode } : {}),
  });
  const ctx = (id?: string, initialPrompt?: string) => ({ info: info(id, initialPrompt), platform: getPlatform(), baseEnv: {} });
  return { preset, issued, settingsDir, ctx };
}

describe('claude preset', () => {
  it('runs claude with a generated settings file in default permission mode', () => {
    const { preset, ctx } = make();
    expect(preset.id).toBe('claude');
    expect(preset.command).toBe('claude');
    // Claude Code treats text+CR arriving together as a paste; Enter must come later on its own.
    expect(preset.submitDelayMs).toBe(150);
    const args = preset.args(ctx());
    const i = args.indexOf('--settings');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args[i + 1]).toMatch(/claude-settings\.json$/);
    expect(args.join(' ')).toContain('--permission-mode default');
    expect(args.join(' ')).not.toMatch(/bypass|dangerously|yolo/i);
  });

  it('writes valid settings with PreToolUse and PostToolUse hooks pointing at the script', () => {
    const { preset, ctx, settingsDir } = make();
    const args = preset.args(ctx('sess-2'));
    const file = args[args.indexOf('--settings') + 1]!;
    expect(path.resolve(file)).toBe(path.resolve(settingsDir, 'sess-2', 'claude-settings.json'));
    expect(file).not.toContain('\\');
    const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(Object.keys(settings.hooks).sort()).toEqual(['PostToolBatch', 'PostToolUse', 'PostToolUseFailure', 'PreToolUse', 'Stop', 'UserPromptSubmit']);
    for (const event of ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PostToolBatch', 'Stop', 'UserPromptSubmit']) {
      const [entry] = settings.hooks[event];
      if (event === 'Stop' || event === 'PostToolBatch' || event === 'UserPromptSubmit') expect(entry.matcher).toBeUndefined();
      else expect(entry.matcher).toBe('*');
      expect(entry.hooks[0]).toEqual({
        type: 'command',
        command: '"C:/Program Files/nodejs/node.exe" "C:/jarbas/hook/jarbas-hook.mjs"',
        timeout: 180,
      });
    }
  });

  it('hands the session its own hook token, id and the daemon url', () => {
    const { preset, ctx, issued } = make();
    const env = preset.extraEnv!(ctx('sess-3'));
    expect(issued).toHaveLength(1);
    expect(issued[0]!.sessionId).toBe('sess-3');
    expect(env).toEqual({ JARBAS_HOOK_URL: 'http://127.0.0.1:4567', JARBAS_HOOK_TOKEN: issued[0]!.token, JARBAS_SESSION_ID: 'sess-3' });
    expect(preset.envAllow).toEqual(['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_GIT_BASH_PATH', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS']);
  });

  it('resumes with --resume <state>', () => {
    const { preset, ctx } = make();
    const args = preset.resumeArgs!(ctx(), 'abc');
    expect(args.slice(-2)).toEqual(['--resume', 'abc']);
    expect(args).toContain('--settings');
    expect(args.join(' ')).toContain('--permission-mode default');
  });

  it('refuses resume states that could be parsed as flags', () => {
    const { preset, ctx } = make();
    expect(() => preset.resumeArgs!(ctx(), '--dangerously-skip-permissions')).toThrow();
  });

  it('refuses session ids that are not a plain path segment', () => {
    const { preset, ctx } = make();
    expect(() => preset.args(ctx('../evil'))).toThrow();
  });

  it('refuses node/script paths that a shell would expand', () => {
    const deps = { settingsDir: base, issueHookToken: () => 't', hookUrl: () => 'u' };
    expect(() => createClaudePreset({ ...deps, hookScript: 'C:/x/$(evil).mjs', nodePath: 'node' })).toThrow();
    expect(() => createClaudePreset({ ...deps, hookScript: 'C:/x/a.mjs', nodePath: 'C:/%PATH%/node.exe' })).toThrow();
    expect(() => createClaudePreset({ ...deps, hookScript: 'C:/x/"a.mjs', nodePath: 'node' })).toThrow();
  });

  it('starts and resumes in plan mode when the project is in "Planejar"', () => {
    const { preset, ctx } = make(() => 'plan');
    expect(preset.args(ctx()).join(' ')).toContain('--permission-mode plan');
    expect(preset.resumeArgs!(ctx(), 'abc').join(' ')).toContain('--permission-mode plan');
    expect(preset.args(ctx()).join(' ')).not.toMatch(/bypass|dangerously|yolo/i);
  });

  it('refuses any other permission mode (never bypassPermissions)', () => {
    const { preset, ctx, settingsDir } = make(() => 'bypassPermissions' as never);
    expect(() => preset.args(ctx('sess-bad-mode'))).toThrow(/modo de permissão inválido/);
    // the mode is checked before anything is written (final review minor)
    expect(fs.existsSync(path.join(settingsDir, 'sess-bad-mode'))).toBe(false);
  });

  it('ships the hook script next to the package', () => {
    expect(fs.existsSync(HOOK_SCRIPT_PATH)).toBe(true);
  });
});

describe('ClaudePtyAdapter', () => {
  it('reports the external session id as resume state', () => {
    const { preset } = make();
    const adapter = new ClaudePtyAdapter(info(), preset);
    expect(adapter.resumeState()).toBeUndefined();
    adapter.noteExternalSessionId('2f0e3c1a-0b7d-4a8e-9a39-3f7a3c0d9b11');
    expect(adapter.resumeState()).toBe('2f0e3c1a-0b7d-4a8e-9a39-3f7a3c0d9b11');
  });

  it('ignores external ids that could be parsed as flags', () => {
    const { preset } = make();
    const adapter = new ClaudePtyAdapter(info(), preset);
    adapter.noteExternalSessionId('--dangerously-skip-permissions');
    expect(adapter.resumeState()).toBeUndefined();
  });

  it('is what the factory creates for the claude preset', () => {
    const { preset } = make();
    expect(createPtyFactory([preset]).create(info())).toBeInstanceOf(ClaudePtyAdapter);
  });
});

describe('claude preset (Plan 2A final fixes)', () => {
  it('passes the initial prompt as the positional argument, never typed', () => {
    const { preset, ctx } = make();
    expect(preset.initialPromptAsArg).toBe(true);
    const args = preset.args(ctx('sess-p', 'explique o projeto'));
    expect(args.at(-1)).toBe('explique o projeto');
    expect(args.at(-2)).toBe('--');
    expect(preset.args(ctx('sess-q')).includes('--')).toBe(false);
  });

  it('does not repeat the initial prompt on resume', () => {
    const { preset, ctx } = make();
    const args = preset.resumeArgs!(ctx('sess-r', 'faça algo'), 'abc');
    expect(args).not.toContain('faça algo');
    expect(args.slice(-2)).toEqual(['--resume', 'abc']);
  });

  it.each(['diga "oi"', '100%', 'uau!', 'linha1\nlinha2', 'a\rb', 'a\u0000b', '-p', '', 'x'.repeat(8001)])(
    'refuses the spawn with a clear error for an unsafe initial prompt %#',
    (prompt) => {
      const { preset, ctx } = make();
      expect(() => preset.args(ctx('sess-u', prompt))).toThrow(/prompt inicial/);
    },
  );

  it('pins the hook gating: disableAllHooks false and only user settings besides --settings', () => {
    const { preset, ctx } = make();
    const args = preset.args(ctx('sess-s'));
    const settings = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1]!, 'utf8'));
    expect(settings.disableAllHooks).toBe(false);
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('user');
    const resume = preset.resumeArgs!(ctx('sess-s'), 'abc');
    expect(resume[resume.indexOf('--setting-sources') + 1]).toBe('user');
  });
});

describe('claude preset resume with a one-shot request (Item 0)', () => {
  it('passes the explicit resume request after --; info.initialPrompt is never replayed', () => {
    const { preset, ctx } = make();
    const withPrompt = preset.resumeArgs!({ ...ctx('sess-rp'), resumePrompt: 'troque o título' }, 'abc');
    expect(withPrompt.slice(-4)).toEqual(['--resume', 'abc', '--', 'troque o título']);
    expect(preset.resumeArgs!(ctx('sess-rq'), 'abc').slice(-2)).toEqual(['--resume', 'abc']);
    expect(preset.resumeArgs!(ctx('sess-rr', 'faça algo'), 'abc').slice(-2)).toEqual(['--resume', 'abc']);
  });
  it('refuses a request the command line cannot carry (quotes, a leading dash)', () => {
    const { preset, ctx } = make();
    expect(() => preset.resumeArgs!({ ...ctx('sess-rs'), resumePrompt: 'diga "oi"' }, 'abc')).toThrow(/prompt inicial/);
    expect(() => preset.resumeArgs!({ ...ctx('sess-rt'), resumePrompt: '--help' }, 'abc')).toThrow(/prompt inicial/);
  });
});

describe('claude preset: the Jarbas skill base (Front 4, --plugin-dir)', () => {
  const pluginRoot = path.join(base, 'skillbase');
  fs.mkdirSync(path.join(pluginRoot, 'skills'), { recursive: true });
  const build = (over: Partial<Parameters<typeof createClaudePreset>[0]> = {}) => {
    const skipped: string[] = [];
    const preset = createClaudePreset({
      hookScript: 'C:\\jarbas\\hook\\jarbas-hook.mjs',
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      settingsDir: path.join(base, 'settings-skills'),
      issueHookToken: () => 'tok',
      hookUrl: () => 'http://127.0.0.1:4567',
      onPluginDirSkipped: (why) => void skipped.push(why),
      ...over,
    });
    const ctx = (id = 'sk-1') => ({ info: info(id), platform: getPlatform(), baseEnv: {} });
    return { preset, ctx, skipped };
  };

  it('without pluginDirs the argv is exactly the former one (no --plugin-dir, same flags in the same order)', () => {
    const { preset, ctx } = build();
    const args = preset.args(ctx('sk-a'));
    expect(args).toEqual(['--settings', expect.stringMatching(/sk-a\/claude-settings\.json$/), '--setting-sources', 'user', '--permission-mode', 'default']);
    expect(preset.resumeArgs!(ctx('sk-a'), 'abc')).toEqual([...args, '--resume', 'abc']);
  });

  it('with the base: the flag appears once, in args and in resumeArgs, and the other flags stay', () => {
    const { preset, ctx } = build({ pluginDirs: () => [pluginRoot] });
    const expectedDir = pluginRoot.split(path.sep).join('/');
    for (const args of [preset.args(ctx('sk-b')), preset.resumeArgs!(ctx('sk-b'), 'abc')]) {
      expect(args.filter((a) => a === '--plugin-dir')).toHaveLength(1);
      expect(args[args.indexOf('--plugin-dir') + 1]).toBe(expectedDir);
      expect(args[args.indexOf('--setting-sources') + 1]).toBe('user');
      expect(args[args.indexOf('--permission-mode') + 1]).toBe('default');
      expect(args).toContain('--settings');
    }
    // with a prompt the prompt still comes last, after `--`
    expect(preset.args({ ...ctx('sk-c'), info: info('sk-c', 'faça algo') }).slice(-2)).toEqual(['--', 'faça algo']);
  });

  it('the plan mode and the base come together; plan still wins for the mode', () => {
    const { preset, ctx } = build({ pluginDirs: () => [pluginRoot], permissionMode: () => 'plan' });
    const args = preset.args(ctx('sk-p'));
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('plan');
    expect(args).toContain('--plugin-dir');
  });

  it('a path with quotes, %, $, a backtick, a relative path or a missing folder is left out (the session still opens), and the reason is reported', () => {
    const cases: [string, RegExp][] = [
      [path.join(base, 'a"b'), /caracteres? de shell/],
      [path.join(base, '%PATH%'), /caracteres? de shell/],
      [path.join(base, 'a$b'), /caracteres? de shell/],
      [path.join(base, 'a`b'), /caracteres? de shell/],
      [path.join(base, 'a!b'), /caracteres? de shell/],
      ['skillbase', /não absoluto/],
      [path.join(base, 'nao-existe'), /inexistente/],
    ];
    for (const [dir, why] of cases) {
      const { preset, ctx, skipped } = build({ pluginDirs: () => [dir] });
      const args = preset.args(ctx('sk-d'));
      expect(args, dir).not.toContain('--plugin-dir');
      expect(args).toContain('--settings');
      expect(skipped.join(), dir).toMatch(why);
    }
    // a file is not a directory
    const file = path.join(base, 'um-arquivo');
    fs.writeFileSync(file, 'x');
    const { preset, ctx, skipped } = build({ pluginDirs: () => [file] });
    expect(preset.args(ctx('sk-e'))).not.toContain('--plugin-dir');
    expect(skipped.join()).toMatch(/inexistente/);
  });

  it('a pluginDirs that throws (a base that could not be verified) never fails the session: no flag, a reason', () => {
    const { preset, ctx, skipped } = build({
      pluginDirs: () => {
        throw new Error('base quebrada');
      },
    });
    const args = preset.args(ctx('sk-f'));
    expect(args).not.toContain('--plugin-dir');
    expect(skipped).toEqual(['falha ao preparar a base de skills']);
  });

  it('an empty list (no base, or a base with a problem) is the former argv', () => {
    const { preset, ctx } = build({ pluginDirs: () => [] });
    expect(preset.args(ctx('sk-g'))).not.toContain('--plugin-dir');
  });

  it('the generated settings keep disableAllHooks false and all the hooks, and add disableSkillShellExecution: true', () => {
    const { preset, ctx } = build({ pluginDirs: () => [pluginRoot] });
    const args = preset.args(ctx('sk-h'));
    const settings = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1]!, 'utf8'));
    expect(settings.disableAllHooks).toBe(false);
    expect(settings.disableSkillShellExecution).toBe(true);
    expect(Object.keys(settings.hooks).sort()).toEqual(['PostToolBatch', 'PostToolUse', 'PostToolUseFailure', 'PreToolUse', 'Stop', 'UserPromptSubmit']);
    expect(Object.keys(settings).sort()).toEqual(['disableAllHooks', 'disableSkillShellExecution', 'hooks']);
  });
});
