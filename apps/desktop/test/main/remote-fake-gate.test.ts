import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { isFakeTailscaleAllowed } from '../../src/main/remote/fake-gate';

const root = mkdtempSync(path.join(os.tmpdir(), 'jarbas-ts-gate-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('the fake tailscale gate', () => {
  // temp and home kept apart, as on a real machine
  const dirs = { tmpDir: path.join(root, 'tmp'), homeDir: path.join(root, 'home'), defaultDataDir: path.join(root, 'real') };
  const data = path.join(root, 'tmp', 'data');

  it('opens only with the variable and a temporary data dir', () => {
    expect(isFakeTailscaleAllowed({ JARBAS_TEST_TAILSCALE: 'fake' }, data, dirs)).toBe(true);
    expect(isFakeTailscaleAllowed({}, data, dirs)).toBe(false);
    expect(isFakeTailscaleAllowed({ JARBAS_TEST_TAILSCALE: '1' }, data, dirs)).toBe(false);
    expect(isFakeTailscaleAllowed({ JARBAS_TEST_VOICE: 'fake' }, data, dirs)).toBe(false);
  });

  it('never on the real data dir or outside the temp dir', () => {
    for (const dir of [dirs.defaultDataDir, path.join(root, 'elsewhere'), dirs.tmpDir]) {
      expect(isFakeTailscaleAllowed({ JARBAS_TEST_TAILSCALE: 'fake' }, dir, dirs)).toBe(false);
    }
  });
});
