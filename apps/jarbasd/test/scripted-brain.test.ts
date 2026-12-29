import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrainSetup } from '../src/brain-host';
import { startDaemon } from '../src/daemon';
import { callMcpTool } from '../src/testing/mcp-call';
import { isScriptedBrainAllowed, ScriptedBrainProvider, scriptedBrainSetup } from '../src/testing/scripted-brain';
import { SCRIPTED_REFUSED, selectBrainSetup } from '../src/testing/scripted-gate';

vi.mock('../src/testing/mcp-call', () => ({ callMcpTool: vi.fn(async () => ({ text: 'resposta da ferramenta', isError: false })) }));

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmpBase(): string {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-scripted-'));
  dirs.push(base);
  return base;
}

/** An existing directory outside the OS temp dir (never written to): the temp dir's parent. */
const outsideTmp = () => path.dirname(fs.realpathSync.native(os.tmpdir()));

describe('isScriptedBrainAllowed (test-only brain)', () => {
  it('needs the env switch AND a data dir inside the OS temp dir', () => {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-scripted-'));
    try {
      expect(isScriptedBrainAllowed({ JARBAS_TEST_BRAIN: 'scripted' }, data)).toBe(true);
      expect(isScriptedBrainAllowed({}, data)).toBe(false);
      expect(isScriptedBrainAllowed({ JARBAS_TEST_BRAIN: '1' }, data)).toBe(false);
      expect(isScriptedBrainAllowed({ JARBAS_TEST_BRAIN: 'scripted' }, path.resolve(os.tmpdir(), '..', 'jarbas-not-tmp'))).toBe(false);
      expect(isScriptedBrainAllowed({ JARBAS_TEST_BRAIN: 'scripted' }, os.tmpdir())).toBe(false);
    } finally {
      fs.rmSync(data, { recursive: true, force: true });
    }
  });

  it('a data dir not created yet inside the temp dir is allowed (its nearest existing ancestor decides)', () => {
    expect(isScriptedBrainAllowed({ JARBAS_TEST_BRAIN: 'scripted' }, path.join(tmpBase(), 'data', 'deeper'))).toBe(true);
  });

  it('refuses a sibling whose name only shares the temp dir prefix (e.g. C:\\Temp2)', () => {
    const tmp = fs.realpathSync.native(os.tmpdir());
    expect(isScriptedBrainAllowed({ JARBAS_TEST_BRAIN: 'scripted' }, `${tmp}2`)).toBe(false);
    expect(isScriptedBrainAllowed({ JARBAS_TEST_BRAIN: 'scripted' }, path.join(`${tmp}2`, 'data'))).toBe(false);
  });

  it('refuses a junction/symlink inside the temp dir that points elsewhere, and anything under it', () => {
    const link = path.join(tmpBase(), 'escape');
    fs.symlinkSync(outsideTmp(), link, 'junction');
    expect(isScriptedBrainAllowed({ JARBAS_TEST_BRAIN: 'scripted' }, link)).toBe(false);
    // not existing yet: resolved through the junction, never by string
    expect(isScriptedBrainAllowed({ JARBAS_TEST_BRAIN: 'scripted' }, path.join(link, 'jarbas-data'))).toBe(false);
  });
});

describe('isScriptedBrainAllowed: never near real user data (security review)', () => {
  const on = { JARBAS_TEST_BRAIN: 'scripted' };

  it('refuses a data dir that is, is inside, or contains the default Jarbas data dir (even inside the temp dir)', () => {
    const base = tmpBase();
    const real = path.join(base, 'Roaming', 'Jarbas');
    fs.mkdirSync(real, { recursive: true });
    const dirs = { defaultDataDir: real };
    expect(isScriptedBrainAllowed(on, real, dirs)).toBe(false);
    expect(isScriptedBrainAllowed(on, path.join(real, 'sub'), dirs)).toBe(false);
    expect(isScriptedBrainAllowed(on, path.join(base, 'Roaming'), dirs)).toBe(false);
    expect(isScriptedBrainAllowed(on, path.join(base, 'other'), dirs)).toBe(true);
  });

  it('the default data dir comes from the platform with this env (APPDATA / XDG_DATA_HOME inside the temp dir)', () => {
    if (process.platform === 'darwin') return; // macOS: the default data dir depends only on the home dir
    const base = tmpBase();
    const env = { ...on, APPDATA: base, XDG_DATA_HOME: base };
    const def = process.platform === 'win32' ? path.join(base, 'Jarbas') : path.join(base, 'jarbas');
    expect(isScriptedBrainAllowed(env, def)).toBe(false);
    expect(isScriptedBrainAllowed(env, path.join(base, 'elsewhere'))).toBe(true);
  });

  it('refuses everything when the temp dir is the home dir or one of its ancestors (TEMP/TMPDIR override)', () => {
    const base = tmpBase();
    const home = path.join(base, 'home');
    fs.mkdirSync(home);
    const data = path.join(home, 'data');
    expect(isScriptedBrainAllowed(on, data, { tmpDir: base, homeDir: home })).toBe(false);
    expect(isScriptedBrainAllowed(on, data, { tmpDir: home, homeDir: home })).toBe(false);
    // the usual layout (temp dir below the home dir, e.g. %LOCALAPPDATA%\Temp) is fine
    expect(isScriptedBrainAllowed(on, path.join(home, 'Temp', 'data'), { tmpDir: path.join(home, 'Temp'), homeDir: home })).toBe(true);
  });
});

describe('selectBrainSetup (the CLI choice)', () => {
  const real: BrainSetup = { unavailable: 'real' };
  const pick = (env: NodeJS.ProcessEnv, dataDir: string) => {
    const logs: string[] = [];
    let realCalls = 0;
    const p = selectBrainSetup({
      env,
      dataDir,
      real: async () => {
        realCalls++;
        return real;
      },
      log: (msg) => void logs.push(msg),
    });
    return p.then((setup) => ({ setup, logs, realCalls }));
  };

  it('env unset: the real brain', async () => {
    const r = await pick({}, tmpBase());
    expect(r.setup).toBe(real);
    expect(r.realCalls).toBe(1);
    expect(r.logs).toEqual([]);
  });

  it('env set with a temporary data dir: the scripted brain, flagged test-only and logged', async () => {
    const r = await pick({ JARBAS_TEST_BRAIN: 'scripted' }, path.join(tmpBase(), 'data'));
    expect(r.realCalls).toBe(0);
    expect(r.setup).toMatchObject({ testOnly: 'scripted' });
    expect('createProvider' in r.setup).toBe(true);
    expect(r.logs.join('\n')).toMatch(/TEST ONLY: scripted brain enabled/);
  });

  it('env set with a non-temporary data dir: refused (brain unavailable, never scripted, never the real one)', async () => {
    const r = await pick({ JARBAS_TEST_BRAIN: 'scripted' }, path.join(outsideTmp(), 'jarbas-not-tmp'));
    expect(r.setup).toEqual({ unavailable: SCRIPTED_REFUSED });
    expect(r.realCalls).toBe(0);
    expect(r.logs.join('\n')).toMatch(/refused/);
  });

  it('env set with a data dir behind a junction leaving the temp dir: refused', async () => {
    const link = path.join(tmpBase(), 'escape');
    fs.symlinkSync(outsideTmp(), link, 'junction');
    const r = await pick({ JARBAS_TEST_BRAIN: 'scripted' }, path.join(link, 'jarbas-data'));
    expect(r.setup).toEqual({ unavailable: SCRIPTED_REFUSED });
    expect(r.realCalls).toBe(0);
  });
});

describe('the daemon with the scripted brain', () => {
  it('audits (and logs) that this run uses the test-only brain', async () => {
    const logs: string[] = [];
    const d = await startDaemon({
      dataDir: path.join(tmpBase(), 'data'),
      factories: { pty: new FakeAdapterFactory({ echo: true }) },
      brain: scriptedBrainSetup(),
      log: (msg) => void logs.push(msg),
    });
    try {
      const rows = d.audit.list(1000).filter((r) => r.action === 'test_brain_enabled');
      expect(rows.map((r) => [r.actor, JSON.parse(r.detail)])).toEqual([['system', { kind: 'scripted' }]]);
      expect(logs.some((l) => l.startsWith('TEST ONLY'))).toBe(true);
    } finally {
      await d.shutdown();
    }
  });

  it.each([
    ['liste as sessões', 'list_sessions', {}],
    ['retome: Landing page', 'retomar_sessao', { nome: 'Landing page' }],
    ['retome: Landing page | troque o título', 'retomar_sessao', { nome: 'Landing page', pedido: 'troque o título' }],
    ['retome o id: claude:0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d', 'retomar_sessao', { id: 'claude:0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d' }],
    ['renomeie: Landing page -> E-book', 'renomear_sessao', { nome: 'Landing page', novo_nome: 'E-book' }],
  ])('the scripted brain turns "%s" into %s', async (line, tool, args) => {
    const calls = vi.mocked(callMcpTool);
    calls.mockClear();
    const p = new ScriptedBrainProvider({ workDir: tmpBase(), mcpConfigPath: 'mcp.json', systemPrompt: '' });
    await p.start({});
    const done = new Promise<string>((resolve) => p.onEvent((e) => e.type === 'text' && resolve(e.text)));
    await p.say(`um texto qualquer\n${line}`);
    expect(await done).toBe('resposta da ferramenta');
    expect(calls).toHaveBeenCalledWith('mcp.json', tool, args);
    await p.stop();
  });

  it('documents the "no shell:" script', async () => {
    const src = (await import('node:fs')).readFileSync(new URL('../src/testing/scripted-brain.ts', import.meta.url), 'utf8');
    expect(src).toContain('"no shell: C @ pasta"');
  });
});
