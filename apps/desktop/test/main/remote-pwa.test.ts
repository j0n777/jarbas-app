import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiError, createApi } from '../../../mobile/src/api';
import { loadStatic } from '../../src/main/remote/static';
import { Pc, Phone, permissionCard, session, tick } from './remote-kit';

/* The phone app's own API client against the real gateway: a mismatch of paths, shapes or codes fails here. */
const made: Pc[] = [];
afterEach(async () => {
  for (const p of made.splice(0)) await p.done();
});

/** `fetch` as the phone's browser would run it: same origin, its own cookies. */
function browser(phone: Phone): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    const r = await phone.send(init.method!, url, init.body === undefined ? undefined : String(init.body));
    return new Response(r.text, { status: r.status });
  }) as typeof fetch;
}

const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => (e as ApiError).code);

describe('the phone app against the gateway', () => {
  it('pairs, logs in, reads, commands, approves and subscribes', async () => {
    const pc = new Pc();
    made.push(pc);
    pc.daemon.lists.list_sessions = [session()];
    pc.daemon.lists.list_permission_cards = [permissionCard(), permissionCard({ id: 'c2', number: 2 })];
    await pc.on();
    await tick();
    const phone = new Phone(pc);
    const api = createApi(browser(phone));
    const key = phone.key;

    expect(await code(api.me())).toBe('not_paired');
    const creation = await api.pairStart(await pc.code(), 'Celular da sala');
    expect(creation.challenge).toBeTruthy();
    const { check } = await api.pairFinish(key.register(creation.challenge) as never);
    expect(check).toMatch(/^\d{6}$/);
    expect(await api.pairStatus()).toEqual({ status: 'waiting', check });
    await pc.allow();
    expect((await api.pairStatus()).status).toBe('approved');

    expect(await code(api.me())).toBe('login');
    await api.loginFinish(key.assert((await api.loginStart()).challenge) as never);
    await api.me();
    expect((await api.state()).cards.map((c) => c.id)).toEqual(['c1', 'c2']);

    pc.daemon.lists.brain_say = { notice: 'no celular, a resposta é pelo botão do pedido' };
    await api.say('oi');
    expect((await api.state()).chat.at(-1)).toMatchObject({ from: 'jarbas', text: 'no celular, a resposta é pelo botão do pedido' });
    await api.stopBrain();
    await api.sendSession('s1', 'continue').catch((e) => expect((e as ApiError).code).toBe('pc_only'));
    await api.stopSession('s1');
    await api.addTask('comprar café');
    await api.deny('c2', 'permission');
    const approval = await api.approveStart('c1', 'permission');
    await api.approveFinish('c1', 'permission', key.assert(approval.challenge) as never);

    expect((await api.pushKey()).key).toBe('vapid-public');
    const endpoint = 'https://web.push.apple.com/abc';
    await api.pushSubscribe({ endpoint, keys: { p256dh: 'p'.repeat(87), auth: 'a'.repeat(22) } });
    await api.pushTest();
    await api.pushUnsubscribe(endpoint);
    await api.logout();
    expect(await code(api.state())).toBe('login');

    expect(pc.daemon.actions.map((a) => a.type)).toEqual(['brain_say', 'brain_stop', 'stop_session', 'create_task', 'answer_permission_card', 'answer_permission_card']);
    expect(pc.pushes.map((x) => x.payload)).toEqual(['{"kind":"test"}']);
  });

  const dist = path.join(import.meta.dirname, '../../../mobile/dist');
  // needs `pnpm --filter @jarbas/mobile build` first
  it.skipIf(!existsSync(path.join(dist, 'index.html')))('serves every file of the real build, the service worker never cached', () => {
    const files = loadStatic(dist);
    const built = (readdirSync(dist, { recursive: true, withFileTypes: true }) as import('node:fs').Dirent[]).filter((e) => e.isFile()).map((e) => `/${path.relative(dist, path.join(e.parentPath, e.name)).replaceAll('\\', '/')}`);
    expect(built.filter((f) => !files.has(f))).toEqual([]);
    for (const f of ['/', '/sw.js', '/manifest.webmanifest']) expect(files.get(f)?.cache).toBe('no-cache');
  });
});
