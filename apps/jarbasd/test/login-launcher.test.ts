import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { AccountError } from '../src/accounts';
import { buildLoginCommand, LOGIN_ARGS, windowsLoginLauncher } from '../src/login-launcher';

const decode = (b64: string) => Buffer.from(b64, 'base64').toString('utf16le');

describe('buildLoginCommand', () => {
  it('a fixed script per provider; the only variable part is the validated absolute path', () => {
    const c = buildLoginCommand('claude', 'C:\\Users\\Ana\\AppData\\Roaming\\npm\\claude.cmd', { SystemRoot: 'C:\\Windows' });
    expect(c.file).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(c.args.slice(0, 5)).toEqual(['/d', '/c', 'start', '', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe']);
    expect(c.args.slice(5, 8)).toEqual(['-NoLogo', '-NoExit', '-NoProfile']);
    expect(c.args[8]).toBe('-EncodedCommand');
    expect(decode(c.args[9]!)).toBe(c.script);
    expect(c.script).toBe("Write-Host 'Jarbas: conclua o login nesta janela e depois feche-a.'; & 'C:\\Users\\Ana\\AppData\\Roaming\\npm\\claude.cmd' auth login");
    // nothing from the script is visible to cmd.exe: the last argument is base64 only
    expect(c.args[9]).toMatch(/^[A-Za-z0-9+/=]+$/);
    expect(buildLoginCommand('codex', 'C:\\bin\\codex.exe').script.endsWith("'C:\\bin\\codex.exe' login")).toBe(true);
    expect(LOGIN_ARGS.opencode).toEqual(['auth', 'login']);
  });
  it('refuses a path with shell metacharacters; the script is the same for any renderer input (it only ever gets the provider)', () => {
    // a path with spaces (Program Files) is fine: it sits inside single quotes
    expect(() => buildLoginCommand('codex', 'C:\\Program Files\\Codex\\codex.exe')).not.toThrow();
  });
  it.each([
    "C:\\x';calc;'\\claude.exe",
    'C:\\x"y\\claude.exe',
    'C:\\x`y\\claude.exe',
    'C:\\x$env:Path\\claude.exe',
    'C:\\x%PATH%\\claude.exe',
    'C:\\x&calc\\claude.exe',
    'C:\\x^y\\claude.exe',
    'C:\\x\ny\\claude.exe',
    '\\\\server\\share\\claude.exe',
    'claude.exe',
    'C:\\bin\\claude.ps1',
    'C:\\bin\\..\\claude.exe\0',
    'C:\\bin\\..\\claude.exe',
  ])('refuses the unsafe path %j', (exe) => {
    expect(() => buildLoginCommand('claude', exe)).toThrow(AccountError);
  });
  it('refuses a SystemRoot that is not a plain path', () => {
    expect(() => buildLoginCommand('claude', 'C:\\bin\\claude.exe', { SystemRoot: 'C:\\Win dows;calc' })).toThrow(AccountError);
  });
});

describe('windowsLoginLauncher', () => {
  const child = () => Object.assign(new EventEmitter(), { unref: vi.fn() });
  it('spawns a detached, visible, shell-less console and resolves on spawn', async () => {
    const c = child();
    const spawn = vi.fn(() => {
      queueMicrotask(() => c.emit('spawn'));
      return c;
    });
    const l = windowsLoginLauncher({ resolve: async () => 'C:\\bin\\codex.exe', spawn: spawn as never, platform: 'win32', env: { SystemRoot: 'C:\\Windows' } });
    await l.launch('codex');
    const [file, args, opts] = spawn.mock.calls[0]! as unknown as [string, string[], unknown];
    expect(file).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(opts).toEqual({ detached: true, stdio: 'ignore', windowsHide: false, shell: false });
    expect(decode(args[9]!)).toContain("& 'C:\\bin\\codex.exe' login");
    expect(c.unref).toHaveBeenCalled();
  });
  it('not installed, other platforms and a failing spawn map to codes', async () => {
    await expect(windowsLoginLauncher({ resolve: async () => undefined, platform: 'win32' }).launch('codex')).rejects.toMatchObject({ code: 'not_installed' });
    await expect(windowsLoginLauncher({ resolve: async () => 'C:\\bin\\codex.exe', platform: 'linux' }).launch('codex')).rejects.toMatchObject({ code: 'unsupported_platform' });
    const c = child();
    const spawn = vi.fn(() => {
      queueMicrotask(() => c.emit('error', new Error('ENOENT')));
      return c;
    });
    await expect(windowsLoginLauncher({ resolve: async () => 'C:\\bin\\codex.exe', spawn: spawn as never, platform: 'win32' }).launch('codex')).rejects.toMatchObject({ code: 'launch_failed' });
  });
});
