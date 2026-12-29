import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { run } = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>();
  return { ...real, execFile: Object.assign(() => undefined, { [promisify.custom]: run }) };
});
const { resolveExecutable } = await import('../src/index');

const timedOut = () => Object.assign(new Error('timeout'), { killed: true, signal: 'SIGTERM', code: null });
const notFound = () => Object.assign(new Error('exit 1'), { killed: false, code: 1 });
const found = { stdout: 'C:\\Program Files\\Git\\cmd\\git.exe\r\n', stderr: '' };

describe('resolveExecutable on a busy PC', () => {
  beforeEach(() => vi.stubEnv('SystemRoot', 'C:\\Windows'));
  afterEach(() => {
    vi.unstubAllEnvs();
    run.mockReset();
  });

  it('a search cut by its time limit is asked once more, with a longer limit', async () => {
    run.mockRejectedValueOnce(timedOut()).mockResolvedValueOnce(found);
    expect(await resolveExecutable('git', {}, 'win32')).toBe('C:\\Program Files\\Git\\cmd\\git.exe');
    expect(run.mock.calls[1]![2].timeout).toBeGreaterThan(run.mock.calls[0]![2].timeout);
  });

  it('"not found" is final, and two time-outs give up', async () => {
    run.mockRejectedValueOnce(notFound());
    expect(await resolveExecutable('git', {}, 'win32')).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(1);
    run.mockReset();
    run.mockRejectedValue(timedOut());
    expect(await resolveExecutable('git', {}, 'win32')).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(2);
  });
});
