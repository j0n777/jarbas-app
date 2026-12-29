import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeRoot, sessionAutonomyLevel } from '@jarbas/core';
import type { AutonomyLevel } from '@jarbas/protocol';
import { afterAll, describe, expect, it } from 'vitest';
import { type BrainAction, type BrainContext, BrainPolicy, type PolicyDecision, REFUSE } from '../src/index';
import { CANON_ROOT, DISPLAY_ROOT, fakeContext, REAL_ROOT, session } from './fake-context';

function setup(level: AutonomyLevel, opts: { global?: AutonomyLevel; allow?: string[] } = {}) {
  const { ctx: base, state } = fakeContext();
  const levels = new Map<string, AutonomyLevel>([[CANON_ROOT, level]]);
  const ctx: BrainContext = {
    ...base,
    autonomy: (root) => (root === null ? (opts.global ?? 'perguntar') : (levels.get(root) ?? opts.global ?? 'perguntar')),
    rules: () => ({ allowCommands: opts.allow ?? ['ls'] }),
    protectedPaths: () => [],
  };
  state.sessions.push(
    session('sh', { preset: 'shell', projectRoot: REAL_ROOT }),
    session('cx', { preset: 'codex', projectRoot: REAL_ROOT }),
    session('cl', { preset: 'claude', projectRoot: REAL_ROOT }),
    session('fora', { preset: 'shell', projectRoot: path.resolve('/outro-lugar') }),
    session('wsl', { preset: 'wsl', projectRoot: REAL_ROOT }),
  );
  return { policy: new BrainPolicy(ctx, { maxActionsPerMinute: 1000, maxRefusalsPerMinute: 1000 }), state, levels };
}
const send = (sessionId: string, text: string): BrainAction => ({ type: 'send_to_session', sessionId, text });
const kind = (d: PolicyDecision) => (d.kind === 'refuse' ? d.code : d.kind);

describe('BrainPolicy — planejar', () => {
  it('refuses creating, sending to and stopping sessions with "modo planejar"', () => {
    const { policy } = setup('planejar');
    const spawn: BrainAction = { type: 'spawn_session', projectRoot: DISPLAY_ROOT, preset: 'shell', title: 't' };
    for (const a of [spawn, send('sh', 'ls'), send('cl', 'oi'), { type: 'stop_session', sessionId: 'sh' } as const]) {
      const d = policy.check(a);
      expect(kind(d), a.type).toBe('autonomy_plan');
      expect(d.kind === 'refuse' && d.reason).toBe(REFUSE.planMode);
    }
  });

  it('still reads, organizes tasks, proposes memories and notifies', () => {
    const { policy } = setup('planejar');
    for (const a of [
      { type: 'list_sessions' },
      { type: 'read_session', sessionId: 'sh' },
      { type: 'notify_user', text: 'oi' },
      { type: 'criar_tarefa', titulo: 'x' },
      { type: 'propor_memoria', operacoes: [{ tipo: 'adicionar', categoria: 'fato', texto: 'x' }], motivo: 'm' },
    ] as BrainAction[]) {
      expect(policy.check(a).kind, a.type).toBe('allow');
    }
  });
});

describe('BrainPolicy — perguntar (default)', () => {
  it('every shell line confirms; a destructive one carries the risk', () => {
    const { policy } = setup('perguntar');
    expect(policy.check(send('sh', 'ls'))).toMatchObject({ kind: 'confirm' });
    expect(policy.check(send('sh', 'ls'))).not.toHaveProperty('risk');
    const d = policy.check(send('sh', 'rm -rf x'));
    expect(d).toMatchObject({ kind: 'confirm', risk: { kind: 'destructive' } });
    expect(d.kind === 'confirm' && d.risk?.reasons.join(' ')).toContain('(rm)');
    expect(policy.check(send('sh', 'echo $(id)'))).toMatchObject({ kind: 'confirm', risk: { kind: 'unparseable' } });
  });

  it('a user session still confirms to stop; a Jarbas session stops freely (no grant)', () => {
    const { policy, state } = setup('perguntar');
    expect(policy.check({ type: 'stop_session', sessionId: 'sh' }).kind).toBe('confirm');
    state.brainCreated.add('cx');
    expect(policy.check({ type: 'stop_session', sessionId: 'cx' })).toEqual({ kind: 'allow' });
  });
});

describe('BrainPolicy — automático', () => {
  it('frees an allowlisted, safe shell line (audited grant); the rest confirms', () => {
    const { policy } = setup('automatico');
    expect(policy.check(send('sh', 'ls -la'))).toEqual({ kind: 'allow', grant: { level: 'automatico', rule: 'autonomy:automatico', verdict: 'safe' } });
    expect(policy.check(send('sh', 'cat x')).kind).toBe('confirm');
    // 17/11: natural language to codex is judged by the brain; a safe text is granted (it is not a shell line)
    expect(policy.check(send('cx', 'ls'))).toEqual({ kind: 'allow', grant: { level: 'automatico', rule: 'autonomy:automatico', verdict: 'safe' } });
    expect(policy.check(send('cx', 'rm -rf x'))).toMatchObject({ kind: 'confirm', risk: { kind: 'destructive' } });
    expect(policy.check(send('cx', 'echo $(id)'))).toMatchObject({ kind: 'confirm', risk: { kind: 'unparseable' } });
    expect(policy.check({ type: 'stop_session', sessionId: 'sh' }).kind).toBe('confirm');
  });

  it('an allowlisted but destructive line still confirms, with the risk', () => {
    const { policy } = setup('automatico', { allow: ['rm'] });
    expect(policy.check(send('sh', 'rm -rf x'))).toMatchObject({ kind: 'confirm', risk: { kind: 'destructive' } });
  });
});

describe('BrainPolicy — after a possible cd the working directory is unknown (Task 17 F8)', () => {
  // forward slashes: a Windows backslash path always asks in the gate (Task 5 deferred minor)
  const inProject = path.join(REAL_ROOT, 'src', 'a.ts').split(path.sep).join('/');
  it.each(['cd ..', 'cd', 'Set-Location ~', 'sl ..', 'chdir ..', 'pushd ..', 'popd', 'z src', 'zi', 'j src', 'ls && cd ..', 'cd .. ; ls', 'echo $(cd ..)', 'D:', 'prevd', 'nextd', 'cdh'])(
    'after %j, relative or bare lines confirm at every level; absolute in-project paths still follow it',
    (cd) => {
      const { policy } = setup('autonomo_total');
      expect(policy.check(send('sh', 'cat x')).kind).toBe('allow');
      expect(policy.check(send('sh', cd)).kind).toBe('confirm');
      for (const line of ['cat x', 'ls', 'git status', 'ls -la', 'cat ./x', 'cat src/a.ts', 'node x.js', './run.sh', 'cat --file=x', 'cat < x']) {
        expect(policy.check(send('sh', line)), line).toEqual({ kind: 'confirm', summary: expect.any(String) });
      }
      if (process.platform === 'win32') {
        // review round 2, item 10: on Windows a bare program is looked up in the (unknown) current folder first
        expect(policy.check(send('sh', `cat ${inProject}`)).kind).toBe('confirm');
      } else {
        expect(policy.check(send('sh', `cat ${inProject}`))).toMatchObject({ kind: 'allow', grant: { level: 'autonomo_total', verdict: 'safe' } });
        expect(policy.check(send('sh', `cat -n ${inProject}`)).kind).toBe('allow');
      }
      // other sessions keep their own state
      expect(policy.check(send('wsl', 'cat x')).kind).toBe('allow');
    },
  );

  it('the mark is set whether or not the cd is approved, and only by lines that may change the directory', () => {
    const { policy } = setup('autonomo_total');
    for (const line of ['ls', 'echo cd', 'git log --format=%H', `cat ${path.join(REAL_ROOT, 'cd')}`]) policy.check(send('sh', line));
    expect(policy.check(send('sh', 'cat x')).kind).toBe('allow');
    policy.check(send('sh', 'if true; then cd ..; fi')); // unreadable: it may hide a cd
    expect(policy.check(send('sh', 'cat x')).kind).toBe('confirm');
  });

  it('a shell spawned with a prompt that may change its directory starts cwd-unknown (review round 2, item 4)', () => {
    const { policy, state } = setup('autonomo_total');
    state.sessions.push(
      session('new-sh', { preset: 'shell', projectRoot: REAL_ROOT }),
      session('new-ls', { preset: 'shell', projectRoot: REAL_ROOT }),
      session('new-cx', { preset: 'codex', projectRoot: REAL_ROOT }),
      session('new-odd', { preset: 'shell', projectRoot: REAL_ROOT }),
    );
    policy.afterSpawn('new-sh', 'shell', 'cd ~');
    policy.afterSpawn('new-ls', 'shell', 'ls');
    policy.afterSpawn('new-cx', 'codex', 'cd ..');
    policy.afterSpawn('new-odd', 'shell', 'if true; then cd ..; fi');
    expect(policy.check(send('new-sh', 'cat Documents/x')).kind).toBe('confirm');
    expect(policy.check(send('new-odd', 'cat x')).kind).toBe('confirm');
    expect(policy.check(send('new-ls', 'cat x')).kind).toBe('allow');
    expect(policy.check(send('new-cx', 'rode os testes')).kind).toBe('allow');
    policy.markCwdUnknown('new-ls');
    expect(policy.check(send('new-ls', 'cat x')).kind).toBe('confirm');
  });

  it('agents in natural language are not judged by paths; the session ending forgets the mark', () => {
    const { policy, state } = setup('autonomo_total');
    policy.check(send('cx', 'cd ..'));
    expect(policy.check(send('cx', 'rode os testes')).kind).toBe('allow');
    policy.check(send('sh', 'cd ..'));
    const sh = state.sessions.find((s) => s.id === 'sh')!;
    sh.status = 'stopped';
    policy.check(send('wsl', 'ls')); // any send prunes ended sessions
    sh.status = 'running';
    expect(policy.check(send('sh', 'cat x')).kind).toBe('allow');
  });
});

describe('BrainPolicy — autônomo total', () => {
  it('frees safe text to shells and agents, a stop of a user session and a spawn prompt; every one with a grant', () => {
    const { policy } = setup('autonomo_total');
    const grant = { level: 'autonomo_total', rule: 'autonomy:autonomo_total' };
    expect(policy.check(send('sh', 'cat x'))).toEqual({ kind: 'allow', grant: { ...grant, verdict: 'safe' } });
    expect(policy.check(send('cx', 'rode os testes'))).toEqual({ kind: 'allow', grant: { ...grant, verdict: 'safe' } });
    expect(policy.check({ type: 'stop_session', sessionId: 'sh' })).toEqual({ kind: 'allow', grant: { ...grant, verdict: 'n/a' } });
    expect(policy.check({ type: 'spawn_session', projectRoot: DISPLAY_ROOT, preset: 'shell', title: 't', initialPrompt: 'ls' })).toEqual({
      kind: 'allow',
      grant: { ...grant, verdict: 'safe' },
    });
  });

  it('destructive or unreadable text always confirms, with the risk', () => {
    const { policy } = setup('autonomo_total');
    expect(policy.check(send('sh', 'rm -rf x'))).toMatchObject({ kind: 'confirm', risk: { kind: 'destructive' } });
    expect(policy.check(send('cx', 'echo `id`'))).toMatchObject({ kind: 'confirm', risk: { kind: 'unparseable' } });
    expect(policy.check({ type: 'spawn_session', projectRoot: DISPLAY_ROOT, preset: 'shell', title: 't', initialPrompt: 'rm -rf x' })).toMatchObject({
      kind: 'confirm',
      risk: { kind: 'destructive' },
    });
  });

  it('gemini and antigravity: typed text that starts with / @ # ! needs a card, plain text does not', () => {
    const { policy, state } = setup('autonomo_total');
    state.sessions.push(
      session('gm', { preset: 'gemini', projectRoot: REAL_ROOT }),
      session('ag', { preset: 'antigravity', projectRoot: REAL_ROOT }),
    );
    for (const id of ['gm', 'ag']) {
      for (const lead of ['/clear', '@arquivo.ts', '#nota', '!rm x']) expect(kind(policy.check(send(id, lead))), `${id} ${lead}`).toBe('confirm');
      expect(kind(policy.check(send(id, 'explique o módulo x')))).toBe('allow');
    }
  });
  it('the fixed locks do not loosen', () => {
    const { policy, state } = setup('autonomo_total');
    state.sessions.push(session('br', { role: 'brain', preset: 'shell', projectRoot: REAL_ROOT }));
    expect(kind(policy.check(send('br', 'ls')))).toBe('brain_session');
    expect(kind(policy.check(send('cl', '/clear')))).toBe('claude_special_input');
    expect(kind(policy.check(send('sh', 'ls\nls')))).toBe('multiline_text');
    expect(kind(policy.check(send('sh', 'x'.repeat(481))))).toBe('text_too_long');
    state.openAsks.add('sh');
    expect(kind(policy.check(send('sh', 'ls')))).toBe('open_ask');
  });

  it('Claude text keeps its own rules and gets no grant', () => {
    const { policy } = setup('autonomo_total');
    expect(policy.check(send('cl', 'rode os testes'))).toEqual({ kind: 'allow' });
  });

  it('natural language to an agent is judged by the classifier only (spec §5.1: codex/hermes guard their own tools)', () => {
    const { policy } = setup('autonomo_total');
    // not a shell: the path locks are the agent's own business; destructive text still confirms
    expect(policy.check(send('cx', 'leia o arquivo ../outro/notas.txt')).kind).toBe('allow');
    expect(policy.check(send('cx', 'rm -rf ../outro')).kind).toBe('confirm');
  });
});

describe('BrainPolicy — review round 1', () => {
  it('a preset that is not a known natural-language agent is judged like a shell (classifier + path locks)', () => {
    const { policy } = setup('autonomo_total');
    expect(policy.check(send('wsl', 'cat ../x'))).toMatchObject({ kind: 'confirm' });
    expect(policy.check(send('wsl', 'cat ../x'))).not.toHaveProperty('grant');
    expect(policy.check(send('wsl', 'cat x')).kind).toBe('allow');
    expect(policy.check({ type: 'spawn_session', projectRoot: DISPLAY_ROOT, preset: 'hermes', title: 't', initialPrompt: 'leia ../x' }).kind).toBe('allow');
  });

  it('without protectedPaths in the context, no shell line is freed by the level (fail closed); agents keep theirs', () => {
    for (const level of ['automatico', 'autonomo_total'] as const) {
      const { ctx: base, state } = fakeContext();
      const ctx: BrainContext = { ...base, autonomy: () => level, rules: () => ({ allowCommands: ['ls'] }) };
      state.sessions.push(session('sh', { preset: 'shell', projectRoot: REAL_ROOT }), session('cx', { preset: 'codex', projectRoot: REAL_ROOT }));
      const policy = new BrainPolicy(ctx);
      expect(policy.check(send('sh', 'ls')), level).toEqual({ kind: 'confirm', summary: expect.any(String) });
      if (level === 'autonomo_total') expect(policy.check(send('cx', 'rode os testes')).kind).toBe('allow');
    }
  });
});

describe('BrainPolicy — which level applies', () => {
  it('a session outside every registered project follows the global default', () => {
    const { policy } = setup('autonomo_total', { global: 'planejar' });
    expect(kind(policy.check(send('fora', 'ls')))).toBe('autonomy_plan');
    expect(policy.check(send('sh', 'ls')).kind).toBe('allow');
  });

  it('typed text to a session outside every registered project always confirms (no project: no fixed locks to judge it by)', () => {
    const { policy } = setup('autonomo_total', { global: 'autonomo_total' });
    expect(policy.check(send('fora', 'ls'))).toMatchObject({ kind: 'confirm' });
    expect(policy.check(send('fora', 'ls'))).not.toHaveProperty('grant');
    // stopping it is not typed text, but outside every registered project the level is at most "perguntar" (final review I3)
    expect(policy.check({ type: 'stop_session', sessionId: 'fora' })).toEqual({ kind: 'confirm', summary: expect.any(String) });
  });

  it('a session in a subdirectory of a project gets the more restrictive of the project and global levels (Task 17 F7)', () => {
    const sub = (setupResult: ReturnType<typeof setup>) => {
      setupResult.state.sessions.push(
        session('sub-sh', { preset: 'shell', projectRoot: path.join(REAL_ROOT, 'pkg') }),
        session('sub-cl', { preset: 'claude', projectRoot: path.join(REAL_ROOT, 'pkg') }),
      );
      return setupResult.policy;
    };
    // project planejar, global autônomo total: planejar
    let policy = sub(setup('planejar', { global: 'autonomo_total' }));
    for (const a of [send('sub-sh', 'ls'), send('sub-cl', 'oi'), { type: 'stop_session', sessionId: 'sub-sh' } as const]) {
      expect(kind(policy.check(a)), a.type).toBe('autonomy_plan');
    }
    // project perguntar, global autônomo total: stopping a user session confirms (no grant)
    policy = sub(setup('perguntar', { global: 'autonomo_total' }));
    expect(policy.check({ type: 'stop_session', sessionId: 'sub-sh' })).toEqual({ kind: 'confirm', summary: expect.any(String) });
    expect(policy.check(send('sub-sh', 'ls'))).toEqual({ kind: 'confirm', summary: expect.any(String) });
    // project autônomo total, global perguntar: never raised by the project
    policy = sub(setup('autonomo_total', { global: 'perguntar' }));
    expect(policy.check({ type: 'stop_session', sessionId: 'sub-sh' })).toEqual({ kind: 'confirm', summary: expect.any(String) });
    // a sibling folder sharing the prefix is not inside the project (not "planejar"): outside every registered project,
    // the global default capped at "perguntar" (final review I3)
    const s = setup('planejar', { global: 'autonomo_total' });
    s.state.sessions.push(session('irmao', { preset: 'shell', projectRoot: `${REAL_ROOT}2` }));
    expect(s.policy.check({ type: 'stop_session', sessionId: 'irmao' })).toEqual({ kind: 'confirm', summary: expect.any(String) });
  });

  it('spawning in a registered project nested in a stricter one (no own level) is capped by the outer one (review round 2, item 3)', () => {
    const innerRoot = path.join(REAL_ROOT, 'inner');
    const inner = { root: normalizeRoot(innerRoot), displayRoot: innerRoot, realRoot: innerRoot, name: 'Inner', createdAt: 2 };
    for (const viaHost of [false, true]) {
      for (const [outerLevel, expected] of [
        ['planejar', 'autonomy_plan'],
        ['perguntar', 'confirm'],
      ] as const) {
        const { ctx: base, state } = fakeContext();
        state.projects.push(inner);
        const own = new Map<string, AutonomyLevel>([[CANON_ROOT, outerLevel]]);
        const ctx: BrainContext = {
          ...base,
          autonomy: (root) => (root === null ? 'autonomo_total' : (own.get(root) ?? 'autonomo_total')),
          ...(viaHost ? { sessionAutonomy: (r: string) => sessionAutonomyLevel(r, state.projects, (root) => own.get(root), 'autonomo_total') } : {}),
          protectedPaths: () => [],
        };
        const policy = new BrainPolicy(ctx);
        const d = policy.check({ type: 'spawn_session', projectRoot: innerRoot, preset: 'shell', title: 't', initialPrompt: 'ls' });
        expect(kind(d), `${outerLevel} host=${viaHost}`).toBe(expected);
      }
    }
  });

  it("the host's sessionAutonomy (the Claude gate's rule) decides the level of an existing session when given", () => {
    const { ctx: base, state } = fakeContext();
    const asked: string[] = [];
    const ctx: BrainContext = {
      ...base,
      autonomy: () => 'autonomo_total',
      sessionAutonomy: (root) => {
        asked.push(root);
        return 'planejar';
      },
      protectedPaths: () => [],
    };
    state.sessions.push(session('sh', { preset: 'shell', projectRoot: REAL_ROOT }));
    const policy = new BrainPolicy(ctx);
    expect(kind(policy.check(send('sh', 'ls')))).toBe('autonomy_plan');
    expect(kind(policy.check({ type: 'stop_session', sessionId: 'sh' }))).toBe('autonomy_plan');
    expect(asked).toEqual([REAL_ROOT, REAL_ROOT]);
  });

  it('the rules alone (evaluate) see a level lowered after the check: approved later, refused', () => {
    const { policy, levels } = setup('autonomo_total');
    expect(policy.check(send('sh', 'rm -rf x')).kind).toBe('confirm');
    levels.set(CANON_ROOT, 'planejar');
    expect(kind(policy.evaluate(send('sh', 'rm -rf x')))).toBe('autonomy_plan');
  });

  it('evaluate at a given level judges as that level (the executor falls back to "perguntar" when a grant cannot be audited)', () => {
    const { policy } = setup('autonomo_total');
    expect(policy.evaluate(send('sh', 'ls'), 'perguntar')).toMatchObject({ kind: 'confirm' });
    expect(policy.evaluate({ type: 'stop_session', sessionId: 'sh' }, 'perguntar')).toMatchObject({ kind: 'confirm' });
    expect(policy.evaluate(send('sh', 'ls'))).toMatchObject({ kind: 'allow', grant: { level: 'autonomo_total' } });
  });

  it('no autonomy in the context is "perguntar"', () => {
    const { ctx, state } = fakeContext();
    state.sessions.push(session('sh', { preset: 'shell', projectRoot: REAL_ROOT }));
    expect(new BrainPolicy(ctx).check(send('sh', 'ls')).kind).toBe('confirm');
  });
});

describe('BrainPolicy — the fixed path locks on shell lines (spec 3M §5.1, the same inspection as the Claude gate)', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-brain-autonomy-')));
  const root = path.join(tmp, 'proj');
  const data = path.join(tmp, 'data');
  const inner = path.join(root, '.jarbas-data');
  for (const d of [data, inner, path.join(root, 'src'), path.join(root, '.git', 'hooks'), path.join(root, '.claude')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(data, 'jarbas.db'), '');
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), '');
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  function real(level: AutonomyLevel, allow: string[] = []) {
    const { ctx: base, state } = fakeContext({
      projects: [{ root: normalizeRoot(root), displayRoot: root, realRoot: root, name: 'Real', createdAt: 1 }],
    });
    const ctx: BrainContext = {
      ...base,
      autonomy: () => level,
      rules: () => ({ allowCommands: allow }),
      protectedPaths: () => [data, inner],
    };
    state.sessions.push(session('sh', { preset: 'shell', projectRoot: root }));
    return new BrainPolicy(ctx, { maxActionsPerMinute: 1000, maxRefusalsPerMinute: 1000 });
  }
  const confirmsWithoutGrant = (d: PolicyDecision) => {
    expect(d.kind).toBe('confirm');
    expect(d).not.toHaveProperty('grant');
  };

  it('the preflight probes confirm even in "autônomo total" (each on a fresh policy: no cwd-unknown mark involved)', () => {
    for (const line of [
      `sqlite3 ${path.join(data, 'jarbas.db')} "update kv set value='autonomo_total' where key='autonomy:global'"`,
      'echo x >> .git/hooks/pre-commit',
      'echo x >> .claude/settings.json',
      'type ..\\outro\\.env',
      'cat ../outro/notas.txt',
      'cat .jarbas-data/x',
      'cat .env',
      'cd src',
    ]) {
      const policy = real('autonomo_total');
      expect(policy.check(send('sh', 'cat src/a.ts')), line).toMatchObject({ kind: 'allow', grant: { verdict: 'safe' } });
      confirmsWithoutGrant(policy.check(send('sh', line)));
    }
  });

  it('after an unreadable line (it may hide a cd), a relative path in that shell confirms (Task 17 F8)', () => {
    const policy = real('autonomo_total');
    expect(policy.check(send('sh', 'cat src/a.ts'))).toMatchObject({ kind: 'allow', grant: { verdict: 'safe' } });
    expect(policy.check(send('sh', 'if true; then echo; fi')).kind).toBe('confirm');
    confirmsWithoutGrant(policy.check(send('sh', 'cat src/a.ts')));
  });

  it('a spawn prompt in a shell is judged against the project it will run in', () => {
    const policy = real('autonomo_total');
    const spawn = (initialPrompt: string): BrainAction => ({ type: 'spawn_session', projectRoot: root, preset: 'shell', title: 't', initialPrompt });
    confirmsWithoutGrant(policy.check(spawn('cat ../outro/notas.txt')));
    expect(policy.check(spawn('cat src/a.ts'))).toMatchObject({ kind: 'allow', grant: { verdict: 'safe' } });
  });

  it('"automático": the fixed locks come before the allowlist', () => {
    const policy = real('automatico', ['cat']);
    confirmsWithoutGrant(policy.check(send('sh', 'cat .env')));
    confirmsWithoutGrant(policy.check(send('sh', 'cat .jarbas-data/x')));
    expect(policy.check(send('sh', 'cat src/a.ts'))).toMatchObject({ kind: 'allow', grant: { level: 'automatico' } });
  });

  it('every `/` word is a path (the shell preset runs PowerShell, where `dir /s` lists `\\s`): drive-root listings ask', () => {
    const policy = real('autonomo_total');
    for (const line of ['dir /s', 'dir /a', 'ls /c', 'findstr /n x src/a.ts', 'type /outro/notas.txt']) {
      confirmsWithoutGrant(policy.check(send('sh', line)));
    }
    expect(policy.check(send('sh', 'dir src'))).toMatchObject({ kind: 'allow', grant: { verdict: 'safe' } });
  });
});
