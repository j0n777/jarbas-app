import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BRAIN_PRESETS, type BrainAction, BrainPolicy, CONFIRM_TEXT_MAX, type PolicyDecision } from '../src/index';
import { CANON_ROOT, DISPLAY_ROOT, fakeContext, session } from './fake-context';

type Spawn = Extract<BrainAction, { type: 'spawn_session' }>;
const spawn = (over: Partial<Spawn> = {}): Spawn => ({ type: 'spawn_session', projectRoot: DISPLAY_ROOT, preset: 'claude', title: 'x', ...over });
const send = (sessionId: string, text = 'faça x') => ({ type: 'send_to_session', sessionId, text }) as const;
const code = (d: PolicyDecision) => (d.kind === 'refuse' ? d.code : d.kind);
const summary = (d: PolicyDecision) => (d.kind === 'confirm' ? d.summary : '');

afterEach(() => vi.restoreAllMocks());

describe('BrainPolicy read-only actions', () => {
  it('allows list_projects, list_sessions, notify_user and reading a known worker session', () => {
    const { ctx, state } = fakeContext();
    state.sessions.push(session('s1'));
    const policy = new BrainPolicy(ctx);
    expect(policy.check({ type: 'list_projects' })).toEqual({ kind: 'allow' });
    expect(policy.check({ type: 'list_sessions' })).toEqual({ kind: 'allow' });
    expect(policy.check({ type: 'notify_user', text: 'oi' })).toEqual({ kind: 'allow' });
    expect(policy.check({ type: 'read_session', sessionId: 's1' })).toEqual({ kind: 'allow' });
  });

  it('refuses reading unknown and brain-role sessions, with stable codes', () => {
    const { ctx, state } = fakeContext();
    state.sessions.push(session('br', { role: 'brain' }));
    const policy = new BrainPolicy(ctx);
    expect(code(policy.check({ type: 'read_session', sessionId: 'nope' }))).toBe('unknown_session');
    expect(code(policy.check({ type: 'read_session', sessionId: 'br' }))).toBe('brain_session');
  });
});

describe('BrainPolicy spawn_session paths (lexical only)', () => {
  it('matches the registered project by its display root or canonical root, lexically', () => {
    const { ctx } = fakeContext();
    const policy = new BrainPolicy(ctx);
    expect(policy.check(spawn())).toEqual({ kind: 'allow' });
    expect(policy.check(spawn({ projectRoot: CANON_ROOT }))).toEqual({ kind: 'allow' });
    expect(policy.check(spawn({ projectRoot: `${DISPLAY_ROOT}${path.sep}` }))).toEqual({ kind: 'allow' });
    expect(policy.matchProject(DISPLAY_ROOT)?.root).toBe(CANON_ROOT);
  });

  it('refuses an unregistered project or a subdirectory, telling the brain to ask the user', () => {
    const { ctx } = fakeContext();
    const policy = new BrainPolicy(ctx);
    for (const projectRoot of [path.join(DISPLAY_ROOT, 'sub'), path.resolve('/elsewhere')]) {
      const d = policy.check(spawn({ projectRoot }));
      expect(code(d)).toBe('unregistered_project');
      expect(d.kind === 'refuse' && d.reason).toMatch(/projeto não registrado.*peça ao usuário para registrar/);
    }
  });

  it('refuses relative, UNC, device and NUL paths without touching the filesystem', () => {
    const spies = [
      vi.spyOn(fs, 'realpathSync'),
      vi.spyOn(fs.realpathSync, 'native'),
      vi.spyOn(fs, 'statSync'),
      vi.spyOn(fs, 'lstatSync'),
      vi.spyOn(fs, 'existsSync'),
    ];
    const { ctx } = fakeContext();
    const policy = new BrainPolicy(ctx, { maxRefusalsPerMinute: 1000 });
    const bad = [
      '\\\\192.0.2.1\\s\\a',
      '//192.0.2.1/s/a',
      '\\\\?\\C:\\x',
      '\\\\.\\pipe\\x',
      '\\/server/share',
      '/\\server\\share',
      'relative/dir',
      '.',
      `${DISPLAY_ROOT}\0`,
      process.platform === 'win32' ? '\\rooted-no-drive' : 'C:\\x',
    ];
    const start = performance.now();
    for (const projectRoot of bad) expect(code(policy.check(spawn({ projectRoot }))), projectRoot).toBe('invalid_path');
    expect(performance.now() - start).toBeLessThan(250);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    // A valid lookup does not touch the filesystem either.
    expect(policy.check(spawn()).kind).toBe('allow');
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

describe('BrainPolicy spawn_session rules', () => {
  it('allows the four brain presets (without initial prompt) in a registered project', () => {
    expect([...BRAIN_PRESETS].sort()).toEqual(['antigravity', 'claude', 'codex', 'gemini', 'hermes', 'shell']);
    for (const preset of BRAIN_PRESETS) {
      const { ctx } = fakeContext();
      expect(new BrainPolicy(ctx).check(spawn({ preset }))).toEqual({ kind: 'allow' });
    }
  });

  it('refuses presets outside the allowlist', () => {
    const { ctx } = fakeContext();
    for (const preset of ['bash', 'Claude', 'claude ', '', 'constructor', '__proto__']) {
      expect(code(new BrainPolicy(ctx).check(spawn({ preset })))).toBe('preset_not_allowed');
    }
  });

  it('refuses titles that are empty after removing control characters', () => {
    const { ctx } = fakeContext();
    for (const title of ['   ', '\x1b[2J', '\u200b\t']) expect(code(new BrainPolicy(ctx).check(spawn({ title })))).toBe('empty_title');
  });

  it('allows an initial prompt for claude, but asks for confirmation for every other preset', () => {
    const { ctx } = fakeContext();
    const policy = new BrainPolicy(ctx);
    expect(policy.check(spawn({ initialPrompt: 'linha 1, linha 2' }))).toEqual({ kind: 'allow' });
    for (const preset of ['shell', 'codex', 'hermes', 'gemini', 'antigravity']) {
      const d = policy.check(spawn({ preset, initialPrompt: 'rode os testes\tagora' }));
      expect(d.kind).toBe('confirm');
      expect(summary(d)).toContain(preset);
      expect(summary(d)).toContain('Proj');
      expect(summary(d)).toContain('rode os testes⇥agora');
    }
  });

  it('refuses a claude initial prompt the claude preset would reject (cmd-unsafe characters, leading "-", too long)', () => {
    const { ctx } = fakeContext();
    const policy = new BrainPolicy(ctx);
    for (const initialPrompt of ['diga "oi"', '100%', 'pare!', 'a\rb', '--dangerously-skip-permissions', '  -x', 'x'.repeat(8001)]) {
      expect(code(policy.check(spawn({ initialPrompt }))), JSON.stringify(initialPrompt).slice(0, 40)).toBe('unsafe_initial_prompt');
    }
    // TUI special input is refused as an initial prompt too
    for (const initialPrompt of ['/exit', '#mem', '@.env']) expect(code(policy.check(spawn({ initialPrompt })))).toBe('claude_special_input');
    expect(policy.check(spawn({ initialPrompt: 'rode os testes e corrija' }))).toEqual({ kind: 'allow' });
    expect(policy.check(spawn({ initialPrompt: 'x'.repeat(8000) }))).toEqual({ kind: 'allow' });
  });

  it('applies the single-line and length rules to confirmed initial prompts', () => {
    const { ctx } = fakeContext();
    const policy = new BrainPolicy(ctx);
    expect(code(policy.check(spawn({ preset: 'codex', initialPrompt: 'a\nb' })))).toBe('multiline_text');
    expect(code(policy.check(spawn({ preset: 'codex', initialPrompt: 'a\rb' })))).toBe('multiline_text');
    expect(code(policy.check(spawn({ preset: 'codex', initialPrompt: 'x'.repeat(CONFIRM_TEXT_MAX + 1) })))).toBe('text_too_long');
    expect(code(policy.check(spawn({ preset: 'codex', initialPrompt: '\x07' })))).toBe('empty_text');
    const d = policy.check(spawn({ preset: 'codex', initialPrompt: 'y'.repeat(CONFIRM_TEXT_MAX) }));
    expect(summary(d)).toContain('y'.repeat(CONFIRM_TEXT_MAX));
  });

  it('refuses once maxBrainSessions active brain-created sessions exist', () => {
    const { ctx, state } = fakeContext();
    for (let i = 0; i < 5; i++) {
      state.sessions.push(session(`b${i}`));
      state.brainCreated.add(`b${i}`);
    }
    state.sessions.push(session('u1'), session('old', { status: 'done' }), session('old2', { status: 'stopped' }));
    state.brainCreated.add('old').add('old2');
    const policy = new BrainPolicy(ctx);
    expect(code(policy.check(spawn()))).toBe('too_many_sessions');
    state.sessions[0]!.status = 'error';
    expect(policy.check(spawn())).toEqual({ kind: 'allow' });
  });

  it('honours a custom maxBrainSessions', () => {
    const { ctx, state } = fakeContext();
    state.sessions.push(session('b1'));
    state.brainCreated.add('b1');
    expect(new BrainPolicy(ctx, { maxBrainSessions: 1 }).check(spawn()).kind).toBe('refuse');
  });
});

describe('BrainPolicy send_to_session', () => {
  it('allows multi-line text to an active claude session', () => {
    const { ctx, state } = fakeContext();
    state.sessions.push(session('c'), session('w', { status: 'stalled' }));
    const policy = new BrainPolicy(ctx);
    expect(policy.check(send('c', 'a\nb'))).toEqual({ kind: 'allow' });
    expect(policy.check(send('w'))).toEqual({ kind: 'allow' });
  });

  it('shells: every line to any shell (brain-created or not) is confirmed, single-line, shown in full', () => {
    const { ctx, state } = fakeContext();
    state.sessions.push(session('bs', { preset: 'shell' }), session('us', { preset: 'shell' }));
    state.brainCreated.add('bs');
    const policy = new BrainPolicy(ctx);
    for (const id of ['bs', 'us']) {
      const d = policy.check(send(id, 'ls -la'));
      expect(d.kind).toBe('confirm');
      expect(summary(d)).toContain('ls -la');
      expect(code(policy.check(send(id, 'ls\nrm -rf x')))).toBe('multiline_text');
      expect(code(policy.check(send(id, 'ls\r')))).toBe('multiline_text');
      expect(code(policy.check(send(id, 'x'.repeat(CONFIRM_TEXT_MAX + 1))))).toBe('text_too_long');
    }
  });

  it('shells: spawning without an initial prompt stays allowed; with one it is confirmed', () => {
    const { ctx } = fakeContext();
    const policy = new BrainPolicy(ctx);
    expect(policy.check(spawn({ preset: 'shell' }))).toEqual({ kind: 'allow' });
    expect(policy.check(spawn({ preset: 'shell', initialPrompt: 'ls' })).kind).toBe('confirm');
  });

  it('claude: refuses text whose first non-whitespace character is !, /, # or @ (TUI special input)', () => {
    const { ctx, state } = fakeContext();
    state.sessions.push(session('c'));
    const policy = new BrainPolicy(ctx);
    for (const text of ['!rm -rf x', '/exit', '# lembre disso', '@.env', '   /clear', '\t!ls', '\x1b[31m/model', '​@x', '\n/exit']) {
      const d = policy.check(send('c', text));
      expect(code(d), JSON.stringify(text)).toBe('claude_special_input');
    }
    // only the leading character counts
    for (const text of ['olhe o arquivo @src/a.ts', 'rode a/b', 'isso é #1', 'oi!']) expect(policy.check(send('c', text))).toEqual({ kind: 'allow' });
    // other presets are not judged by this rule (they are confirmed)
    state.sessions.push(session('cx', { preset: 'codex' }));
    expect(policy.check(send('cx', '/exit')).kind).toBe('confirm');
  });

  it('claude: refuses sends while the session is not idle (turn in flight or no Stop seen yet)', () => {
    const { ctx, state } = fakeContext();
    state.sessions.push(session('c'), session('cx', { preset: 'codex' }));
    state.busy.add('c').add('cx');
    const policy = new BrainPolicy(ctx);
    const d = policy.check(send('c'));
    expect(code(d)).toBe('session_busy');
    expect(d.kind === 'refuse' && d.reason).toMatch(/ocupada/);
    // only claude sessions are gated on idleness (the others are confirmed by the user)
    expect(policy.check(send('cx')).kind).toBe('confirm');
    state.busy.delete('c');
    expect(policy.check(send('c'))).toEqual({ kind: 'allow' });
  });

  it('refuses unknown and finished sessions', () => {
    const { ctx, state } = fakeContext();
    state.sessions.push(session('d', { status: 'done' }), session('st', { status: 'stopped' }), session('e', { status: 'error' }));
    const policy = new BrainPolicy(ctx);
    expect(code(policy.check(send('nope')))).toBe('unknown_session');
    for (const id of ['d', 'st', 'e']) expect(code(policy.check(send(id)))).toBe('session_finished');
  });

  it('refuses while a permission ask is open (or the session waits for the user)', () => {
    const { ctx, state } = fakeContext();
    state.sessions.push(session('c'), session('w', { status: 'waiting_user' }));
    state.openAsks.add('c');
    const policy = new BrainPolicy(ctx);
    const d = policy.check(send('c'));
    expect(code(d)).toBe('open_ask');
    expect(d.kind === 'refuse' && d.reason).toMatch(/pergunta de permissão aberta.*attach/);
    expect(code(policy.check(send('w')))).toBe('open_ask');
  });

  it('asks for confirmation for codex, hermes and any preset whose prompts Jarbas cannot see', () => {
    const { ctx, state } = fakeContext();
    state.sessions.push(session('cx', { preset: 'codex' }), session('hm', { preset: 'hermes' }), session('zz', { preset: 'other' }));
    const policy = new BrainPolicy(ctx);
    for (const id of ['cx', 'hm', 'zz']) expect(policy.check(send(id)).kind).toBe('confirm');
  });

  it('confirmed sends are single-line, at most CONFIRM_TEXT_MAX chars, and shown in full', () => {
    const { ctx, state } = fakeContext();
    state.sessions.push(session('cx', { preset: 'codex', title: 'a\x1b[2Jb'.repeat(50) }));
    const policy = new BrainPolicy(ctx);
    expect(code(policy.check(send('cx', 'sim\nrm -rf /')))).toBe('multiline_text');
    expect(code(policy.check(send('cx', 'x'.repeat(CONFIRM_TEXT_MAX + 1))))).toBe('text_too_long');
    const exact = `${'z'.repeat(CONFIRM_TEXT_MAX - 4)}\tq\x07é`;
    const d = policy.check(send('cx', exact));
    expect(d.kind).toBe('confirm');
    expect(summary(d)).toContain(`${'z'.repeat(CONFIRM_TEXT_MAX - 4)}⇥qé`);
    expect(summary(d)).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
    expect(summary(d).length).toBeLessThanOrEqual(1000);
  });

  it('refuses sessions with role brain', () => {
    const { ctx, state } = fakeContext();
    state.sessions.push(session('br', { role: 'brain' }));
    expect(code(new BrainPolicy(ctx).check(send('br')))).toBe('brain_session');
  });

  it('refuses text that is empty after removing control characters', () => {
    const { ctx, state } = fakeContext();
    state.sessions.push(session('c'));
    const policy = new BrainPolicy(ctx);
    for (const text of ['', '   ', '\x1b[31m\x07\x00', '\u200b\u202e\r\n']) expect(code(policy.check(send('c', text)))).toBe('empty_text');
  });
});

describe('BrainPolicy stop_session', () => {
  it('allows stopping sessions the brain created and asks to stop user sessions', () => {
    const { ctx, state } = fakeContext();
    state.sessions.push(session('b'), session('u'));
    state.brainCreated.add('b');
    const policy = new BrainPolicy(ctx);
    expect(policy.check({ type: 'stop_session', sessionId: 'b' })).toEqual({ kind: 'allow' });
    const d = policy.check({ type: 'stop_session', sessionId: 'u' });
    expect(d.kind).toBe('confirm');
    expect(summary(d).length).toBeLessThanOrEqual(1000);
  });

  it('refuses unknown, finished and brain-role sessions', () => {
    const { ctx, state } = fakeContext();
    state.sessions.push(session('d', { status: 'done' }), session('br', { role: 'brain' }));
    state.brainCreated.add('d');
    const policy = new BrainPolicy(ctx);
    for (const id of ['nope', 'd', 'br']) expect(policy.check({ type: 'stop_session', sessionId: id }).kind).toBe('refuse');
  });
});

describe('BrainPolicy rate limit', () => {
  it('refuses beyond maxActionsPerMinute allowed/confirmed actions in 60 s, then recovers', () => {
    const { ctx, state } = fakeContext();
    state.sessions.push(session('u'));
    const policy = new BrainPolicy(ctx);
    for (let i = 0; i < 29; i++) expect(policy.check({ type: 'list_sessions' }).kind).toBe('allow');
    expect(policy.check({ type: 'stop_session', sessionId: 'u' }).kind).toBe('confirm'); // confirms count too
    const d = policy.check({ type: 'list_projects' });
    expect(code(d)).toBe('rate_limit');
    expect(d.kind === 'refuse' && d.reason).toMatch(/limite de ações/);
    state.clock += 59_999;
    expect(policy.check({ type: 'list_projects' }).kind).toBe('refuse');
    state.clock += 1;
    expect(policy.check({ type: 'list_projects' }).kind).toBe('allow');
  });

  it('does not count refusals against the action limit', () => {
    const { ctx } = fakeContext();
    const policy = new BrainPolicy(ctx, { maxActionsPerMinute: 2 });
    for (let i = 0; i < 10; i++) expect(policy.check({ type: 'read_session', sessionId: 'nope' }).kind).toBe('refuse');
    expect(policy.check({ type: 'list_sessions' }).kind).toBe('allow');
    expect(policy.check({ type: 'list_sessions' }).kind).toBe('allow');
    expect(policy.check({ type: 'list_sessions' }).kind).toBe('refuse');
  });

  it('evaluate() applies the rules without recording an action', () => {
    const { ctx } = fakeContext();
    const policy = new BrainPolicy(ctx, { maxActionsPerMinute: 1 });
    for (let i = 0; i < 5; i++) expect(policy.evaluate({ type: 'list_sessions' })).toEqual({ kind: 'allow' });
    expect(policy.check({ type: 'list_sessions' }).kind).toBe('allow');
    expect(policy.check({ type: 'list_sessions' }).kind).toBe('refuse');
  });

  it('a clock that goes backwards cannot reset the window', () => {
    const { ctx, state } = fakeContext();
    const policy = new BrainPolicy(ctx, { maxActionsPerMinute: 1 });
    expect(policy.check({ type: 'list_sessions' }).kind).toBe('allow');
    state.clock -= 120_000;
    expect(policy.check({ type: 'list_sessions' }).kind).toBe('refuse');
  });
});

describe('BrainPolicy refusal budget', () => {
  it('after 60 refusals in a minute every action is refused for the rest of the window', () => {
    const { ctx, state } = fakeContext();
    const policy = new BrainPolicy(ctx);
    for (let i = 0; i < 59; i++) expect(code(policy.check(spawn({ projectRoot: `rel${i}` })))).toBe('invalid_path');
    expect(policy.check({ type: 'list_sessions' }).kind).toBe('allow');
    expect(code(policy.check(spawn({ projectRoot: 'rel' })))).toBe('invalid_path'); // 60th
    expect(code(policy.check({ type: 'list_sessions' }))).toBe('refusal_budget');
    state.clock += 30_000;
    expect(code(policy.check({ type: 'list_sessions' }))).toBe('refusal_budget');
    state.clock += 30_000;
    expect(policy.check({ type: 'list_sessions' }).kind).toBe('allow');
  });

  it('refusals older than a minute leave the budget', () => {
    const { ctx, state } = fakeContext();
    const policy = new BrainPolicy(ctx, { maxRefusalsPerMinute: 2 });
    expect(policy.check(spawn({ projectRoot: 'rel' })).kind).toBe('refuse');
    state.clock += 60_000;
    expect(policy.check(spawn({ projectRoot: 'rel' })).kind).toBe('refuse');
    expect(policy.check({ type: 'list_sessions' }).kind).toBe('allow');
  });

  it('recordRefusal() lets the executor count its own refusals (bad args, unknown tools)', () => {
    const { ctx } = fakeContext();
    const policy = new BrainPolicy(ctx, { maxRefusalsPerMinute: 2 });
    policy.recordRefusal();
    expect(policy.lockedOut()).toBe(false);
    policy.recordRefusal();
    expect(policy.lockedOut()).toBe(true);
    expect(code(policy.check({ type: 'list_sessions' }))).toBe('refusal_budget');
  });
});
