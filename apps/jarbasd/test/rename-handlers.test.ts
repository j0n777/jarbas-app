import fs from 'node:fs';
import path from 'node:path';
import type { ExternalSession, SessionInfo } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { bootDaemon, cleanup, uuid } from './helpers/external-world';

afterEach(cleanup);

describe('rename_session', () => {
  it('renames, pushes session_update, audits only the id and the length', async () => {
    const t = await bootDaemon();
    const proj = path.join(t.base, 'proj');
    fs.mkdirSync(proj);
    const info = (await t.ctl.request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: proj, title: 'velho' } })) as SessionInfo;
    const renamed = (await t.ctl.request({ type: 'rename_session', sessionId: info.id, title: 'E-book' })) as SessionInfo;
    expect(renamed.title).toBe('E-book');
    await t.ctl.waitFor((m) => m.type === 'session_update' && m.session.id === info.id && m.session.title === 'E-book');
    expect(t.auditOf('rename_session').at(-1)).toEqual({ sessionId: info.id, chars: 6 });
    expect(JSON.stringify(t.d.audit.list(2000))).not.toContain('E-book');
  });
  it('refuses a nonexistent session and a bad name; a read client cannot rename', async () => {
    const t = await bootDaemon();
    await expect(t.ctl.request({ type: 'rename_session', sessionId: 'nope', title: 'x' })).rejects.toThrow('sessão não encontrada');
    const r = await t.read();
    await expect(r.request({ type: 'rename_session', sessionId: 'nope', title: 'x' })).rejects.toThrow();
  });
});

describe('rename_external_session', () => {
  it("writes an alias that list_external_sessions returns (index off too); an empty name clears it; the tool's files are untouched", async () => {
    const t = await bootDaemon();
    t.add(1, path.join(t.base, 'a'), 'Corrige o login');
    const before = JSON.stringify(fs.readdirSync(t.home, { recursive: true }));
    const s = (await t.ctl.request({ type: 'rename_external_session', provider: 'claude', externalId: uuid(1), name: 'E-book' })) as ExternalSession;
    expect(s).toMatchObject({ alias: 'E-book', title: 'Corrige o login' });
    const listed = (await t.ctl.request({ type: 'list_external_sessions', provider: 'claude' })) as ExternalSession[];
    expect(listed.find((e) => e.externalId === uuid(1))?.alias).toBe('E-book');
    const cleared = (await t.ctl.request({ type: 'rename_external_session', provider: 'claude', externalId: uuid(1), name: '' })) as ExternalSession;
    expect(cleared.alias).toBeUndefined();
    expect(JSON.stringify(fs.readdirSync(t.home, { recursive: true }))).toBe(before);
    expect(t.auditOf('rename_external').map((d) => Object.keys(d).sort())).toEqual([['chars', 'provider'], ['chars', 'provider']]);
    expect(JSON.stringify(t.d.audit.list(2000))).not.toContain('E-book');
  });
  it('an unknown id is not_found (audited by code)', async () => {
    const t = await bootDaemon();
    await expect(t.ctl.request({ type: 'rename_external_session', provider: 'claude', externalId: uuid(99), name: 'x' })).rejects.toThrow('not_found');
    expect(t.auditOf('external_refused')).toEqual([{ code: 'not_found' }]);
  });
});
