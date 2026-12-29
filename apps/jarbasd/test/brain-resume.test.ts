import fs from 'node:fs';
import path from 'node:path';
import type { ServerMessage } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBrainProvider } from '../src/testing/scripted-brain';
import type { TestClient } from './helpers/client';
import { bootDaemon, cleanup, uuid } from './helpers/external-world';

afterEach(cleanup);

const brain = { createProvider: (cfg: ConstructorParameters<typeof ScriptedBrainProvider>[0]) => new ScriptedBrainProvider(cfg) };
const finalText = (c: TestClient, pred: (t: string) => boolean) =>
  c.waitFor((m) => m.type === 'brain_message' && m.final && pred(m.text), 30_000) as Promise<Extract<ServerMessage, { type: 'brain_message' }>>;
async function until(cond: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timeout: ${what}`);
}
/** A daemon with the brain, the index on ("all") and `n` indexed sessions. */
async function boot(sessions: { n: number; folder: string; prompt: string }[]) {
  // the fake adapter takes the request on the resume command line, like the claude preset
  const t = await bootDaemon({ brain }, undefined, { deliversInitialPrompt: true });
  for (const s of sessions) t.add(s.n, path.join(t.base, s.folder), s.prompt);
  await t.ctl.request({ type: 'set_external_index', mode: 'all' });
  await until(async () => ((await t.ctl.request({ type: 'get_external_index' })) as { total: number }).total >= sessions.length, 'index');
  return t;
}
const projects = async (t: Awaited<ReturnType<typeof boot>>) => (await t.ctl.request({ type: 'list_projects' })) as { displayRoot: string; root: string }[];
const request = (t: Awaited<ReturnType<typeof boot>>) => t.ctl.waitFor((m) => m.type === 'brain_request', 30_000) as Promise<Extract<ServerMessage, { type: 'brain_request' }>>;

describe('the brain resumes sessions by name (Item 0 §4; real MCP, scripted brain)', () => {
  it('"perguntar": a resume_session card with the name; "confirmo N" resumes, registers the folder at "perguntar", audits codes only', async () => {
    const t = await boot([{ n: 1, folder: 'landing', prompt: 'Landing page — prova' }]);
    await t.ctl.request({ type: 'set_autonomy', projectRoot: null, level: 'perguntar' });
    await t.ctl.request({ type: 'brain_say', text: 'retome: landing page' });
    const m = await request(t);
    expect(m.request).toMatchObject({ action: 'resume_session' });
    expect(m.request.sessionId).toBeUndefined();
    expect(m.request.summary).toContain('Landing page — prova');
    expect(m.request.summary).toContain(path.join(t.base, 'landing'));
    expect(t.factory.created).toEqual([]); // nothing before the answer
    expect(await projects(t)).toEqual([]);
    await t.ctl.request({ type: 'brain_say', text: `confirmo ${m.request.number}` });
    await finalText(t.ctl, (x) => x.startsWith('sessão retomada: id '));
    expect(t.factory.last().resumedWith).toBe(uuid(1));
    const ps = await projects(t);
    expect(ps.map((p) => path.resolve(p.displayRoot))).toEqual([path.join(t.base, 'landing')]);
    const level = (await t.ctl.request({ type: 'get_autonomy' })) as { projects: Record<string, string> };
    expect(Object.values(level.projects)).toEqual(['perguntar']); // explicit: a folder outside every project starts capped
    expect(t.auditOf('register_project').at(-1)).toMatchObject({ via: 'resume' });
    expect(t.auditOf('session_resumed')).toEqual([{ provider: 'claude', via: 'brain' }]);
    expect(t.auditOf('spawn_session').at(-1)).toMatchObject({ imported: true });
    expect(t.auditOf('brain_autonomy_allowed')).toEqual([]);
    expect(JSON.stringify(t.d.audit.list(2000).filter((e) => e.action !== 'register_project'))).not.toContain('Landing page');
  });

  it('"recuso N" resumes nothing and registers nothing', async () => {
    const t = await boot([{ n: 1, folder: 'landing', prompt: 'Landing page' }]);
    await t.ctl.request({ type: 'set_autonomy', projectRoot: null, level: 'perguntar' });
    await t.ctl.request({ type: 'brain_say', text: 'retome: landing page' });
    const m = await request(t);
    await t.ctl.request({ type: 'brain_say', text: `recuso ${m.request.number}` });
    await finalText(t.ctl, (x) => x.includes('recusou'));
    expect(t.factory.created).toEqual([]);
    expect(await projects(t)).toEqual([]);
  });

  it('a spoken "confirmo N" confirms a plain request (via: voice)', async () => {
    const t = await boot([{ n: 1, folder: 'landing', prompt: 'Landing page' }]);
    await t.ctl.request({ type: 'set_autonomy', projectRoot: null, level: 'perguntar' });
    await t.ctl.request({ type: 'brain_say', text: 'retome: landing page' });
    const m = await request(t);
    await t.ctl.request({ type: 'brain_say', text: `confirmo ${m.request.number}`, origin: 'voice' });
    await finalText(t.ctl, (x) => x.startsWith('sessão retomada: id '));
    expect(t.auditOf('typed_confirmation').at(-1)).toMatchObject({ origin: 'voice', applied: true });
  });

  it('global "automatico", a folder outside every project: no card (the brain judged it), the folder registered capped at "perguntar"', async () => {
    const t = await boot([{ n: 1, folder: 'landing', prompt: 'Landing page' }]);
    await t.ctl.request({ type: 'set_autonomy', projectRoot: null, level: 'automatico', acknowledgeRisk: false });
    await t.ctl.request({ type: 'brain_say', text: 'retome: landing page' });
    await finalText(t.ctl, (x) => x.startsWith('sessão retomada: id '));
    expect(t.ctl.messages.some((x) => x.type === 'brain_request')).toBe(false);
    expect(t.auditOf('brain_autonomy_allowed').at(-1)).toMatchObject({ tool: 'retomar_sessao', rule: 'autonomy:automatico' });
    const level = (await t.ctl.request({ type: 'get_autonomy' })) as { projects: Record<string, string> };
    expect(Object.values(level.projects)).toEqual(['perguntar']); // the resumed session's own tools still ask
  });

  it('"automatico" on a registered project: no card, an audited grant, the session runs', async () => {
    const t = await boot([{ n: 1, folder: 'landing', prompt: 'Landing page' }]);
    const folder = path.join(t.base, 'landing');
    const p = (await t.ctl.request({ type: 'register_project', root: folder, name: 'landing' })) as { root: string };
    await t.ctl.request({ type: 'set_autonomy', projectRoot: p.root, level: 'automatico', acknowledgeRisk: false });
    await t.ctl.request({ type: 'brain_say', text: 'retome: landing page' });
    await finalText(t.ctl, (x) => x.startsWith('sessão retomada: id '));
    expect(t.ctl.messages.some((x) => x.type === 'brain_request')).toBe(false);
    expect(t.auditOf('brain_autonomy_allowed').at(-1)).toMatchObject({ tool: 'retomar_sessao', rule: 'autonomy:automatico', provider: 'claude' });
  });

  it('a session touched in the last 2 minutes is refused as open in another terminal; nothing is asked', async () => {
    const t = await boot([{ n: 1, folder: 'landing', prompt: 'Landing page' }]);
    const file = fs.readdirSync(t.home, { recursive: true }).map(String).find((f) => f.endsWith(`${uuid(1)}.jsonl`))!;
    const now = Math.floor(Date.now() / 1000);
    fs.utimesSync(path.join(t.home, file), now, now);
    await t.ctl.request({ type: 'brain_say', text: 'retome: landing page' });
    await finalText(t.ctl, (x) => x.includes('outro terminal'));
    expect(t.ctl.messages.some((x) => x.type === 'brain_request')).toBe(false);
    expect(t.factory.created).toEqual([]);
  });

  it('a session already open in Jarbas (imported by the UI) is pointed at, not resumed twice', async () => {
    const t = await boot([{ n: 1, folder: 'landing', prompt: 'Landing page' }]);
    const info = (await t.ctl.request({ type: 'import_session', provider: 'claude', externalId: uuid(1) })) as { id: string };
    await t.ctl.request({ type: 'brain_say', text: 'retome: landing page' });
    const out = await finalText(t.ctl, (x) => x.includes('já está aberta no Jarbas'));
    expect(out.text).toContain(info.id);
    expect(t.factory.created).toHaveLength(1);
  });

  it('two sessions with the same name: the brain gets the list and must ask; no card, no session', async () => {
    const t = await boot([{ n: 1, folder: 'prova', prompt: 'Landing page' }, { n: 2, folder: 'site', prompt: 'Landing page' }]);
    await t.ctl.request({ type: 'brain_say', text: 'retome: landing page' });
    const out = await finalText(t.ctl, (x) => x.includes('pergunte ao usuário qual'));
    expect(out.text).toContain(path.join(t.base, 'prova'));
    expect(out.text).toContain(path.join(t.base, 'site'));
    expect(t.ctl.messages.some((x) => x.type === 'brain_request')).toBe(false);
    expect(t.factory.created).toEqual([]);
  });

  it('a claude request travels with the resume (initial prompt, audited as via:launch), never typed afterwards', async () => {
    const t = await boot([{ n: 1, folder: 'landing', prompt: 'Landing page' }]);
    const folder = path.join(t.base, 'landing');
    const p = (await t.ctl.request({ type: 'register_project', root: folder, name: 'landing' })) as { root: string };
    await t.ctl.request({ type: 'set_autonomy', projectRoot: p.root, level: 'automatico', acknowledgeRisk: false });
    await t.ctl.request({ type: 'brain_say', text: 'retome: landing page | troque o título da página' });
    await finalText(t.ctl, (x) => x.startsWith('sessão retomada: id '));
    const input = t.auditOf('send_input').at(-1);
    expect(input).toMatchObject({ text: 'troque o título da página', via: 'launch' });
    expect(t.d.manager.list().at(-1)?.initialPrompt).toBe('troque o título da página');
  });

  it('a destructive request needs the click: "confirmo N" typed or spoken is refused, the card button resumes', async () => {
    const t = await boot([{ n: 1, folder: 'landing', prompt: 'Landing page' }]);
    const folder = path.join(t.base, 'landing');
    const p = (await t.ctl.request({ type: 'register_project', root: folder, name: 'landing' })) as { root: string };
    await t.ctl.request({ type: 'set_autonomy', projectRoot: p.root, level: 'automatico', acknowledgeRisk: false });
    await t.ctl.request({ type: 'brain_say', text: 'retome: landing page | rm -rf node_modules' });
    const m = await request(t);
    expect(m.request).toMatchObject({ action: 'resume_session' });
    expect(m.request.risk).toBeDefined();
    const typed = (await t.ctl.request({ type: 'brain_say', text: `confirmo ${m.request.number}` })) as { notice: string };
    expect(typed.notice).toBeTruthy();
    const long = (await t.ctl.request({ type: 'brain_say', text: `confirmo ${m.request.number} destrutivo` })) as { notice: string };
    expect(long.notice).toBeTruthy();
    expect(t.factory.created).toEqual([]);
    expect(t.auditOf('brain_autonomy_allowed')).toEqual([]);
    await t.ctl.request({ type: 'brain_confirm', requestId: m.request.id, approve: true });
    await finalText(t.ctl, (x) => x.startsWith('sessão retomada: id '));
    expect(t.factory.created).toHaveLength(1);
  });

  it('list_sessions shows the known sessions with names as untrusted data', async () => {
    const t = await boot([{ n: 1, folder: 'landing', prompt: 'Landing page' }]);
    await t.ctl.request({ type: 'brain_say', text: 'liste as sessões' });
    const out = await finalText(t.ctl, (x) => x.includes('sessões conhecidas'));
    expect(out.text).toMatch(/nome: "Landing page"/);
    expect(out.text).toContain(`claude:${uuid(1)}`);
    expect(out.text).toMatch(/<dados_nao_confiaveis id="[0-9a-f]+" nao_confiavel="true">/);
  });

  it('a session the brain creates gets a short, unique name with the project, said in the answer', async () => {
    const t = await boot([]);
    const folder = path.join(t.base, 'loja');
    fs.mkdirSync(folder);
    await t.ctl.request({ type: 'register_project', root: folder, name: 'loja' });
    await t.ctl.request({ type: 'brain_say', text: `no shell: echo oi @ ${folder}` });
    // the shell line itself may wait for a card (default level); the session and its name exist before that
    await until(() => t.d.manager.list().some((s) => s.role === 'worker'), 'the brain session');
    expect(t.d.manager.list().filter((s) => s.role === 'worker').map((s) => s.title)).toEqual(['Shell do Jarbas — loja']);
  });

  it('renomeie: renames an indexed session (alias) and shows it in list_external_sessions', async () => {
    const t = await boot([{ n: 1, folder: 'landing', prompt: 'Landing page' }]);
    await t.ctl.request({ type: 'brain_say', text: 'renomeie: landing page -> E-book' });
    await finalText(t.ctl, (x) => x.startsWith('sessão renomeada'));
    const listed = (await t.ctl.request({ type: 'list_external_sessions', provider: 'claude' })) as { alias?: string; title: string }[];
    expect(listed[0]).toMatchObject({ alias: 'E-book', title: 'Landing page' });
    expect(t.auditOf('rename_external')).toEqual([{ provider: 'claude', chars: 6 }]);
  });
});

describe('the brain with the external index off', () => {
  it('says the index is off (through the real daemon port) instead of just not finding the session', async () => {
    const t = await bootDaemon({ brain }, undefined, { deliversInitialPrompt: true });
    await t.ctl.request({ type: 'brain_say', text: 'retome: landing page' });
    await finalText(t.ctl, (x) => x.includes('índice das sessões de outras ferramentas está desligado'));
  });
});
