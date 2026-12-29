import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AutonomyRepo, Store } from '@jarbas/core';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import type { AutonomyState } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import type { FactoryContext } from '../src/daemon';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import type { PairNotification } from '../src/pairing';
import { connect, type TestClient } from './helpers/client';

/** The gate's own answer is what these tests read: an already aborted signal means no card is waited on (the hook is gone), so a rule that leaves the request open answers `ask`. */
const NO_CARD = AbortSignal.abort();
const dirs: string[] = [];
const daemons: RunningDaemon[] = [];
const clients: TestClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const d of daemons.splice(0)) await d.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmpBase(): string {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-autonomy-'));
  dirs.push(base);
  return base;
}

/**
 * The daemon on `<base>/data` (no brain) with `<base>/proj` registered; `root` is its canonical key.
 * 17/11: the shipped default is "automático"; these tests exercise the control surface (raises, follow-the-default,
 * audit) from a "perguntar" baseline, so a first boot seeds the global level to it, unless `shipped` asks for the real default.
 */
async function boot(base = tmpBase(), shipped = false) {
  const dataDir = path.join(base, 'data');
  const projectDir = path.join(base, 'proj');
  fs.mkdirSync(projectDir, { recursive: true });
  if (!shipped && !fs.existsSync(path.join(dataDir, 'jarbas.db'))) {
    fs.mkdirSync(dataDir, { recursive: true });
    const seed = Store.open(path.join(dataDir, 'jarbas.db'));
    try {
      new AutonomyRepo(seed).setGlobal('perguntar');
    } finally {
      seed.close();
    }
  }
  const notifications: PairNotification[] = [];
  const d = await startDaemon({
    dataDir,
    factories: { pty: new FakeAdapterFactory({ echo: true }) },
    // never a real OS notification in tests
    notify: async (n) => {
      notifications.push(n);
    },
  });
  daemons.push(d);
  const ctl = await connect(d.port, d.controlToken);
  clients.push(ctl);
  const project = (await ctl.request({ type: 'register_project', root: projectDir, name: 'proj' })) as { root: string };
  return { d, ctl, base, dataDir, projectDir, root: project.root, notifications };
}
const rows = (d: RunningDaemon, action: string) =>
  d.audit
    .list(1000)
    .filter((r) => r.action === action)
    .map((r): Record<string, unknown> => ({ actor: r.actor, ...(JSON.parse(r.detail) as Record<string, unknown>) }));
const stop = async (d: RunningDaemon) => {
  await d.shutdown();
  daemons.splice(daemons.indexOf(d), 1);
};

describe('autonomy levels (spec 3M §5, control only)', () => {
  it('ships at "automatico" (17/11: the brain judges risk first); nothing is audited for the default itself', async () => {
    const { d, ctl, root } = await boot(tmpBase(), true);
    expect(await ctl.request({ type: 'get_autonomy' })).toEqual({ global: 'automatico', projects: {} });
    expect(d.autonomy?.level(root)).toBe('automatico');
    expect(rows(d, 'autonomy_changed')).toEqual([]);
    expect(rows(d, 'autonomy_raised')).toEqual([]);
  });

  it('from a "perguntar" baseline; changes below "autônomo total" need no warning; each one is pushed and audited', async () => {
    const { d, ctl, root, notifications } = await boot();
    expect(await ctl.request({ type: 'get_autonomy' })).toEqual({ global: 'perguntar', projects: {} });
    const s1 = (await ctl.request({ type: 'set_autonomy', projectRoot: root, level: 'automatico' })) as AutonomyState;
    expect(s1).toEqual({ global: 'perguntar', projects: { [root]: 'automatico' } });
    expect(ctl.messages.some((m) => m.type === 'autonomy_update' && m.state.projects[root] === 'automatico')).toBe(true);
    await ctl.request({ type: 'set_autonomy', projectRoot: null, level: 'planejar' });
    await ctl.request({ type: 'set_autonomy', projectRoot: root, level: null });
    expect(await ctl.request({ type: 'get_autonomy' })).toEqual({ global: 'planejar', projects: {} });
    expect(rows(d, 'autonomy_changed')).toEqual([
      { actor: 'user', scope: 'project', projectRoot: root, from: 'perguntar', to: 'automatico', followsGlobal: false },
      { actor: 'user', scope: 'global', from: 'perguntar', to: 'planejar', followsGlobal: false },
      { actor: 'user', scope: 'project', projectRoot: root, from: 'automatico', to: 'planejar', followsGlobal: true },
    ]);
    expect(rows(d, 'autonomy_raised')).toEqual([]);
    expect(notifications.filter((n) => n.tag === 'jarbas-autonomy')).toEqual([]);
  });

  it('raising to "autônomo total" needs acknowledgeRisk — project, global, and a project that would start following it', async () => {
    const { d, ctl, root } = await boot();
    await expect(ctl.request({ type: 'set_autonomy', projectRoot: root, level: 'autonomo_total' })).rejects.toThrow('Liberar mesmo assim');
    await expect(ctl.request({ type: 'set_autonomy', projectRoot: null, level: 'autonomo_total', acknowledgeRisk: false })).rejects.toThrow('Liberar mesmo assim');
    expect(await ctl.request({ type: 'get_autonomy' })).toEqual({ global: 'perguntar', projects: {} });
    await ctl.request({ type: 'set_autonomy', projectRoot: root, level: 'perguntar' });
    await ctl.request({ type: 'set_autonomy', projectRoot: null, level: 'autonomo_total', acknowledgeRisk: true });
    // the project keeps its own "perguntar": following the default now would raise it
    await expect(ctl.request({ type: 'set_autonomy', projectRoot: root, level: null })).rejects.toThrow('Liberar mesmo assim');
    await ctl.request({ type: 'set_autonomy', projectRoot: root, level: null, acknowledgeRisk: true });
    // already "autônomo total": setting it again needs nothing; lowering never does
    await ctl.request({ type: 'set_autonomy', projectRoot: null, level: 'autonomo_total' });
    await ctl.request({ type: 'set_autonomy', projectRoot: null, level: 'perguntar' });
    expect(rows(d, 'autonomy_refused').map((r) => [r.scope, r.code])).toEqual([
      ['project', 'risk_not_acknowledged'],
      ['global', 'risk_not_acknowledged'],
      ['project', 'risk_not_acknowledged'],
    ]);
  });

  it('every raise to "autônomo total" is audited without paths and shows an OS notification naming the scope', async () => {
    const { d, ctl, root, notifications } = await boot();
    const alerts = () => notifications.filter((n) => n.tag === 'jarbas-autonomy').map((n) => n.body);
    await ctl.request({ type: 'set_autonomy', projectRoot: root, level: 'autonomo_total', acknowledgeRisk: true });
    await ctl.request({ type: 'set_autonomy', projectRoot: root, level: 'perguntar' });
    await ctl.request({ type: 'set_autonomy', projectRoot: null, level: 'autonomo_total', acknowledgeRisk: true });
    await ctl.request({ type: 'set_autonomy', projectRoot: root, level: null, acknowledgeRisk: true });
    // not a raise: already "autônomo total"
    await ctl.request({ type: 'set_autonomy', projectRoot: null, level: 'autonomo_total' });
    // lowering: audited and pushed, no notification
    await ctl.request({ type: 'set_autonomy', projectRoot: null, level: 'automatico' });
    expect(rows(d, 'autonomy_raised')).toEqual([
      { actor: 'user', scope: 'project', from: 'perguntar', to: 'autonomo_total' },
      { actor: 'user', scope: 'global', from: 'perguntar', to: 'autonomo_total' },
      { actor: 'user', scope: 'project', from: 'perguntar', to: 'autonomo_total' },
    ]);
    expect(rows(d, 'autonomy_changed').map((r) => [r.scope, r.from, r.to])).toEqual([
      ['project', 'autonomo_total', 'perguntar'],
      ['global', 'autonomo_total', 'autonomo_total'],
      ['global', 'autonomo_total', 'automatico'],
    ]);
    expect(alerts()).toEqual([
      'Autonomia total ativada para proj. Se não foi você, feche o Jarbas.',
      'Autonomia total ativada para todos os projetos. Se não foi você, feche o Jarbas.',
      'Autonomia total ativada para proj. Se não foi você, feche o Jarbas.',
    ]);
    expect(notifications.some((n) => n.body.includes(root))).toBe(false);
    expect(ctl.messages.filter((m) => m.type === 'autonomy_update').at(-1)).toEqual({ type: 'autonomy_update', state: { global: 'automatico', projects: {} } });
  });

  it('a notification that fails to show never fails the change', async () => {
    const base = tmpBase();
    const d = await startDaemon({
      dataDir: path.join(base, 'data'),
      factories: { pty: new FakeAdapterFactory({ echo: true }) },
      notify: () => Promise.reject(new Error('no toast')),
    });
    daemons.push(d);
    const ctl = await connect(d.port, d.controlToken);
    clients.push(ctl);
    expect(await ctl.request({ type: 'set_autonomy', projectRoot: null, level: 'autonomo_total', acknowledgeRisk: true })).toEqual({
      global: 'autonomo_total',
      projects: {},
    });
  });

  it('refuses an unregistered project and a global default without a level', async () => {
    const { ctl, base } = await boot();
    await expect(ctl.request({ type: 'set_autonomy', projectRoot: path.join(base, 'outro'), level: 'planejar' })).rejects.toThrow('projeto não registrado');
    await expect(ctl.request({ type: 'set_autonomy', projectRoot: null, level: null })).rejects.toThrow('o padrão global precisa de um nível');
  });

  it('read clients can neither read nor set levels, and never receive autonomy_update', async () => {
    const { d, ctl } = await boot();
    const reader = await connect(d.port, d.readToken);
    clients.push(reader);
    await expect(reader.request({ type: 'get_autonomy' })).rejects.toThrow('forbidden');
    await expect(reader.request({ type: 'set_autonomy', projectRoot: null, level: 'autonomo_total', acknowledgeRisk: true })).rejects.toThrow('forbidden');
    await ctl.request({ type: 'set_autonomy', projectRoot: null, level: 'planejar' });
    await new Promise((r) => setTimeout(r, 50));
    expect(ctl.messages.some((m) => m.type === 'autonomy_update')).toBe(true);
    expect(reader.messages.some((m) => m.type === 'autonomy_update')).toBe(false);
    expect(await ctl.request({ type: 'get_autonomy' })).toEqual({ global: 'planejar', projects: {} });
  });

  it('a removed and re-registered project does not get its old level back', async () => {
    const { d, ctl, root, projectDir } = await boot();
    await ctl.request({ type: 'set_autonomy', projectRoot: root, level: 'autonomo_total', acknowledgeRisk: true });
    await ctl.request({ type: 'remove_project', root: projectDir });
    expect(await ctl.request({ type: 'get_autonomy' })).toEqual({ global: 'perguntar', projects: {} });
    expect(ctl.messages.filter((m) => m.type === 'autonomy_update').at(-1)).toEqual({ type: 'autonomy_update', state: { global: 'perguntar', projects: {} } });
    await ctl.request({ type: 'register_project', root: projectDir, name: 'proj' });
    expect(await ctl.request({ type: 'get_autonomy' })).toEqual({ global: 'perguntar', projects: {} });
    expect(d.autonomy?.level(root)).toBe('perguntar');
  });

  it('re-registering a project that is still registered (a rename) keeps its level', async () => {
    const { ctl, root, projectDir } = await boot();
    await ctl.request({ type: 'set_autonomy', projectRoot: root, level: 'planejar' });
    await ctl.request({ type: 'register_project', root: projectDir, name: 'renomeado' });
    expect(await ctl.request({ type: 'get_autonomy' })).toEqual({ global: 'perguntar', projects: { [root]: 'planejar' } });
  });

  it('a stale stored level never applies: not while unregistered, not after the project is registered again', async () => {
    const first = await boot();
    const { root, dataDir, projectDir } = first;
    await first.ctl.request({ type: 'remove_project', root: projectDir });
    await stop(first.d);
    // a level left behind for the root (e.g. written by an older build that did not forget it on removal)
    const store = Store.open(path.join(dataDir, 'jarbas.db'));
    try {
      new AutonomyRepo(store).setProject(root, 'autonomo_total');
    } finally {
      store.close();
    }
    const d = await startDaemon({ dataDir, factories: { pty: new FakeAdapterFactory({ echo: true }) }, notify: async () => {} });
    daemons.push(d);
    const ctl = await connect(d.port, d.controlToken);
    clients.push(ctl);
    expect(await ctl.request({ type: 'get_autonomy' })).toEqual({ global: 'perguntar', projects: {} });
    expect(d.autonomy?.level(root)).toBe('perguntar');
    expect(d.autonomy?.forSessionRoot(projectDir)).toBe('perguntar');
    await ctl.request({ type: 'register_project', root: projectDir, name: 'proj' });
    expect(await ctl.request({ type: 'get_autonomy' })).toEqual({ global: 'perguntar', projects: {} });
    expect(d.autonomy?.level(root)).toBe('perguntar');
    expect(d.autonomy?.forSessionRoot(projectDir)).toBe('perguntar');
  });

  it("a Claude PreToolUse follows the session project's level (the daemon wires the gate)", async () => {
    const { d, ctl, root, projectDir } = await boot();
    const s = (await ctl.request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: projectDir, title: 't' } })) as { id: string };
    let n = 0;
    const pre = (command: string) =>
      d.manager.hookPreToolUse(s.id, { tool_name: 'Bash', tool_input: { command }, hook_event_name: 'PreToolUse', session_id: 'claude-1', tool_use_id: `tu${++n}` }, NO_CARD);
    expect((await pre('ls -la')).decision).toBe('ask');
    await ctl.request({ type: 'set_autonomy', projectRoot: root, level: 'autonomo_total', acknowledgeRisk: true });
    expect(await pre('ls -la')).toEqual({ decision: 'allow', reason: 'regra autonomy:autonomo_total' });
    expect((await pre('rm -rf x')).decision).toBe('ask');
    const allowed = d.audit.list(1000).filter((r) => r.action === 'permission_allow').map((r) => JSON.parse(r.detail) as Record<string, unknown>);
    expect(allowed).toContainEqual(expect.objectContaining({ rule: 'autonomy:autonomo_total', classifier: 'safe', tool: 'Bash' }));
    // re-read at each check, never cached from the spawn: lowering takes effect on the next request
    await ctl.request({ type: 'set_autonomy', projectRoot: root, level: 'perguntar' });
    expect((await pre('ls -la')).decision).toBe('ask');
  });

  it('levels survive a daemon restart (kept in the data dir, never in the project)', async () => {
    const first = await boot();
    await first.ctl.request({ type: 'set_autonomy', projectRoot: first.root, level: 'planejar' });
    await stop(first.d);
    const second = await boot(first.base);
    expect(await second.ctl.request({ type: 'get_autonomy' })).toEqual({ global: 'perguntar', projects: { [first.root]: 'planejar' } });
    expect(second.d.autonomy?.forSessionRoot(first.projectDir)).toBe('planejar');
    expect(fs.readdirSync(first.projectDir)).toEqual([]);
  });

  it('"Planejar" makes the daemon start the claude preset in plan mode', async () => {
    const base = tmpBase();
    const dataDir = path.join(base, 'data');
    const projectDir = path.join(base, 'proj');
    fs.mkdirSync(projectDir, { recursive: true });
    let seen: FactoryContext | undefined;
    const d = await startDaemon({
      dataDir,
      factories: (ctx) => {
        seen = ctx;
        return { pty: new FakeAdapterFactory({ echo: true }) };
      },
    });
    daemons.push(d);
    const ctl = await connect(d.port, d.controlToken);
    clients.push(ctl);
    const project = (await ctl.request({ type: 'register_project', root: projectDir, name: 'proj' })) as { root: string };
    expect(seen!.claudePermissionMode!(projectDir)).toBe('default');
    await ctl.request({ type: 'set_autonomy', projectRoot: project.root, level: 'planejar' });
    expect(seen!.claudePermissionMode!(projectDir)).toBe('plan');
    expect(seen!.claudePermissionMode!(path.join(base, 'outro'))).toBe('default');
    // Task 17 F7: a subdirectory takes the more restrictive level — planejar even when the global default is total
    await ctl.request({ type: 'set_autonomy', projectRoot: null, level: 'autonomo_total', acknowledgeRisk: true });
    expect(seen!.claudePermissionMode!(path.join(projectDir, 'pkg'))).toBe('plan');
    expect(seen!.claudePermissionMode!(path.join(base, 'proj2'))).toBe('default');
    // outside every registered project: the global default capped at "perguntar" (final review I3) — still plan under planejar
    await ctl.request({ type: 'set_autonomy', projectRoot: null, level: 'planejar' });
    expect(seen!.claudePermissionMode!(path.join(base, 'outro'))).toBe('plan');
  });

  it('a Claude session outside every registered project never goes above "perguntar" in the gate (final review I3)', async () => {
    const { d, ctl, base } = await boot();
    const outro = path.join(base, 'outro');
    fs.mkdirSync(outro);
    await ctl.request({ type: 'set_autonomy', projectRoot: null, level: 'autonomo_total', acknowledgeRisk: true });
    const s = (await ctl.request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: outro, title: 't' } })) as { id: string };
    const r = await d.manager.hookPreToolUse(s.id, { tool_name: 'Bash', tool_input: { command: 'ls -la' }, hook_event_name: 'PreToolUse', session_id: 'c-o', tool_use_id: 'tu-o' }, NO_CARD);
    expect(r.decision).toBe('ask');
  });

  it('a Claude session in a subdirectory gets the more restrictive of the project and global levels (Task 17 F7)', async () => {
    const { d, ctl, root, projectDir } = await boot();
    const subDir = path.join(projectDir, 'pkg');
    fs.mkdirSync(subDir);
    const s = (await ctl.request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: subDir, title: 't' } })) as { id: string };
    let n = 0;
    const pre = (command: string) =>
      d.manager.hookPreToolUse(s.id, { tool_name: 'Bash', tool_input: { command }, hook_event_name: 'PreToolUse', session_id: 'claude-1', tool_use_id: `tu${++n}` }, NO_CARD);
    // global autônomo total, project perguntar: the subdirectory asks
    await ctl.request({ type: 'set_autonomy', projectRoot: null, level: 'autonomo_total', acknowledgeRisk: true });
    await ctl.request({ type: 'set_autonomy', projectRoot: root, level: 'perguntar' });
    expect((await pre('ls -la')).decision).toBe('ask');
    // project autônomo total, global perguntar: never raised by the project
    await ctl.request({ type: 'set_autonomy', projectRoot: null, level: 'perguntar' });
    await ctl.request({ type: 'set_autonomy', projectRoot: root, level: 'autonomo_total', acknowledgeRisk: true });
    expect((await pre('ls -la')).decision).toBe('ask');
    // both total: total
    await ctl.request({ type: 'set_autonomy', projectRoot: null, level: 'autonomo_total', acknowledgeRisk: true });
    expect((await pre('ls -la')).decision).toBe('allow');
  });

  it("the Claude gate follows the shell's folder: the hook's cwd, else any cd seen in the session (final review I2)", async () => {
    const { d, ctl, root, projectDir } = await boot();
    await ctl.request({ type: 'set_autonomy', projectRoot: root, level: 'autonomo_total', acknowledgeRisk: true });
    const spawn = async () => ((await ctl.request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: projectDir, title: 't' } })) as { id: string }).id;
    let n = 0;
    const pre = (id: string, command: string, cwd?: string) =>
      d.manager.hookPreToolUse(id, { tool_name: 'Bash', tool_input: { command }, hook_event_name: 'PreToolUse', session_id: `c-${id}`, tool_use_id: `tu${++n}`, ...(cwd ? { cwd } : {}) }, NO_CARD);
    const a = await spawn();
    expect((await pre(a, 'cat config', projectDir)).decision).toBe('allow');
    expect((await pre(a, 'cat config', path.join(projectDir, '.git'))).decision).toBe('ask');
    expect((await pre(a, 'cat config', path.dirname(projectDir))).decision).toBe('ask');
    // no cwd from the hook: a cd seen earlier (whatever was answered to it) makes later folder-relative lines ask
    const b = await spawn();
    expect((await pre(b, 'ln -s src/a.ts hooks/pre-commit')).decision).toBe('allow');
    expect((await pre(b, 'cd .git')).decision).toBe('ask');
    expect((await pre(b, 'ln -s src/a.ts hooks/pre-commit')).decision).toBe('ask');
    // a reported cwd equal to the root never overrides a cd seen earlier (re-review)
    const e = await spawn();
    expect((await pre(e, 'cd .git', projectDir)).decision).toBe('ask');
    expect((await pre(e, 'cat config', projectDir)).decision).toBe('ask');
    // an unreadable line counts as a possible cd too
    const c = await spawn();
    expect((await pre(c, 'echo "unterminated')).decision).toBe('ask');
    expect((await pre(c, 'ls')).decision).toBe('ask');
  });

  it('raising a nested project that follows the default needs the warning when a stricter outer project caps it (final review I1)', async () => {
    const { d, ctl, root: outer, projectDir } = await boot();
    const innerDir = path.join(projectDir, 'inner');
    fs.mkdirSync(innerDir);
    const inner = ((await ctl.request({ type: 'register_project', root: innerDir, name: 'inner' })) as { root: string }).root;
    await ctl.request({ type: 'set_autonomy', projectRoot: outer, level: 'perguntar' });
    await ctl.request({ type: 'set_autonomy', projectRoot: null, level: 'autonomo_total', acknowledgeRisk: true });
    // inner follows the default but its sessions get "perguntar" (capped by the outer project): raising it is a raise
    await expect(ctl.request({ type: 'set_autonomy', projectRoot: inner, level: 'autonomo_total', acknowledgeRisk: false })).rejects.toThrow('Liberar mesmo assim');
    expect(rows(d, 'autonomy_refused').at(-1)).toMatchObject({ scope: 'project', projectRoot: inner, code: 'risk_not_acknowledged' });
    await ctl.request({ type: 'set_autonomy', projectRoot: inner, level: 'autonomo_total', acknowledgeRisk: true });
    expect(rows(d, 'autonomy_raised').at(-1)).toEqual({ actor: 'user', scope: 'project', from: 'perguntar', to: 'autonomo_total' });
    // following the default again: its sessions get "perguntar" again (no warning, audited as such)
    await ctl.request({ type: 'set_autonomy', projectRoot: inner, level: null });
    expect(rows(d, 'autonomy_changed').at(-1)).toEqual({ actor: 'user', scope: 'project', projectRoot: inner, from: 'autonomo_total', to: 'perguntar', followsGlobal: true });
  });

  it('a failing autonomy lookup never breaks a claude spawn: logged, "default" mode (the gate still asks)', async () => {
    const base = tmpBase();
    const dataDir = path.join(base, 'data');
    const projectDir = path.join(base, 'proj');
    fs.mkdirSync(projectDir, { recursive: true });
    const logs: Array<{ msg: string; extra?: Record<string, unknown> }> = [];
    let seen: FactoryContext | undefined;
    const d = await startDaemon({
      dataDir,
      log: (msg, extra) => void logs.push({ msg, ...(extra ? { extra } : {}) }),
      factories: (ctx) => {
        seen = ctx;
        return { pty: new FakeAdapterFactory({ echo: true }) };
      },
    });
    daemons.push(d);
    const ctl = await connect(d.port, d.controlToken);
    clients.push(ctl);
    const project = (await ctl.request({ type: 'register_project', root: projectDir, name: 'proj' })) as { root: string };
    await ctl.request({ type: 'set_autonomy', projectRoot: project.root, level: 'planejar' });
    expect(seen!.claudePermissionMode!(projectDir)).toBe('plan');
    ctl.close();
    clients.splice(clients.indexOf(ctl), 1);
    await stop(d); // the store is closed: the lookup now throws
    expect(() => seen!.claudePermissionMode!(projectDir)).not.toThrow();
    expect(seen!.claudePermissionMode!(projectDir)).toBe('default');
    expect(logs.some((l) => /autonomy lookup failed/.test(l.msg) && typeof l.extra?.error === 'string')).toBe(true);
  });
});
