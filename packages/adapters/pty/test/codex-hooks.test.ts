import { describe, expect, it } from 'vitest';
import { codexHookArgs, codexResumablePreset, withCodexHooks } from '../src/index';

const ctx = (id = 's1') => ({ info: { id, projectRoot: '/p' }, baseEnv: {} }) as never;
const deps = (on: boolean) => ({ hookScript: '/j/hook.mjs', nodePath: '/n/node', issueHookToken: (id: string) => `t-${id}`, hookUrl: () => 'http://127.0.0.1:1', enabled: () => on });

describe('codexHookArgs', () => {
  it('runs the hook through PowerShell on Windows, with no double quote (a codex.cmd shim goes through cmd.exe)', () => {
    const a = codexHookArgs('C:\\Program Files\\node\\node.exe', 'C:\\j\\hook.mjs', 'win32')!;
    expect(a[1]).toBe("hooks.PermissionRequest=[{matcher='*',hooks=[{type='command',command='''& 'C:/Program Files/node/node.exe' 'C:/j/hook.mjs' ''',timeout=180}]}]");
    expect(a[3]).toContain('hooks.Stop=');
    expect(a.join('')).not.toContain('"');
  });

  it('gives up on a path it cannot quote', () => {
    for (const p of ["C:/o'b/node.exe", 'C:/a%b/node.exe', 'C:/a"b', 'C:/a\nb']) expect(codexHookArgs(p, 'C:/j/hook.mjs', 'win32')).toBeUndefined();
  });
});

describe('withCodexHooks', () => {
  it('off: exactly the plain preset, no hook and no credential', () => {
    const p = withCodexHooks(codexResumablePreset, deps(false));
    expect(p.args(ctx())).toEqual(codexResumablePreset.args(ctx()));
    expect(p.extraEnv!(ctx())).toEqual({});
  });

  it('on: the hook before the same policy and sandbox, on start and resume; the session only in the environment', () => {
    const p = withCodexHooks(codexResumablePreset, deps(true));
    const id = '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d';
    expect(p.args(ctx()).slice(4)).toEqual(['--ask-for-approval', 'on-request', '--sandbox', 'workspace-write']);
    expect(p.resumeArgs!(ctx(), id).slice(-2)).toEqual(['resume', id]);
    expect(p.args(ctx('a'))).toEqual(p.args(ctx('b')));
    expect(p.args(ctx()).join(' ')).not.toMatch(/bypass|yolo|danger/i);
    expect(p.extraEnv!(ctx())).toEqual({ JARBAS_HOOK_URL: 'http://127.0.0.1:1', JARBAS_HOOK_TOKEN: 't-s1', JARBAS_SESSION_ID: 's1' });
  });
});
