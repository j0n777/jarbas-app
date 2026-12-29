import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { realAccountProbe } from '../src/accounts';
import { accountsModeFor, externalHomeFor } from '../src/testing/test-gate';
import { ScriptedBrainProvider } from '../src/testing/scripted-brain';
import { bootDaemon, cleanup, line, uuid } from './helpers/external-world';

/*
 * Item 0 — the proofs that no credential, no message content and no real home ever reach the data dir, the index, the
 * log or the audit. The probes here are fed outputs full of secrets; the fake home holds credential files and a session
 * whose text holds a token.
 */
afterEach(async () => {
  vi.restoreAllMocks();
  await cleanup();
});

const SECRETS = ['sk-ant-SEGREDO-TOKEN', 'alguem@exemplo.com', 'refresh_token_VALOR', 'RESPOSTA-SECRETA'];
const walkFiles = (dir: string): string[] =>
  fs
    .readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name));
const brain = { createProvider: (cfg: ConstructorParameters<typeof ScriptedBrainProvider>[0]) => new ScriptedBrainProvider(cfg) };

type Boot = Awaited<ReturnType<typeof bootDaemon>>;
async function until(cond: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timeout: ${what}`);
}
const indexed = async (t: Boot, n = 1) => until(async () => ((await t.ctl.request({ type: 'get_external_index' })) as { total: number }).total >= n, 'index');

/** A status tool that prints secrets, a home with credential files and a session whose content holds a secret. */
async function bootWithSecrets() {
  const log = vi.fn();
  const probe = realAccountProbe({
    resolve: async (n) => `C:\\bin\\${n}.exe`,
    run: async (_f, args) => ({ code: 0, stdout: args[0] === '--version' ? 'tool 1.2.3' : '{"loggedIn":true,"email":"alguem@exemplo.com","token":"sk-ant-SEGREDO-TOKEN"}' }),
    log,
  });
  const t = await bootDaemon({ accounts: { probe, launcher: { launch: async () => {} } }, brain });
  fs.mkdirSync(path.join(t.home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(t.home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-SEGREDO-TOKEN', refreshToken: 'refresh_token_VALOR' } }));
  fs.mkdirSync(path.join(t.home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(t.home, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-ant-SEGREDO-TOKEN' }));
  const folder = path.join(t.base, 'landing');
  const file = t.add(1, folder, 'Landing page');
  fs.appendFileSync(file, line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'RESPOSTA-SECRETA sk-ant-SEGREDO-TOKEN refresh_token_VALOR' }] } }));
  return { ...t, folder, log };
}

describe('Item 0 — no credential, no message content, no real home', () => {
  it('after the whole flow no file in the data dir holds a token, an e-mail, a refresh token or message content', async () => {
    const t = await bootWithSecrets();
    await t.ctl.request({ type: 'get_accounts', refresh: true });
    await t.ctl.request({ type: 'open_account_login', provider: 'claude' }).catch(() => {});
    await t.ctl.request({ type: 'set_external_index', mode: 'all' });
    await indexed(t);
    await t.ctl.request({ type: 'list_external_sessions', provider: 'claude' });
    await t.ctl.request({ type: 'rename_external_session', provider: 'claude', externalId: uuid(1), name: 'E-book' });
    await t.ctl.request({ type: 'brain_say', text: 'liste as sessões' });
    await t.ctl.waitFor((m) => m.type === 'brain_message' && m.final, 30_000);
    await t.d.shutdown();
    for (const file of walkFiles(t.data)) {
      const bytes = fs.readFileSync(file).toString('latin1');
      for (const s of SECRETS) expect(bytes.includes(s), `${path.relative(t.data, file)} holds ${s}`).toBe(false);
    }
    // nothing the probes saw reached the log either
    expect(JSON.stringify(t.log.mock.calls)).not.toMatch(/SEGREDO|exemplo\.com/);
    // and the tool files of the fake home were not changed
    expect(JSON.parse(fs.readFileSync(path.join(t.home, '.codex', 'auth.json'), 'utf8')).OPENAI_API_KEY).toBe('sk-ant-SEGREDO-TOKEN');
  });

  it('a status output with an e-mail never appears in what get_accounts answers, nor in an error', async () => {
    const t = await bootWithSecrets();
    const state = JSON.stringify(await t.ctl.request({ type: 'get_accounts', refresh: true }));
    for (const s of ['alguem@exemplo.com', 'sk-ant-SEGREDO-TOKEN']) expect(state.includes(s)).toBe(false);
    expect(state).toContain('"state":"logged_in"');
    const failing = realAccountProbe({
      resolve: async (n) => `C:\\bin\\${n}.exe`,
      run: async () => {
        throw new Error('falhou com alguem@exemplo.com e sk-ant-SEGREDO-TOKEN');
      },
      log: t.log,
    });
    expect(JSON.stringify(await failing('claude'))).not.toMatch(/SEGREDO|exemplo/);
    expect(JSON.stringify(t.log.mock.calls)).not.toMatch(/SEGREDO|exemplo/);
  });

  it('the index never reads a credential file: only session files under the known layouts are opened', async () => {
    const t = await bootWithSecrets();
    const opened: string[] = [];
    const real = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      opened.push(String(p));
      return (real as (...a: unknown[]) => Promise<fs.promises.FileHandle>)(p, ...rest);
    }) as never);
    await t.ctl.request({ type: 'set_external_index', mode: 'all' });
    await indexed(t);
    expect(opened.length).toBeGreaterThan(0);
    for (const p of opened) expect(p, p).not.toMatch(/\.credentials\.json|auth\.json/);
    for (const p of opened.filter((x) => x.startsWith(t.home))) expect(p).toMatch(/\.jsonl$/);
  });

  it('a temporary data dir without an accepted test home gets no home at all, and never the fake/real accounts probes', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-gate-'));
    try {
      const realHome = os.homedir();
      expect(externalHomeFor({}, dataDir)).toBeUndefined();
      // JARBAS_TEST_HOME pointing at the real home, or outside the temp dir, is not accepted
      expect(externalHomeFor({ JARBAS_TEST_HOME: realHome }, dataDir)).toBeUndefined();
      expect(externalHomeFor({ JARBAS_TEST_HOME: path.join(realHome, 'x') }, dataDir)).toBeUndefined();
      expect(accountsModeFor({}, dataDir)).toEqual({ kind: 'none' });
      expect(accountsModeFor({ JARBAS_TEST_ACCOUNTS: 'fake' }, dataDir)).toEqual({ kind: 'none' });
      expect(accountsModeFor({ JARBAS_TEST_ACCOUNTS: 'fake', JARBAS_TEST_HOME: realHome }, dataDir)).toEqual({ kind: 'none' });
      // a test home inside the temp dir is accepted, and the fake file is under it
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-gate-home-'));
      try {
        const mode = accountsModeFor({ JARBAS_TEST_ACCOUNTS: 'fake', JARBAS_TEST_HOME: home }, dataDir);
        expect(mode.kind).toBe('fake');
        if (mode.kind === 'fake') expect(mode.file.startsWith(fs.realpathSync(home))).toBe(true);
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('with no home to scan (a temporary data dir without a test home) the daemon touches nothing of the real home (accounts, index, listing)', async () => {
    const realHome = os.homedir().toLowerCase();
    const tmp = os.tmpdir().toLowerCase();
    const touched: string[] = [];
    const wrap = (k: 'lstat' | 'readdir' | 'open' | 'stat') => {
      const real = fs.promises[k].bind(fs.promises) as (...a: unknown[]) => Promise<unknown>;
      vi.spyOn(fs.promises, k).mockImplementation(((p: unknown, ...rest: unknown[]) => {
        touched.push(String(p));
        return real(p, ...rest);
      }) as never);
    };
    (['lstat', 'readdir', 'open', 'stat'] as const).forEach(wrap);
    for (const k of ['lstatSync', 'statSync', 'readdirSync', 'openSync', 'readFileSync'] as const) {
      const real = fs[k].bind(fs) as (...a: unknown[]) => unknown;
      vi.spyOn(fs, k).mockImplementation(((p: unknown, ...rest: unknown[]) => {
        touched.push(String(p));
        return real(p, ...rest);
      }) as never);
    }
    const t = await bootDaemon({ external: { homeDir: undefined, resumable: { claude: true, codex: true } }, accounts: { probe: async (provider) => ({ provider, state: 'unknown' }), launcher: { launch: async () => {} } } });
    await t.ctl.request({ type: 'set_external_index', mode: 'all' });
    await t.ctl.request({ type: 'get_accounts', refresh: true });
    await t.ctl.request({ type: 'list_external_sessions' });
    await t.ctl.request({ type: 'get_external_index' });
    const real = touched.filter((p) => {
      const low = p.toLowerCase();
      return low.startsWith(realHome) && !low.startsWith(tmp);
    });
    expect(real).toEqual([]);
  });

  it('titles are cleaned at the source: ANSI, bidi and zero-width never reach the index', async () => {
    const t = await bootDaemon();
    t.add(1, path.join(t.base, 'a'), 'Ola\u001b[2J\u202E\u200B mundo');
    await t.ctl.request({ type: 'set_external_index', mode: 'all' });
    await indexed(t);
    const [row] = (await t.ctl.request({ type: 'list_external_sessions', provider: 'claude' })) as { title: string }[];
    expect(row!.title).toBe('Ola mundo');
  });

  it('the audit of the whole flow holds codes and counts only', async () => {
    const t = await bootWithSecrets();
    await t.ctl.request({ type: 'get_accounts', refresh: true });
    await t.ctl.request({ type: 'open_account_login', provider: 'codex' }).catch(() => {});
    await t.ctl.request({ type: 'set_external_index', mode: 'all' });
    await indexed(t);
    await t.ctl.request({ type: 'rename_external_session', provider: 'claude', externalId: uuid(1), name: 'E-book' });
    const audit = JSON.stringify(t.d.audit.list(5000));
    for (const forbidden of ['Landing page', 'E-book', t.folder, uuid(1), 'sk-ant', 'alguem@exemplo.com']) expect(audit.includes(forbidden), forbidden).toBe(false);
    expect(t.auditOf('external_index_mode')).toEqual([{ mode: 'all', folders: 0 }]);
    expect(t.auditOf('rename_external')).toEqual([{ provider: 'claude', chars: 6 }]);
  });

  it('every new message is control-only: a read client gets nothing from any of them', async () => {
    const t = await bootWithSecrets();
    const r = await t.read();
    for (const req of [
      { type: 'get_accounts' },
      { type: 'open_account_login', provider: 'codex' },
      { type: 'get_external_index' },
      { type: 'set_external_index', mode: 'all' },
      { type: 'rename_session', sessionId: 's', title: 'x' },
      { type: 'rename_external_session', provider: 'claude', externalId: uuid(1), name: 'x' },
    ] as const)
      await expect(r.request(req), req.type).rejects.toThrow();
    expect(((await t.ctl.request({ type: 'get_external_index' })) as { mode: string }).mode).toBe('off');
  });
});
