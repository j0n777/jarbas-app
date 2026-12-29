import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  getPlatform,
  NOTIFY_BODY_ENV,
  NOTIFY_EXPIRES_ENV,
  NOTIFY_GROUP_ENV,
  NOTIFY_TAG_ENV,
  NOTIFY_TITLE_ENV,
  notify,
  type NotifySpawn,
  withdrawNotification,
} from '../src/index';

interface Call {
  command: string;
  args: readonly string[];
  options: { env?: NodeJS.ProcessEnv; shell?: unknown; windowsHide?: boolean; stdio?: unknown };
}

/** A spawn spy: records the call and exits with `code` (never runs anything). */
function spy(code: number | null = 0, error?: Error) {
  const calls: Call[] = [];
  const spawn: NotifySpawn = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter() as EventEmitter & { kill(): boolean };
    child.kill = () => true;
    setImmediate(() => {
      if (error) child.emit('error', error);
      else child.emit('exit', code, null);
    });
    return child as never;
  };
  return { calls, spawn };
}

const evil = `"; Remove-Item C:\\ -Recurse; $(calc) \`whoami\` ' & echo pwned <x/>`;
const decode = (args: readonly string[]) => {
  const i = args.indexOf('-EncodedCommand');
  expect(i).toBeGreaterThan(-1);
  return Buffer.from(args[i + 1]!, 'base64').toString('utf16le');
};

describe('notify', () => {
  it('Windows: absolute System32 powershell, hidden/non-interactive, text only via environment variables', async () => {
    const { calls, spawn } = spy();
    await notify({ title: 'Jarbas', body: evil }, { spawn, osName: 'win32', systemRoot: 'C:\\Windows' });
    expect(calls).toHaveLength(1);
    const c = calls[0]!;
    expect(c.command).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(c.args.slice(0, 5)).toEqual(['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand']);
    expect(c.options.shell).toBeFalsy();
    expect(c.options.windowsHide).toBe(true);
    expect(c.options.env?.[NOTIFY_TITLE_ENV]).toBe('Jarbas');
    expect(c.options.env?.[NOTIFY_BODY_ENV]).toBe(evil);
    // the script is fixed: the text never reaches the command line
    const script = decode(c.args);
    expect(JSON.stringify(c.args)).not.toContain('pwned');
    expect(script).not.toContain('pwned');
    expect(script).toContain(`$env:${NOTIFY_BODY_ENV}`);
    expect(script).toContain('Windows.UI.Notifications');
    // identical script whatever the text
    const other = spy();
    await notify({ title: 'x', body: 'y' }, { spawn: other.spawn, osName: 'win32', systemRoot: 'C:\\Windows' });
    expect(other.calls[0]!.args).toEqual(c.args);
  });

  it('macOS: /usr/bin/osascript with a fixed script reading the environment', async () => {
    const { calls, spawn } = spy();
    await notify({ title: 'Jarbas', body: evil }, { spawn, osName: 'darwin' });
    const c = calls[0]!;
    expect(c.command).toBe('/usr/bin/osascript');
    expect(c.args).toEqual([
      '-e',
      `display notification (system attribute "${NOTIFY_BODY_ENV}") with title (system attribute "${NOTIFY_TITLE_ENV}")`,
    ]);
    expect(c.options.env?.[NOTIFY_BODY_ENV]).toBe(evil);
  });

  it('does not pass the daemon environment through (only a minimal allowlist)', async () => {
    const { calls, spawn } = spy();
    await notify({ title: 't', body: 'b' }, { spawn, osName: 'darwin', baseEnv: { PATH: '/bin', JARBAS_SECRET: 'x', ANTHROPIC_API_KEY: 'k' } });
    const env = calls[0]!.options.env!;
    expect(env.PATH).toBe('/bin');
    expect(env.JARBAS_SECRET).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('strips control characters and bounds the text', async () => {
    const { calls, spawn } = spy();
    await notify({ title: 'a\u001b[31mb\u0000', body: `x\u202e${'y'.repeat(2000)}` }, { spawn, osName: 'darwin' });
    const env = calls[0]!.options.env!;
    expect(env[NOTIFY_TITLE_ENV]).toBe('a[31mb');
    expect(env[NOTIFY_BODY_ENV]!.length).toBeLessThanOrEqual(500);
    expect(env[NOTIFY_BODY_ENV]).not.toContain('\u202e');
  });

  it('rejects on a non-zero exit, a spawn error, or an unsupported OS', async () => {
    await expect(notify({ title: 't', body: 'b' }, { spawn: spy(1).spawn, osName: 'darwin' })).rejects.toThrow();
    await expect(notify({ title: 't', body: 'b' }, { spawn: spy(0, new Error('ENOENT')).spawn, osName: 'darwin' })).rejects.toThrow('ENOENT');
    await expect(notify({ title: 't', body: 'b' }, { spawn: spy().spawn, osName: 'linux' })).rejects.toThrow();
  });

  it('Windows: fails closed without a usable SystemRoot', async () => {
    const { calls, spawn } = spy();
    await expect(notify({ title: 't', body: 'b' }, { spawn, osName: 'win32', systemRoot: 'relative\\Windows' })).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it('is exposed on the platform object', () => {
    expect(typeof getPlatform('darwin').notify).toBe('function');
    expect(typeof getPlatform('darwin').withdrawNotification).toBe('function');
  });

  it('never splits a surrogate pair when bounding the text', async () => {
    const { calls, spawn } = spy();
    // 499 ASCII chars then an emoji (2 UTF-16 units) straddling the 500 limit
    await notify({ title: 't', body: `${'a'.repeat(499)}\u{1F600}tail` }, { spawn, osName: 'darwin' });
    const body = calls[0]!.options.env![NOTIFY_BODY_ENV]!;
    expect(body).toBe('a'.repeat(499));
    expect(/[\ud800-\udbff]$/.test(body)).toBe(false);
  });

  it('Windows: tag, group and expiration go through the environment too; the script sets them on the toast', async () => {
    const { calls, spawn } = spy();
    await notify({ title: 't', body: 'b', tag: 'jarbas-pair', group: 'jarbas', expiresInMs: 120_000 }, { spawn, osName: 'win32', systemRoot: 'C:\\Windows' });
    const c = calls[0]!;
    expect(c.options.env).toMatchObject({ [NOTIFY_TAG_ENV]: 'jarbas-pair', [NOTIFY_GROUP_ENV]: 'jarbas', [NOTIFY_EXPIRES_ENV]: '120000' });
    const script = decode(c.args);
    expect(script).toContain('ExpirationTime');
    expect(script).toContain(`$env:${NOTIFY_TAG_ENV}`);
    expect(script).not.toContain('jarbas-pair');
  });

  it('Windows: withdrawNotification removes the toast from history with a second fixed script', async () => {
    const { calls, spawn } = spy();
    await withdrawNotification({ tag: 'jarbas-pair', group: 'jarbas' }, { spawn, osName: 'win32', systemRoot: 'C:\\Windows' });
    const c = calls[0]!;
    expect(c.command).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(c.options.env).toMatchObject({ [NOTIFY_TAG_ENV]: 'jarbas-pair', [NOTIFY_GROUP_ENV]: 'jarbas' });
    const script = decode(c.args);
    expect(script).toContain('History.Remove(');
    expect(script).not.toContain('jarbas-pair');
    // macOS: nothing to withdraw (no spawn)
    const mac = spy();
    await withdrawNotification({ tag: 'x', group: 'y' }, { spawn: mac.spawn, osName: 'darwin' });
    expect(mac.calls).toHaveLength(0);
  });
});
