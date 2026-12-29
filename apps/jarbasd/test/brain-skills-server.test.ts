import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { AuditLog, AutonomyRepo, EventLog, ProjectsRepo, RulesRepo, SessionManager, SessionRepo, SkillProposalRepo, SkillRepo, SkillSourceRepo, Store } from '@jarbas/core';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import type { SkillPreview } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { HookRegistry } from '../src/hook-registry';
import { BrainCredential } from '../src/mcp-route';
import { type RunningServer, startServer } from '../src/server';
import { SkillStore } from '../src/skill-store';
import { connect, type TestClient } from './helpers/client';

/*
 * Through the REAL server's /mcp route (the turn state the server builds, not a hand-made one): the 3-per-turn cap of `rodar_skill`.
 */
const TOKEN = 'a'.repeat(43);
const READ_TOKEN = 'b'.repeat(43);
const dirs: string[] = [];
let server: RunningServer | undefined;
const clients: TestClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  await server?.close();
  server = undefined;
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmp(prefix: string): string {
  const root = process.platform === 'win32' && fs.existsSync('E:\\') ? 'E:\\jarbas-test-tmp' : os.tmpdir();
  fs.mkdirSync(root, { recursive: true });
  const d = fs.mkdtempSync(path.join(root, prefix));
  dirs.push(d);
  return d;
}

function rpc(port: number, token: string, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method: 'POST', path: '/mcp', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'content-length': String(Buffer.byteLength(body)), authorization: `Bearer ${token}` } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const json = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { result: { content?: { text: string }[]; isError?: boolean } };
          resolve({ text: (json.result.content ?? []).map((c) => c.text).join(''), isError: json.result.isError === true });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

describe('rodar_skill through the real server: the per-turn cap', () => {
  it('the 4th rodar_skill of one turn is refused with the cap (the turn state the server builds counts uses)', async () => {
    const base = tmp('skills-turn-');
    const projectRoot = path.join(base, 'proj');
    fs.mkdirSync(projectRoot);
    const store = Store.open(':memory:');
    const events = new EventLog(store);
    const audit = new AuditLog(store);
    const manager = new SessionManager({ nodeId: 'local', sessions: new SessionRepo(store), events, audit, rules: new RulesRepo(store), factories: { pty: new FakeAdapterFactory({ echo: true }) } });
    const projects = new ProjectsRepo(store);
    projects.add(projectRoot, 'proj', Date.now());
    const autonomy = new AutonomyRepo(store);
    autonomy.setGlobal('autonomo_total');
    const credential = new BrainCredential();
    const brainToken = credential.issue();
    const proposals = new SkillProposalRepo(store);
    server = await startServer({
      manager, events, controlToken: TOKEN, readToken: READ_TOKEN, hooks: new HookRegistry(), projects, rules: new RulesRepo(store), dataDir: base,
      nodeId: 'local', startedAt: Date.now(), brain: { credential, audit }, autonomy,
      skills: { store, repo: new SkillRepo(store), proposals, disk: new SkillStore({ dataDir: base }), audit, sources: new SkillSourceRepo(store), supported: () => true },
    });
    const ctl = await connect(server.port, TOKEN);
    clients.push(ctl);
    const p = proposals.create({ name: 'eco', description: 'Ecoa o pedido', body: 'Repita o pedido.', reason: 'r', reflectionId: 1 });
    const pv = (await ctl.request({ type: 'preview_skill_proposal', id: p.id })) as SkillPreview;
    await ctl.request({ type: 'skill_approve', previewId: pv.previewId, contentSha256: pv.contentSha256 });
    const texts: string[] = [];
    for (let i = 0; i < 4; i++) texts.push((await rpc(server.port, brainToken, 'rodar_skill', { nome: 'eco', projeto: projectRoot })).text);
    // the first three reach the runner (the 2nd and 3rd are then refused by "one skill per project"); the 4th never does
    expect(texts[0]).toContain('sessão criada');
    expect(texts[1]).not.toContain('no máximo 3 skills');
    expect(texts[2]).not.toContain('no máximo 3 skills');
    expect(texts[3]).toContain('no máximo 3 skills por resposta');
  });
});
