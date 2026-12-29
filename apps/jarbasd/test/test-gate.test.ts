import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HookRegistry } from '../src/hook-registry';
import { isTemporaryDataDir } from '../src/testing/scripted-gate';
import { accountsModeFor, externalHomeFor, FAKE_ACCOUNTS_FILE, FAKE_AGENT_LOG_ENV, FAKE_AGENT_SCRIPT, fakeAgentLog, fakeAgentPresets, fakeBridgesFor, FAKE_BRIDGES_FILE, isFakeAgentsAllowed, testHomeIfAllowed } from '../src/testing/test-gate';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmpBase = () => {
  const b = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-gate-'));
  dirs.push(b);
  return b;
};

describe('test gates (TEST ONLY switches)', () => {
  it('isTemporaryDataDir: inside the OS temp dir, never the temp dir itself', () => {
    const b = tmpBase();
    expect(isTemporaryDataDir(path.join(b, 'data'))).toBe(true);
    expect(isTemporaryDataDir(os.tmpdir())).toBe(false);
    expect(isTemporaryDataDir(path.resolve(os.tmpdir(), '..', 'jarbas-not-tmp'))).toBe(false);
  });
  it('JARBAS_TEST_HOME is taken only with a temporary data dir, absolute, inside the temp dir and apart from the data dir', () => {
    const b = tmpBase();
    const data = path.join(b, 'data');
    const home = path.join(b, 'home');
    fs.mkdirSync(home, { recursive: true });
    expect(testHomeIfAllowed({ JARBAS_TEST_HOME: home }, data)).toBe(fs.realpathSync.native(home));
    expect(testHomeIfAllowed({}, data)).toBeUndefined();
    expect(testHomeIfAllowed({ JARBAS_TEST_HOME: 'home' }, data)).toBeUndefined();
    expect(testHomeIfAllowed({ JARBAS_TEST_HOME: path.join(data, 'home') }, data)).toBeUndefined();
    expect(testHomeIfAllowed({ JARBAS_TEST_HOME: b }, data)).toBeUndefined(); // holds the data dir
    expect(testHomeIfAllowed({ JARBAS_TEST_HOME: home }, path.resolve(os.tmpdir(), '..', 'jarbas-not-tmp'))).toBeUndefined();
    expect(testHomeIfAllowed({ JARBAS_TEST_HOME: os.homedir() }, data)).toBeUndefined();
  });
  it('externalHomeFor: a temporary data dir scans the accepted test home or nothing, never the real home', () => {
    const b = tmpBase();
    const data = path.join(b, 'data');
    const home = path.join(b, 'home');
    fs.mkdirSync(home, { recursive: true });
    expect(externalHomeFor({ JARBAS_TEST_HOME: home }, data)).toBe(fs.realpathSync.native(home)); // set and accepted
    expect(externalHomeFor({ JARBAS_TEST_HOME: 'home' }, data)).toBeUndefined(); // set but refused
    expect(externalHomeFor({ JARBAS_TEST_HOME: os.homedir() }, data)).toBeUndefined(); // refused: the real home
    expect(externalHomeFor({}, data)).toBeUndefined(); // unset
    // a real (non-temporary) data dir: the real home, whatever JARBAS_TEST_HOME says
    const realData = path.resolve(os.tmpdir(), '..', 'jarbas-not-tmp');
    expect(externalHomeFor({}, realData)).toBe(os.homedir());
    expect(externalHomeFor({ JARBAS_TEST_HOME: home }, realData)).toBe(os.homedir());
  });
  it('JARBAS_TEST_AGENTS=fake needs the temporary data dir; the fake claude preset logs its argv through extraEnv', () => {
    const b = tmpBase();
    const data = path.join(b, 'data');
    expect(isFakeAgentsAllowed({ JARBAS_TEST_AGENTS: 'fake' }, data)).toBe(true);
    expect(isFakeAgentsAllowed({ JARBAS_TEST_AGENTS: 'fake' }, path.resolve(os.tmpdir(), '..', 'x'))).toBe(false);
    expect(isFakeAgentsAllowed({}, data)).toBe(false);
    expect(isFakeAgentsAllowed({ JARBAS_TEST_AGENTS: '1' }, data)).toBe(false);
    expect(fs.existsSync(FAKE_AGENT_SCRIPT)).toBe(true);
    const ctx = { hooks: new HookRegistry(), hookUrl: () => 'http://127.0.0.1:1', dataDir: data };
    const presets = fakeAgentPresets(ctx);
    expect(presets.map((p) => p.id)).toEqual(['shell', 'codex', 'hermes', 'claude']);
    const claude = presets.find((p) => p.id === 'claude')!;
    expect(claude.command).toBe(process.execPath);
    const info = { id: 's1', nodeId: 'n', kind: 'pty' as const, preset: 'claude', projectRoot: b, title: 't', role: 'worker' as const, status: 'starting' as const, createdAt: 0, updatedAt: 0 };
    const pctx = { info, platform: { defaultShell: () => ({ command: 'sh', args: [] }) } as never, baseEnv: {} };
    const args = claude.args(pctx);
    expect(args[0]).toBe(FAKE_AGENT_SCRIPT);
    expect(args).toContain('--settings');
    const resumed = claude.resumeArgs!(pctx, '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d');
    expect(resumed[0]).toBe(FAKE_AGENT_SCRIPT);
    expect(resumed.slice(-2)).toEqual(['--resume', '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d']);
    const env = claude.extraEnv!(pctx);
    expect(env[FAKE_AGENT_LOG_ENV]).toBe(fakeAgentLog(data));
    expect(env.JARBAS_SESSION_ID).toBe('s1');
    expect(typeof env.JARBAS_HOOK_TOKEN).toBe('string');
  });
});

describe('accountsModeFor (Item 0)', () => {
  it('a real data dir probes the real tools; a temporary one never does', () => {
    const realData = path.resolve(os.tmpdir(), '..', 'jarbas-not-tmp');
    expect(accountsModeFor({}, realData)).toEqual({ kind: 'real' });
    expect(accountsModeFor({ JARBAS_TEST_ACCOUNTS: 'fake' }, realData)).toEqual({ kind: 'real' }); // the switch is ignored outside a temp dir
    const tmp = tmpBase();
    expect(accountsModeFor({}, path.join(tmp, 'data'))).toEqual({ kind: 'none' });
    expect(accountsModeFor({ JARBAS_TEST_ACCOUNTS: 'fake' }, path.join(tmp, 'data'))).toEqual({ kind: 'none' }); // no accepted test home
    const home = path.join(tmp, 'home');
    fs.mkdirSync(home);
    fs.mkdirSync(path.join(tmp, 'data'));
    expect(accountsModeFor({ JARBAS_TEST_ACCOUNTS: 'fake', JARBAS_TEST_HOME: home }, path.join(tmp, 'data'))).toEqual({ kind: 'fake', file: path.join(fs.realpathSync.native(home), FAKE_ACCOUNTS_FILE) });
    expect(accountsModeFor({ JARBAS_TEST_HOME: home }, path.join(tmp, 'data'))).toEqual({ kind: 'none' }); // a home alone is not the switch
  });
});

describe('fakeBridgesFor (JARBAS_TEST_BRIDGES)', () => {
  it('nothing without the switch, without an accepted test home, or on a real data dir', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-gate-'));
    try {
      const dataDir = path.join(root, 'data');
      const home = path.join(root, 'home');
      fs.mkdirSync(home);
      fs.writeFileSync(path.join(home, FAKE_BRIDGES_FILE), JSON.stringify({ node: process.execPath, hermes: ['h.mjs'], muse: ['m.mjs'], grokLog: path.join(root, 'grok') }));
      const on = { JARBAS_TEST_BRIDGES: 'fake', JARBAS_TEST_HOME: home };
      expect(fakeBridgesFor({ JARBAS_TEST_HOME: home }, dataDir)).toBeUndefined();
      expect(fakeBridgesFor({ JARBAS_TEST_BRIDGES: 'fake' }, dataDir)).toBeUndefined();
      expect(fakeBridgesFor(on, path.join(os.homedir(), 'jarbas-real'))).toBeUndefined();
      expect(fakeBridgesFor(on, dataDir)?.remote.muse?.binary).toEqual({ file: process.execPath, args: ['m.mjs'] });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
