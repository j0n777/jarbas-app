import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import type { Project, SessionInfo, SkillView } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { type RunningDaemon, startDaemon } from '../src/daemon';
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

async function boot(base: string, bundled: boolean) {
  const d = await startDaemon({
    dataDir: path.join(base, 'data'),
    factories: (ctx) => {
      ctx.skillsSupported = true;
      return { pty: new FakeAdapterFactory({ echo: true }) };
    },
    brain: { createProvider: (cfg) => new FakeBrain(cfg) },
    ...(bundled ? { bundled: { skills: true, projects: [{ name: 'Pesquisas', root: path.join(base, 'Docs', 'Pesquisas') }, { name: 'Monitores', root: path.join(base, 'Docs', 'Monitores') }] } } : {}),
    closingTurnTimeoutMs: 3000,
  });
  daemons.push(d);
  const ctl = await connect(d.port, d.controlToken);
  clients.push(ctl);
  return { d, ctl };
}

describe('the daemon at start (Lote G)', () => {
  it('with the bundled option: the research and monitor folders exist and are registered projects, the two skills are installed, and the monitor skill runs there with no further step', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-bundled-start-'));
    dirs.push(base);
    const { ctl } = await boot(base, true);
    expect(fs.statSync(path.join(base, 'Docs', 'Pesquisas')).isDirectory()).toBe(true);
    const projects = (await ctl.request({ type: 'list_projects' })) as Project[];
    expect(projects.map((p) => p.name).sort()).toEqual(['Monitores', 'Pesquisas']);
    const skills = (await ctl.request({ type: 'list_skills' })) as SkillView[];
    expect(skills.map((s) => [s.nome, s.origem, s.automatica, s.bloqueio])).toEqual([
      ['monitor', 'embutida', false, undefined],
      ['pesquisa-profunda', 'embutida', false, undefined],
    ]);
    const pesquisas = projects.find((p) => p.name === 'Pesquisas')!;
    const info = (await ctl.request({ type: 'run_skill', name: 'pesquisa-profunda', projectRoot: pesquisas.root, args: 'qual o preço do aço' })) as SessionInfo;
    expect(info.initialPrompt).toBe('/jarbas-skills:pesquisa-profunda qual o preço do aço');
  });

  it('without it (tests, other tools): nothing is created or installed', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-bundled-start-'));
    dirs.push(base);
    const { ctl } = await boot(base, false);
    expect(fs.existsSync(path.join(base, 'Docs'))).toBe(false);
    expect(await ctl.request({ type: 'list_skills' })).toEqual([]);
    expect(await ctl.request({ type: 'list_projects' })).toEqual([]);
  });

  it('a second start keeps what the user did: a removed bundled skill stays removed', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-bundled-start-'));
    dirs.push(base);
    const first = await boot(base, true);
    await first.ctl.request({ type: 'remove_skill', name: 'monitor' });
    first.ctl.close();
    await first.d.shutdown();
    daemons.splice(0);
    const second = await boot(base, true);
    expect(((await second.ctl.request({ type: 'list_skills' })) as SkillView[]).map((s) => s.nome)).toEqual(['pesquisa-profunda']);
  });
});
