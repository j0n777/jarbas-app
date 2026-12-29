import { spawn } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { killTree, resolveExecutable } from '../src/index';

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const waitUntil = async (cond: () => boolean, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return cond();
};

describe('killTree', () => {
  it('kills a process and its children', async () => {
    // parent spawns a long-lived grandchild and prints its pid
    const script = `
      const { spawn } = require('node:child_process');
      const c = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
      console.log(c.pid);
      setInterval(()=>{},1000);`;
    const parent = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'], detached: process.platform !== 'win32' });
    const grandchild = await new Promise<number>((resolve) => parent.stdout!.once('data', (d) => resolve(Number(String(d).trim()))));
    expect(alive(grandchild)).toBe(true);
    await killTree(parent.pid!);
    expect(await waitUntil(() => !alive(parent.pid!))).toBe(true);
    expect(await waitUntil(() => !alive(grandchild))).toBe(true);
  });

  it.each([0, -1, 1, 1.5, Number.NaN, 2 ** 31, Number.MAX_SAFE_INTEGER])('refuses to signal invalid pid %s', async (bad) => {
    const spy = vi.spyOn(process, 'kill');
    try {
      await expect(killTree(bad, 'linux')).resolves.toBeUndefined();
      await expect(killTree(bad, 'win32')).resolves.toBeUndefined();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it.skipIf(process.platform === 'win32')('SIGKILLs the group even when the leader already died', async () => {
    const script = `
      const { spawn } = require('node:child_process');
      const c = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{});console.log("ready");setInterval(()=>{},1000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
      c.stdout.once('data', () => console.log(c.pid));
      process.on('SIGTERM', () => process.exit(0));
      setInterval(()=>{},1000);`;
    const parent = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
    const grandchild = await new Promise<number>((resolve) => parent.stdout!.once('data', (d) => resolve(Number(String(d).trim()))));
    await killTree(parent.pid!);
    expect(await waitUntil(() => !alive(grandchild))).toBe(true);
  }, 10000);

  it('ignores pids that no longer exist', async () => {
    await expect(killTree(4206649)).resolves.toBeUndefined();
  });
});

describe('resolveExecutable', () => {
  it('fails closed on Windows when the process SystemRoot is missing, relative or UNC', async () => {
    for (const bad of ['', 'Windows', 'C:Windows', '\\\\server\\share']) {
      vi.stubEnv('SystemRoot', bad);
      try {
        await expect(resolveExecutable('node', {}, 'win32')).rejects.toThrow(/SystemRoot/);
        await expect(killTree(process.pid, 'win32')).rejects.toThrow(/SystemRoot/);
      } finally {
        vi.unstubAllEnvs();
      }
    }
  });

  it.skipIf(process.platform !== 'win32')('never takes trusted tool paths from the caller-supplied env', async () => {
    const evil = { ...process.env, SystemRoot: 'C:\\evil', SYSTEMROOT: 'C:\\evil' };
    // SystemRoot comes from process.env, so this must neither throw nor try to run the evil where.exe
    expect(await resolveExecutable('node', evil, 'win32')).toBeTruthy();
  });

  it('finds node and rejects unsafe names', async () => {
    const found = await resolveExecutable('node');
    expect(found).toBeTruthy();
    expect(await resolveExecutable('node; rm -rf /')).toBeUndefined();
    expect(await resolveExecutable(process.execPath)).toBe(process.execPath);
    expect(await resolveExecutable('-version')).toBeUndefined();
    expect(await resolveExecutable(process.execPath + '.missing')).toBeUndefined();
    expect(await resolveExecutable(process.cwd())).toBeUndefined(); // directory, not a file
    expect(await resolveExecutable('definitely-not-a-real-binary-xyz')).toBeUndefined();
  });
});

describe('system32', () => {
  it('builds System32 paths from the process SystemRoot only when it is an absolute local path', async () => {
    const { system32 } = await import('../src/index');
    try {
      vi.stubEnv('SystemRoot', 'C:\\Windows');
      expect(system32('taskkill.exe')).toBe('C:\\Windows\\System32\\taskkill.exe');
      for (const bad of ['', 'Windows', 'C:Windows', '\\\\server\\share', '%SystemRoot%']) {
        vi.stubEnv('SystemRoot', bad);
        expect(() => system32('taskkill.exe')).toThrow(/SystemRoot/);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
