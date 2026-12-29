import { getPlatform } from '@jarbas/platform';
import { describe, expect, it } from 'vitest';
import { antigravityPreset, codexPreset, codexResumablePreset, createPtyFactory, geminiPreset, hermesPreset, PtyAdapter, shellPreset } from '../src/index';

describe('presets', () => {
  it('never runs codex or hermes in bypass/yolo mode', () => {
    const ctx = { info: {} as never, platform: getPlatform(), baseEnv: {} };
    for (const p of [codexPreset, hermesPreset]) {
      const args = p.args(ctx).join(' ');
      expect(args).not.toMatch(/yolo|bypass|danger/i);
    }
  });

  it('pins codex approvals to on-request inside a workspace-write sandbox', () => {
    const ctx = { info: {} as never, platform: getPlatform(), baseEnv: {} };
    expect(codexPreset.args(ctx)).toEqual(['--ask-for-approval', 'on-request', '--sandbox', 'workspace-write']);
  });

  it('factory creates adapters for known presets', () => {
    const f = createPtyFactory([shellPreset, codexPreset, hermesPreset]);
    expect(f.create({ preset: 'codex' } as never)).toBeInstanceOf(PtyAdapter);
  });

  it('shell preset resolves to the platform default shell', () => {
    const platform = getPlatform();
    expect(shellPreset.command).toBe('');
    expect(shellPreset.args({ info: {} as never, platform, baseEnv: {} })).toEqual(platform.defaultShell().args);
  });

  it('factory rejects unknown presets', () => {
    const f = createPtyFactory([shellPreset]);
    expect(() => f.create({ preset: 'nope' } as never)).toThrow(/preset/);
  });
});

describe('gemini and antigravity presets (Fase 4)', () => {
  const info = (initialPrompt?: string) => ({ id: 's', nodeId: 'n', kind: 'pty' as const, preset: 'x', projectRoot: '/p', title: 't', role: 'worker' as const, status: 'starting' as const, createdAt: 0, updatedAt: 0, ...(initialPrompt !== undefined ? { initialPrompt } : {}) });
  const ctx = (initialPrompt?: string) => ({ info: info(initialPrompt), platform: getPlatform(), baseEnv: {} });

  it('gemini: the CLI from PATH, approvals on "default", never yolo; the initial prompt is typed (not an argument)', () => {
    expect(geminiPreset.command).toBe('gemini');
    expect(geminiPreset.args(ctx('oi'))).toEqual(['--approval-mode', 'default']);
    expect(geminiPreset.args(ctx('oi')).join(' ')).not.toMatch(/yolo|auto_edit|bypass|danger/i);
    expect(geminiPreset.initialPromptAsArg).not.toBe(true);
    expect(geminiPreset.resumeArgs).toBeUndefined();
  });

  it('antigravity: agy, no permission bypass; the initial prompt goes as --prompt-interactive=<text> and is never typed', () => {
    expect(antigravityPreset.command).toBe('agy');
    expect(antigravityPreset.args(ctx())).toEqual([]);
    expect(antigravityPreset.args(ctx('crie a página')).join(' ')).not.toMatch(/dangerously|skip-permissions/);
    expect(antigravityPreset.initialPromptAsArg).toBe(true);
    // the `=` form: a prompt that looks like an option is still one value
    expect(antigravityPreset.args(ctx('--dangerously-skip-permissions'))).toEqual(['--prompt-interactive=--dangerously-skip-permissions']);
    expect(() => antigravityPreset.args(ctx('x'.repeat(8001)))).toThrow(/inválido/);
    expect(() => antigravityPreset.args(ctx('a\0b'))).toThrow(/inválido/);
  });

  it('say in PT-BR that the program is missing before a session opens', async () => {
    const f = createPtyFactory([geminiPreset, antigravityPreset], { resolveExecutable: async () => undefined });
    expect(await f.preflight!({ kind: 'pty', preset: 'gemini' })).toMatch(/"gemini" não está instalado/);
    expect(await f.preflight!({ kind: 'pty', preset: 'antigravity' })).toMatch(/"agy" não está instalado/);
    expect(f.create({ preset: 'antigravity' } as never)).toBeInstanceOf(PtyAdapter);
  });
});

describe('codexResumablePreset (3S-2)', () => {
  it('keeps the codex args and resumes with `codex … resume <uuid>`; refuses a non-UUID state', () => {
    const ctx = { info: { id: 's', nodeId: 'n', kind: 'pty' as const, preset: 'codex', projectRoot: '/p', title: 't', role: 'worker' as const, status: 'starting' as const, createdAt: 0, updatedAt: 0 }, platform: { defaultShell: () => ({ command: 'sh', args: [] }) } as never, baseEnv: {} };
    expect(codexResumablePreset.id).toBe('codex');
    expect(codexResumablePreset.args(ctx)).toEqual(['--ask-for-approval', 'on-request', '--sandbox', 'workspace-write']);
    expect(codexResumablePreset.resumeArgs!(ctx, '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d')).toEqual(['--ask-for-approval', 'on-request', '--sandbox', 'workspace-write', 'resume', '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d']);
    expect(() => codexResumablePreset.resumeArgs!(ctx, '--yolo')).toThrow('estado de retomada inválido');
    expect(() => codexResumablePreset.resumeArgs!(ctx, 'abc')).toThrow('estado de retomada inválido');
  });
});

describe('factory preflight (the program must exist before a session opens)', () => {
  it('says in PT-BR that codex is not installed when it does not resolve; says nothing when it does', async () => {
    const missing = createPtyFactory([shellPreset, codexPreset], { resolveExecutable: async () => undefined });
    const msg = await missing.preflight!({ kind: 'pty', preset: 'codex' });
    expect(msg).toContain('"codex"');
    expect(msg).toContain('não está instalado');
    const there = createPtyFactory([shellPreset, codexPreset], { resolveExecutable: async (n) => `C:\bin\${n}.exe` });
    expect(await there.preflight!({ kind: 'pty', preset: 'codex' })).toBeUndefined();
    // the shell preset checks the platform's default shell, and an unknown preset is left to create()
    expect(await missing.preflight!({ kind: 'pty', preset: 'shell' })).toContain('não está instalado');
    expect(await missing.preflight!({ kind: 'pty', preset: 'nope' })).toBeUndefined();
  });
});
