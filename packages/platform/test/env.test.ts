import { describe, expect, it } from 'vitest';
import { minimalEnv } from '../src/index';

describe('minimalEnv', () => {
  const source = { PATH: '/bin', HOME: '/h', AWS_SECRET_ACCESS_KEY: 'x', GITHUB_TOKEN: 'y', OPENAI_API_KEY: 'z', Path: 'C:\\w' };

  it('keeps only the allowlist plus extras', () => {
    const env = minimalEnv(source, ['OPENAI_API_KEY'], 'linux');
    expect(env).toMatchObject({ PATH: '/bin', HOME: '/h', OPENAI_API_KEY: 'z', TERM: 'xterm-256color' });
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
  });

  it('matches names case-insensitively on Windows', () => {
    const env = minimalEnv({ Path: 'C:\\w', SystemRoot: 'C:\\Windows' }, [], 'win32');
    expect(env.Path).toBe('C:\\w');
    expect(env.SystemRoot).toBe('C:\\Windows');
  });

  it('dedupes case-insensitive duplicates on Windows, preferring the canonical spelling', () => {
    const env = minimalEnv({ Path: 'C:\\a', PATH: 'C:\\b' }, [], 'win32');
    expect(Object.keys(env).filter((k) => k.toUpperCase() === 'PATH')).toEqual(['PATH']);
    expect(env.PATH).toBe('C:\\b');
  });
});
