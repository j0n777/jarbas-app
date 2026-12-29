import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import { ClientMessage, DEFAULT_VAULT_SETTINGS, type VaultStatus } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import { callMcpTool } from '../src/testing/mcp-call';
import { connect, type TestClient } from './helpers/client';
import { FakeBrain } from './helpers/fake-brain';

const dirs: string[] = [];
const daemons: RunningDaemon[] = [];
const clients: TestClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const d of daemons.splice(0)) await d.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmpBase(): string {
  const root = process.platform === 'win32' && fs.existsSync('E:\\') ? 'E:\\jarbas-test-tmp' : os.tmpdir();
  fs.mkdirSync(root, { recursive: true });
  const d = fs.mkdtempSync(path.join(root, 'vault-settings-'));
  dirs.push(d);
  return d;
}

async function bootAt(base: string) {
  const dataDir = path.join(base, 'data');
  const d = await startDaemon({
    dataDir,
    factories: { pty: new FakeAdapterFactory({ echo: true }) },
    brain: { createProvider: (cfg) => new FakeBrain(cfg) },
    closingTurnTimeoutMs: 3000,
  });
  daemons.push(d);
  const ctl = await connect(d.port, d.controlToken);
  clients.push(ctl);
  return { d, ctl, dataDir };
}

describe('vault settings over the control route', () => {
  it('starts with no vault (the automatic memory on by default), and persists across a daemon restart', async () => {
    const base = tmpBase();
    const vaultRoot = path.join(base, 'vault');
    fs.mkdirSync(vaultRoot);
    fs.writeFileSync(path.join(vaultRoot, 'a.md'), '# Nota\ncorpo');
    const first = await bootAt(base);
    expect(await first.ctl.request({ type: 'get_vault_settings' })).toEqual(DEFAULT_VAULT_SETTINGS);
    expect(((await first.ctl.request({ type: 'vault_status' })) as VaultStatus).state).toBe('sem_vault');
    const saved = (await first.ctl.request({ type: 'set_vault_settings', settings: { folder: vaultRoot, scope: 'jarbas', exclude: ['Privado'], reflexao: { maxPorDia: 3 } } })) as typeof DEFAULT_VAULT_SETTINGS;
    expect(saved.folder).toBe(fs.realpathSync(vaultRoot));
    expect(saved).toMatchObject({ scope: 'jarbas', exclude: ['Privado'], memoriaAuto: 'automatica', reflexao: { maxPorDia: 3, ligada: true } });
    clients.splice(0).forEach((c) => c.close());
    await daemons.pop()!.shutdown();
    const second = await bootAt(base);
    expect(await second.ctl.request({ type: 'get_vault_settings' })).toEqual(saved);
    // the scan and the map ran in the background on start
    await second.d.vaultService.start();
    expect(fs.existsSync(path.join(vaultRoot, 'Jarbas', 'JARBAS.md'))).toBe(true);
  });

  it('a refused folder keeps the previous settings and audits only the code', async () => {
    const base = tmpBase();
    const good = path.join(base, 'vault');
    fs.mkdirSync(good);
    const { d, ctl, dataDir } = await bootAt(base);
    const before = (await ctl.request({ type: 'set_vault_settings', settings: { folder: good, scope: 'jarbas' } })) as { folder: string };
    for (const folder of [dataDir, path.join(base, 'nao-existe'), path.parse(base).root, 'relativo\\x', '\\\\server\\share\\x']) {
      await expect(ctl.request({ type: 'set_vault_settings', settings: { folder, scope: 'vault' } })).rejects.toThrow();
    }
    expect(await ctl.request({ type: 'get_vault_settings' })).toMatchObject({ folder: before.folder, scope: 'jarbas' });
    const refused = d.audit.list(500).filter((e) => e.action === 'vault_refused');
    expect(refused.length).toBeGreaterThanOrEqual(4);
    const dump = JSON.stringify(refused);
    expect(dump).not.toContain('nao-existe');
    expect(dump).not.toContain('server');
  });

  it('reflexao.modelo only takes a BrainModel alias: an unknown one is refused (schema and service), the default is haiku', async () => {
    const { ctl, d } = await bootAt(tmpBase());
    expect(DEFAULT_VAULT_SETTINGS.reflexao.modelo).toBe('haiku');
    expect(ClientMessage.safeParse({ type: 'set_vault_settings', reqId: 'r', settings: { reflexao: { modelo: 'gpt-9' } } }).success).toBe(false);
    expect(ClientMessage.safeParse({ type: 'set_vault_settings', reqId: 'r', settings: { reflexao: { modelo: 'opus' } } }).success).toBe(true);
    await expect(ctl.request({ type: 'set_vault_settings', settings: { reflexao: { modelo: 'gpt-9' } } } as never)).rejects.toThrow();
    expect(() => d.vaultService.setSettings({ reflexao: { modelo: 'gpt-9' as never } })).toThrow(/inválidas/);
    expect(await ctl.request({ type: 'get_vault_settings' })).toMatchObject({ reflexao: { modelo: 'haiku' } });
    await ctl.request({ type: 'set_vault_settings', settings: { reflexao: { modelo: 'sonnet' } } });
    expect(await ctl.request({ type: 'get_vault_settings' })).toMatchObject({ reflexao: { modelo: 'sonnet' } });
  });

  it('the automatic memory is a plain switch: on by default, turned off and on again with no acknowledgement, and a stale acknowledgeAuto is refused by the schema', async () => {
    const { ctl } = await bootAt(tmpBase());
    expect(await ctl.request({ type: 'get_vault_settings' })).toMatchObject({ memoriaAuto: 'automatica' });
    await ctl.request({ type: 'set_vault_settings', settings: { memoriaAuto: 'off' } });
    expect(await ctl.request({ type: 'get_vault_settings' })).toMatchObject({ memoriaAuto: 'off' });
    await ctl.request({ type: 'set_vault_settings', settings: { memoriaAuto: 'automatica' } });
    expect(await ctl.request({ type: 'get_vault_settings' })).toMatchObject({ memoriaAuto: 'automatica' });
    await expect(ctl.request({ type: 'set_vault_settings', settings: { memoriaAuto: 'automatica', acknowledgeAuto: true } } as never)).rejects.toThrow();
  });

  it('settings stored by an older version: baixo_risco reads as automatica, and an old default `off` is switched on once (a later off sticks)', async () => {
    const base = tmpBase();
    const first = await bootAt(base);
    await first.ctl.request({ type: 'get_vault_settings' });
    clients.splice(0).forEach((c) => c.close());
    await daemons.pop()!.shutdown();
    // simulate the previous version's file: the setting `off` (its default) and no marker of the new default
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(base, 'data', 'jarbas.db'));
    const row = db.prepare("SELECT value FROM kv WHERE key = 'vault_settings'").get() as { value: string } | undefined;
    const old = { ...(row ? JSON.parse(row.value) : DEFAULT_VAULT_SETTINGS), memoriaAuto: 'off' };
    db.prepare("INSERT INTO kv (key, value) VALUES ('vault_settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(old));
    db.prepare("DELETE FROM kv WHERE key = 'memoria_auto_default_v1'").run();
    db.close();
    const second = await bootAt(base);
    expect(await second.ctl.request({ type: 'get_vault_settings' })).toMatchObject({ memoriaAuto: 'automatica' });
    // the user turns it off: restarts keep it off
    await second.ctl.request({ type: 'set_vault_settings', settings: { memoriaAuto: 'off' } });
    clients.splice(0).forEach((c) => c.close());
    await daemons.pop()!.shutdown();
    const third = await bootAt(base);
    expect(await third.ctl.request({ type: 'get_vault_settings' })).toMatchObject({ memoriaAuto: 'off' });
  });

  it('a read client can neither read nor change the settings; control clients get vault_update pushes, readers do not', async () => {
    const { d, ctl } = await bootAt(tmpBase());
    const reader = await connect(d.port, d.readToken);
    clients.push(reader);
    for (const req of [{ type: 'get_vault_settings' }, { type: 'vault_status' }, { type: 'set_vault_settings', settings: { scope: 'jarbas' } }] as const) {
      await expect(reader.request(req)).rejects.toThrow();
    }
    await ctl.request({ type: 'set_vault_settings', settings: { scope: 'jarbas' } });
    await ctl.waitFor((m) => m.type === 'vault_update');
    await new Promise((r) => setTimeout(r, 50));
    expect(reader.messages.some((m) => m.type === 'vault_update')).toBe(false);
  });

  it('nothing the brain, a voice or a routine can send carries a vault setting', () => {
    // brain_say has no field for it (an extra key is dropped by the parse), and the vault messages are not brain tools
    const say = ClientMessage.safeParse({ type: 'brain_say', reqId: 'r', text: 'oi', origin: 'routine', memoriaAuto: 'automatica' });
    expect(say.success).toBe(true);
    expect(JSON.stringify(say.data)).not.toContain('memoriaAuto');
    const set = ClientMessage.safeParse({ type: 'set_vault_settings', reqId: 'r', settings: { memoriaAuto: 'automatica', origin: 'voice' } });
    expect(set.success).toBe(false);
  });

  it('a vault folder that disappears: status pasta_ausente, tools answer indisponível, nothing breaks', async () => {
    const base = tmpBase();
    const root = path.join(base, 'vault');
    fs.mkdirSync(root);
    const { ctl, dataDir } = await bootAt(base);
    await ctl.request({ type: 'set_vault_settings', settings: { folder: root } });
    expect(((await ctl.request({ type: 'vault_status' })) as VaultStatus).state).toBe('ok');
    await ctl.request({ type: 'brain_say', text: 'oi' }); // starts the brain, which writes its mcp.json
    fs.rmSync(root, { recursive: true, force: true });
    expect(((await ctl.request({ type: 'vault_status' })) as VaultStatus).state).toBe('pasta_ausente');
    const r = await callMcpTool(path.join(dataDir, 'brain', 'mcp.json'), 'buscar_nota', { consulta: 'x' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('vault indisponível');
    // it comes back when the folder does
    fs.mkdirSync(root);
    expect(((await ctl.request({ type: 'vault_status' })) as VaultStatus).state).toBe('ok');
  });

  it('vault_refresh_map answers the status and writes the map', async () => {
    const base = tmpBase();
    const root = path.join(base, 'vault');
    fs.mkdirSync(root);
    const { ctl } = await bootAt(base);
    await ctl.request({ type: 'set_vault_settings', settings: { folder: root } });
    const st = (await ctl.request({ type: 'vault_refresh_map' })) as VaultStatus;
    expect(st.state).toBe('ok');
    expect(st.mapChars).toBeGreaterThan(0);
    expect(st.mapChars).toBeLessThanOrEqual(6000);
  });
});
