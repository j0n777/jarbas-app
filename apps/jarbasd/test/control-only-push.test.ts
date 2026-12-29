import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import type { ServerMessage, SessionInfo, Task } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import { connect, type TestClient } from './helpers/client';
import { FakeBrain } from './helpers/fake-brain';

/*
 * The control-only pushes that had no end-to-end proof (the other prefixes are proven in the tests of their own features):
 * the real daemon, the real broadcast, two real clients. Control receives, read-only never does.
 */
const dirs: string[] = [];
const daemons: RunningDaemon[] = [];
const clients: TestClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const d of daemons.splice(0)) await d.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function boot() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-push-'));
  dirs.push(base);
  const project = path.join(base, 'proj');
  fs.mkdirSync(project);
  const brains: FakeBrain[] = [];
  const d = await startDaemon({
    dataDir: path.join(base, 'data'),
    factories: (ctx) => {
      ctx.skillsSupported = true;
      return { pty: new FakeAdapterFactory({ echo: true }) };
    },
    brain: {
      createProvider: (cfg) => {
        const b = new FakeBrain(cfg);
        brains.push(b);
        return b;
      },
      reflect: async () => '{}',
    },
    closingTurnTimeoutMs: 3000,
    bundled: { skills: true, projects: [] }, // the `monitor` skill
  });
  daemons.push(d);
  const ctl = await connect(d.port, d.controlToken);
  const reader = await connect(d.port, d.readToken);
  clients.push(ctl, reader);
  await reader.waitFor((m) => m.type === 'hello');
  await ctl.request({ type: 'register_project', root: project, name: 'proj' });
  return { d, ctl, reader, brains, project };
}

/** Control got the push; after a round trip of its own the read client has none of that type (and is still being served). */
async function onlyControl(ctl: TestClient, reader: TestClient, type: ServerMessage['type'], timeoutMs = 10_000): Promise<ServerMessage> {
  const push = await ctl.waitFor((m) => m.type === type, timeoutMs);
  await reader.request({ type: 'health' });
  expect(reader.messages.filter((m) => m.type === type)).toEqual([]);
  return push;
}

/** A tool call of the brain: its MCP config (read by the fake provider at start) has the URL and the credential. */
async function brainTool(brain: FakeBrain, name: string, args: Record<string, unknown>): Promise<void> {
  const [server] = Object.values((JSON.parse(brain.mcpAtStart!) as { mcpServers: Record<string, { url: string; headers: Record<string, string> }> }).mcpServers);
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  await new Promise<void>((resolve, reject) => {
    const req = http.request(
      server!.url,
      { method: 'POST', headers: { ...server!.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'content-length': String(Buffer.byteLength(body)) } },
      (res) => {
        res.resume();
        res.on('end', () => (res.statusCode === 200 ? resolve() : reject(new Error(`mcp ${res.statusCode}`))));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

describe('control-only pushes through the real broadcast: a read-only client never receives them', () => {
  it('open_screen and git_proposal (the brain tools)', async () => {
    const { ctl, reader, brains, project } = await boot();
    await ctl.request({ type: 'brain_say', text: 'oi' });
    const s = (await ctl.request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: project, title: 't' } })) as SessionInfo;
    await brainTool(brains[0]!, 'abrir_tela', { tela: 'voice' });
    expect(await onlyControl(ctl, reader, 'open_screen')).toMatchObject({ screen: 'voice' });
    await brainTool(brains[0]!, 'propor_commit', { sessao: s.id, mensagem: 'feat: segredo' });
    expect(await onlyControl(ctl, reader, 'git_proposal')).toMatchObject({ sessionId: s.id, message: 'feat: segredo' });
    expect(JSON.stringify(reader.messages)).not.toContain('feat: segredo');
  });

  it('monitor_notice (a routine monitor session that ends without a result)', async () => {
    const { ctl, reader, project } = await boot();
    const s = (await ctl.request({ type: 'run_skill', name: 'monitor', projectRoot: project, args: 'preco: veja o preço', via: 'rotina' })) as SessionInfo;
    await ctl.request({ type: 'stop_session', sessionId: s.id });
    expect(await onlyControl(ctl, reader, 'monitor_notice', 15_000)).toMatchObject({ name: 'preco' });
  }, 30_000);

  it('reflection_update (a reflection on a finished task)', async () => {
    const { ctl, reader } = await boot();
    const note = 'trabalho feito com cuidado '.repeat(16);
    const t = (await ctl.request({ type: 'create_task', title: 'Tarefa', notes: [0, 1, 2].map((i) => `${note} ${i}`) })) as Task;
    await ctl.request({ type: 'reflect_now', source: { kind: 'task', id: t.id } });
    await onlyControl(ctl, reader, 'reflection_update');
  });
});
