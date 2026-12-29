import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import type { Project, ServerMessage, SessionInfo, Task, TaskDetail } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { TASK_REFUSE } from '@jarbas/brain';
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

async function boot(o: { brain?: boolean } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-tasks-'));
  dirs.push(base);
  const dataDir = path.join(base, 'data');
  const projectDir = path.join(base, 'proj');
  fs.mkdirSync(path.join(projectDir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const brains: FakeBrain[] = [];
  const d = await startDaemon({
    dataDir,
    factories: { pty: new FakeAdapterFactory({ echo: true }) },
    ...(o.brain
      ? {
          brain: {
            createProvider: (cfg) => {
              const b = new FakeBrain(cfg);
              brains.push(b);
              return b;
            },
          },
        }
      : {}),
  });
  daemons.push(d);
  const ctl = await connect(d.port, d.controlToken);
  await ctl.request({ type: 'set_vault_settings', settings: { memoriaAuto: 'off' } }); // these tests are about the click flow (the switch off); the grounding flow is in memory-auto.test.ts
  const reader = await connect(d.port, d.readToken);
  clients.push(ctl, reader);
  await reader.waitFor((m) => m.type === 'hello');
  await ctl.request({ type: 'register_project', root: projectDir, name: 'proj' });
  const [project] = (await ctl.request({ type: 'list_projects' })) as Project[];
  // the same MCP call the scripted brain makes, with the credential from the brain's mcp.json
  const call = (name: string, args: unknown) => callMcpTool(path.join(dataDir, 'brain', 'mcp.json'), name, args);
  return { d, ctl, reader, base, dataDir, projectDir, project: project!, brains, call };
}
const taskPushes = (c: TestClient) => c.messages.filter((m): m is Extract<ServerMessage, { type: 'task_update' }> => m.type === 'task_update');

describe('tasks over the protocol (control only)', () => {
  it('create, change status, rename, archive and delete; read clients get neither pushes nor answers', async () => {
    const { d, ctl, reader, project } = await boot();
    const t = (await ctl.request({ type: 'create_task', title: 'Corrigir login secreto', projectRoot: project.root })) as Task;
    expect(t).toMatchObject({ id: 1, status: 'a_fazer', branch: 'main', projectRoot: project.root });
    await ctl.request({ type: 'update_task', id: 1, status: 'em_andamento' });
    await ctl.request({ type: 'update_task', id: 1, title: 'Corrigir o login' });
    await expect(ctl.request({ type: 'update_task', id: 1 })).rejects.toThrow('nada para mudar');
    const detail = (await ctl.request({ type: 'get_task', id: 1 })) as TaskDetail;
    expect(detail.task).toMatchObject({ title: 'Corrigir o login', status: 'em_andamento' });
    expect(detail.notes.map((n) => n.text)).toContain('status: a fazer → em andamento (pelo usuário)');
    await ctl.request({ type: 'archive_task', id: 1, archived: true });
    expect((await ctl.request({ type: 'list_tasks' })) as Task[]).toEqual([]);
    expect(((await ctl.request({ type: 'list_tasks', includeArchived: true })) as Task[]).map((x) => x.id)).toEqual([1]);
    expect(await ctl.request({ type: 'delete_task', id: 1 })).toEqual({ notes: 3, sessions: 0 });
    await ctl.waitFor((m) => m.type === 'task_update' && m.change.kind === 'deleted' && m.change.id === 1);
    expect(taskPushes(ctl).length).toBeGreaterThanOrEqual(5);
    expect(taskPushes(reader)).toEqual([]);
    await expect(reader.request({ type: 'list_tasks' })).rejects.toThrow('forbidden');
    await expect(reader.request({ type: 'export_obsidian', folder: project.root })).rejects.toThrow('forbidden');
    expect(JSON.stringify(d.audit.list(1000))).not.toContain('secreto');
    expect(JSON.stringify(d.audit.list(1000))).not.toContain('login');
  });

  it('links and unlinks a session (unlink names the task it was seen in); its end is noted once', async () => {
    const { ctl, projectDir } = await boot();
    const s = (await ctl.request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: projectDir, title: 'janela' } })) as SessionInfo;
    await ctl.request({ type: 'create_task', title: 'a' });
    await ctl.request({ type: 'create_task', title: 'b' });
    const linked = (await ctl.request({ type: 'link_session', taskId: 1, sessionId: s.id })) as Task;
    expect(linked.sessionIds).toEqual([s.id]);
    await expect(ctl.request({ type: 'unlink_session', taskId: 2, sessionId: s.id })).rejects.toThrow('a sessão não está ligada à tarefa T2');
    await ctl.request({ type: 'stop_session', sessionId: s.id });
    const ended = async () => ((await ctl.request({ type: 'get_task', id: 1 })) as TaskDetail).notes.filter((n) => n.text.includes('terminou'));
    for (let i = 0; i < 50 && (await ended()).length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(await ended()).toHaveLength(1);
    expect(((await ctl.request({ type: 'unlink_session', taskId: 1, sessionId: s.id })) as Task).sessionIds).toEqual([]);
  });

  it('export_obsidian writes into the chosen folder; the data dir is refused; the audit holds counts only', async () => {
    const { ctl, base, dataDir, d } = await boot();
    await ctl.request({ type: 'create_task', title: 'Exportar' });
    const vault = path.join(base, 'cofre');
    fs.mkdirSync(vault);
    expect(await ctl.request({ type: 'export_obsidian', folder: vault })).toEqual({ dir: path.join(vault, 'Jarbas'), files: 3, skipped: 0, failed: 0 });
    expect(fs.existsSync(path.join(vault, 'Jarbas', 'tarefas', 'exportar-t1.md'))).toBe(true);
    await expect(ctl.request({ type: 'export_obsidian', folder: dataDir })).rejects.toThrow('pasta de dados do Jarbas');
    const exported = d.audit.list(1000).filter((r) => r.action === 'tasks_exported');
    expect(exported.map((r) => JSON.parse(r.detail))).toEqual([{ files: 3, skipped: 0, failed: 0 }]);
    expect(JSON.stringify(d.audit.list(1000))).not.toContain('cofre');
  });

  it('export_obsidian surfaces a partial export (one file failed, the others written)', async () => {
    const { ctl, base } = await boot();
    await ctl.request({ type: 'create_task', title: 'Exportar' });
    const vault = path.join(base, 'cofre');
    fs.mkdirSync(path.join(vault, 'Jarbas', 'memoria.md'), { recursive: true });
    expect(await ctl.request({ type: 'export_obsidian', folder: vault })).toEqual({ dir: path.join(vault, 'Jarbas'), files: 2, skipped: 0, failed: 1 });
  });
});

describe('tasks and the brain (wired through the daemon)', () => {
  it('the opening pack carries the open tasks (untrusted: that turn is tainted; a proposal in it is not refused, it carries the warning)', async () => {
    const { d, ctl, brains, call } = await boot({ brain: true });
    await ctl.request({ type: 'create_task', title: 'Migrar o banco' });
    await ctl.request({ type: 'brain_say', text: 'oi' });
    const said = brains[0]!.said[0]!;
    expect(said).toContain('<tarefas_abertas');
    expect(said).toContain('Migrar o banco');
    const r = await call('propor_memoria', { operacoes: [{ tipo: 'adicionar', categoria: 'fato', texto: 'Usa Windows.' }], motivo: 'm' });
    expect(r.isError).not.toBe(true);
    expect(d.memoryService!.proposals().map((p) => p.untrustedContext)).toEqual([true]);
  });

  it('the brain creates and updates through the port; a daemon refusal reaches it as the fixed reason, audited once by code', async () => {
    const { d, ctl, brains, call, projectDir } = await boot({ brain: true });
    await ctl.request({ type: 'brain_say', text: 'crie a tarefa' });
    brains[0]!.emit({ type: 'status', status: 'idle' });
    expect((await call('criar_tarefa', { titulo: 'Tarefa do Jarbas' })).text).toContain('tarefa T1 criada');
    expect(((await ctl.request({ type: 'get_task', id: 1 })) as TaskDetail).task.title).toBe('Tarefa do Jarbas');
    await ctl.request({ type: 'archive_task', id: 1, archived: true });
    const r = await call('atualizar_tarefa', { id: 1, nota: 'nota secreta' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(TASK_REFUSE.archived);
    const audit = d.audit.list(1000);
    expect(audit.filter((a) => a.action === 'task_refused')).toEqual([]);
    expect(audit.filter((a) => a.action === 'brain_refused').map((a) => JSON.parse(a.detail))).toEqual([{ tool: 'atualizar_tarefa', code: 'task_refused', taskCode: 'archived' }]);
    expect(JSON.stringify(audit)).not.toContain('secreta');
    // the policy's taskOpen refuses an archived task before the daemon is asked
    const s = (await ctl.request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: projectDir, title: 'janela' } })) as SessionInfo;
    expect((await call('ligar_sessao', { tarefa: 1, sessao: s.id })).isError).toBe(true);
    const after = d.audit.list(1000);
    expect(after.filter((a) => a.action === 'task_refused')).toEqual([]);
    expect(after.filter((a) => a.action === 'brain_refused').map((a) => JSON.parse(a.detail))).toContainEqual({ tool: 'ligar_sessao', code: 'unknown_task' });
  });
});
