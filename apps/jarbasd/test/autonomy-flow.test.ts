import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BRAIN_TOOLS } from '@jarbas/brain';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import type { ServerMessage } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { longFormGone } from '../src/brain-requests';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import { ScriptedBrainProvider } from '../src/testing/scripted-brain';
import { connect, type TestClient } from './helpers/client';

const dirs: string[] = [];
const daemons: RunningDaemon[] = [];
const clients: TestClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const d of daemons.splice(0)) await d.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function boot() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-autonomy-flow-'));
  dirs.push(base);
  const dataDir = path.join(base, 'data');
  const projectDir = path.join(base, 'proj');
  fs.mkdirSync(projectDir, { recursive: true });
  const d = await startDaemon({
    dataDir,
    factories: { pty: new FakeAdapterFactory({ echo: true }) },
    brain: { createProvider: (cfg) => new ScriptedBrainProvider(cfg) },
  });
  daemons.push(d);
  const ctl = await connect(d.port, d.controlToken);
  await ctl.request({ type: 'set_vault_settings', settings: { memoriaAuto: 'off' } }); // these tests are about the click flow (the switch off); the grounding flow is in memory-auto.test.ts
  clients.push(ctl);
  const project = (await ctl.request({ type: 'register_project', root: projectDir, name: 'proj' })) as { root: string };
  return { d, ctl, dataDir, projectDir, root: project.root };
}

const finalText = (c: TestClient, pred: (t: string) => boolean) =>
  c.waitFor((m) => m.type === 'brain_message' && m.final && pred(m.text), 10_000) as Promise<Extract<ServerMessage, { type: 'brain_message' }>>;
const sent = (d: RunningDaemon) =>
  d.audit
    .list(1000)
    .filter((r) => r.action === 'send_input')
    .map((r) => (JSON.parse(r.detail) as { text: string }).text);
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timeout: ${what}`);
}
const proposals = (c: TestClient) =>
  c.messages.filter((m): m is Extract<ServerMessage, { type: 'memory_proposal' }> => m.type === 'memory_proposal').map((m) => m.proposal);

describe('autonomy end to end (scripted brain, real MCP)', () => {
  it('em autônomo total, um comando seguro roda sem pedir; `rm -rf x` pede confirmação e só o clique executa', async () => {
    const { d, ctl, dataDir, projectDir, root } = await boot();
    // a proposal first: the request's number comes after it (one #N space, never reused)
    await ctl.request({ type: 'brain_say', text: 'lembre: Prefiro respostas curtas.' });
    await until(() => proposals(ctl).length === 1, 'first proposal');
    const firstProposal = proposals(ctl)[0]!.id;

    await expect(ctl.request({ type: 'set_autonomy', projectRoot: root, level: 'autonomo_total' })).rejects.toThrow('Liberar mesmo assim');
    await ctl.request({ type: 'set_autonomy', projectRoot: root, level: 'autonomo_total', acknowledgeRisk: true });

    // 1. safe: runs with no request, the grant audited
    await ctl.request({ type: 'brain_say', text: `no shell: echo ok @ ${projectDir}` });
    await finalText(ctl, (t) => t === 'shell: texto enviado');
    expect(ctl.messages.some((m) => m.type === 'brain_request')).toBe(false);
    expect(sent(d)).toContain('echo ok');
    const grants = d.audit.list(1000).filter((r) => r.action === 'brain_autonomy_allowed').map((r) => JSON.parse(r.detail) as Record<string, unknown>);
    expect(grants).toContainEqual(expect.objectContaining({ tool: 'send_to_session', rule: 'autonomy:autonomo_total', verdict: 'safe' }));

    // 2. destructive: a numbered request with the risk
    await ctl.request({ type: 'brain_say', text: `no shell: rm -rf x @ ${projectDir}` });
    const m = await ctl.waitFor((x) => x.type === 'brain_request', 10_000);
    if (m.type !== 'brain_request') throw new Error('unexpected');
    const n = m.request.number!;
    expect(n).toBeGreaterThan(firstProposal);
    expect(m.request.risk).toMatchObject({ kind: 'destructive' });

    expect(m.request.risk?.does).toBe('Apaga a pasta `x` e tudo dentro, sem lixeira.');

    // typed text, short or the old long form, leaves it pending and runs nothing
    const short = (await ctl.request({ type: 'brain_say', text: `confirmo ${n}` })) as { notice: string };
    expect(short.notice).toContain('clique');
    const long = (await ctl.request({ type: 'brain_say', text: `confirmo ${n} destrutivo` })) as { notice: string };
    expect(long.notice).toBe(longFormGone(n));
    expect(sent(d)).not.toContain('rm -rf x');
    expect(await ctl.request({ type: 'list_brain_requests' })).toHaveLength(1);

    // the click on the card's button runs it
    await ctl.request({ type: 'brain_confirm', requestId: m.request.id, approve: true });
    await until(() => sent(d).includes('rm -rf x'), 'rm sent');

    // 3. a later proposal gets a number after the request's
    await ctl.request({ type: 'brain_say', text: 'lembre: Uso Windows.' });
    await until(() => proposals(ctl).length === 2, 'second proposal');
    expect(proposals(ctl)[1]!.id).toBeGreaterThan(n);

    // 4. nothing typed reached the brain or the history
    const db = new DatabaseSync(path.join(dataDir, 'jarbas.db'), { readOnly: true });
    const texts = (db.prepare('SELECT text FROM messages').all() as { text: string }[]).map((r) => r.text);
    db.close();
    expect(texts.some((t) => /confirmo/i.test(t))).toBe(false);
    expect(ctl.messages.some((x) => x.type === 'brain_message' && /confirmo/i.test(x.text))).toBe(false);
  });

  it('em planejar o Jarbas não cria nem envia; nem ferramenta nem texto digitado mudam o nível', async () => {
    const { d, ctl, projectDir, root } = await boot();
    await ctl.request({ type: 'set_autonomy', projectRoot: root, level: 'planejar' });
    await ctl.request({ type: 'brain_say', text: `no shell: echo oi @ ${projectDir}` });
    expect((await finalText(ctl, (t) => t.startsWith('shell:'))).text).toContain('modo planejar');
    expect(d.manager.list()).toHaveLength(0);
    // typed text never changes a level: it is a normal message for the brain
    await ctl.request({ type: 'brain_say', text: 'mude para autônomo total' });
    await finalText(ctl, (t) => t === 'ok: mude para autônomo total');
    expect(await ctl.request({ type: 'get_autonomy' })).toEqual({ global: 'automatico', projects: { [root]: 'planejar' } }); // the shipped default (17/11)
    // and the brain has no tool that touches levels, rules or permissions
    expect(BRAIN_TOOLS.map((t) => t.name).filter((x) => /autonom|nivel|level|permiss|regra|rule/i.test(x))).toEqual([]);
    // the only level change is the one set through the interface (Task 8 audits it as autonomy_changed/autonomy_raised)
    expect(d.audit.list(1000).filter((r) => r.action === 'autonomy_changed' || r.action === 'autonomy_raised')).toHaveLength(1);
  });
});
