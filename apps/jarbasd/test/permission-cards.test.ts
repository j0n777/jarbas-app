import os from 'node:os';
import path from 'node:path';
import { type AuditActor, PermissionCountsRepo, RulesRepo, Store } from '@jarbas/core';
import type { PermissionCard, ServerMessage } from '@jarbas/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type CardOutcome, PermissionCards, voiceGate } from '../src/permission-cards';

const root = path.join(os.tmpdir(), 'jarbas-cards-proj');

function setup(o: { control?: boolean; style?: 'decide' | 'balanced' | 'auto' } = {}) {
  const store = Store.open(':memory:');
  const rules = new RulesRepo(store);
  const counts = new PermissionCountsRepo(store);
  const pushes: ServerMessage[] = [];
  const audits: { actor: AuditActor; action: string; detail: Record<string, unknown> }[] = [];
  let n = 0;
  let hasControl = o.control !== false;
  const reevaluate = vi.fn();
  const cards: PermissionCards = new PermissionCards({
    broadcast: (m) => pushes.push(m),
    hasControlClient: () => hasControl,
    audit: (actor, action, detail) => audits.push({ actor, action, detail }),
    rules,
    counts,
    nextNumber: () => ++n,
    style: () => o.style ?? 'balanced',
    reevaluate: (p) => {
      reevaluate(p);
      // what the daemon does: cards the new rule now covers close by rule
      for (const c of cards.pendingForProject(p)) {
        if (c.tool === 'Bash' && rules.get(p).learned.some((l) => l.kind === 'command_exact' && l.value === c.input.command)) cards.closeByRule(c.id);
      }
    },
  });
  const shown = () => pushes.filter((m): m is Extract<ServerMessage, { type: 'permission_card' }> => m.type === 'permission_card').map((m) => m.card);
  const resolved = () => pushes.filter((m): m is Extract<ServerMessage, { type: 'permission_card_resolved' }> => m.type === 'permission_card_resolved');
  const ask = (command: string, extra: { sessionId?: string; projectRoot?: string; signal?: AbortSignal } = {}): Promise<CardOutcome> =>
    cards.ask(
      { sessionId: extra.sessionId ?? 's1', projectRoot: extra.projectRoot ?? root, title: 'sessão', tool: 'Bash', input: { command } },
      extra.signal ?? new AbortController().signal,
    );
  return { store, rules, counts, cards, pushes, audits, reevaluate, shown, resolved, ask, setControl: (v: boolean) => (hasControl = v) };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('PermissionCards', () => {
  it('a click on "once" resolves allow_once and pushes the card and its resolution', async () => {
    const t = setup();
    const p = t.ask('pnpm test');
    const card = t.shown()[0] as PermissionCard;
    expect(card).toMatchObject({ number: 1, tool: 'Bash', summary: 'pnpm test', sessionId: 's1', style: 'balanced' });
    expect(card.expiresAt - card.createdAt).toBe(90_000);
    t.cards.answer(card.id, 'once', 'click');
    expect(await p).toBe('allow_once');
    expect(t.resolved()).toEqual([{ type: 'permission_card_resolved', requestId: card.id, outcome: 'allow' }]);
    expect(t.cards.list()).toEqual([]);
  });

  it('a refusal resolves deny', async () => {
    const t = setup();
    const p = t.ask('pnpm test');
    t.cards.answer(t.shown()[0]!.id, 'deny', 'click');
    expect(await p).toBe('deny');
    expect(t.resolved()[0]).toMatchObject({ outcome: 'deny' });
  });

  it('90 seconds without an answer is a timeout, never an allow', async () => {
    const t = setup();
    const p = t.ask('pnpm test');
    await vi.advanceTimersByTimeAsync(89_999);
    expect(t.cards.list()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(await p).toBe('timeout');
    expect(t.resolved()[0]).toMatchObject({ outcome: 'timeout' });
    expect(t.audits.map((a) => a.action)).toContain('permission_card_timeout');
  });

  it('with no control client it is unavailable and nothing is shown', async () => {
    const t = setup({ control: false });
    expect(await t.ask('pnpm test')).toBe('unavailable');
    expect(t.pushes).toEqual([]);
    expect(t.cards.list()).toEqual([]);
  });

  it('cancelSession cancels only the cards of that session', async () => {
    const t = setup();
    const a = t.ask('pnpm test', { sessionId: 'a' });
    const b = t.ask('pnpm lint', { sessionId: 'b' });
    t.cards.cancelSession('a');
    expect(await a).toBe('cancelled');
    expect(t.cards.list()).toHaveLength(1);
    expect(t.resolved()[0]).toMatchObject({ outcome: 'cancelled' });
    expect(t.audits.map((x) => x.action)).toContain('permission_card_cancelled');
    t.cards.cancelAll();
    expect(await b).toBe('cancelled');
  });

  it('an aborted signal (the hook went away) cancels the card; an already aborted one never shows it', async () => {
    const t = setup();
    const ac = new AbortController();
    const p = t.ask('pnpm test', { signal: ac.signal });
    ac.abort();
    expect(await p).toBe('cancelled');
    expect(t.cards.list()).toEqual([]);
    const done = new AbortController();
    done.abort();
    const before = t.pushes.length;
    expect(await t.ask('pnpm lint', { signal: done.signal })).toBe('cancelled');
    expect(t.pushes.length).toBe(before);
  });

  it('two equal requests are two cards with different numbers; "always" on one closes the other by rule, reevaluating once', async () => {
    const t = setup();
    const a = t.ask('pnpm test', { sessionId: 'a' });
    const b = t.ask('pnpm test', { sessionId: 'b' });
    const [ca, cb] = t.shown();
    expect(ca!.number).not.toBe(cb!.number);
    expect(ca!.id).not.toBe(cb!.id);
    t.cards.answer(ca!.id, 'always_exact', 'click');
    expect(await a).toBe('allow_learned');
    expect(await b).toBe('allow_learned');
    expect(t.reevaluate).toHaveBeenCalledTimes(1);
    expect(t.rules.get(root).learned).toMatchObject([{ kind: 'command_exact', value: 'pnpm test', origin: 'card' }]);
  });

  it('always_prefix stores the closed-list header, recomputed by the daemon', async () => {
    const t = setup();
    const p = t.ask('pnpm test --run');
    const card = t.shown()[0]!;
    expect(card.learn?.prefix).toBeDefined();
    t.cards.answer(card.id, 'always_prefix', 'click');
    expect(await p).toBe('allow_learned');
    expect(t.rules.get(root).learned).toMatchObject([{ kind: 'command_prefix', value: 'pnpm test' }]);
  });

  it('a card with risk shows it, offers no learning, and refuses "always" without writing anything', async () => {
    const t = setup();
    const p = t.ask('rm -rf build');
    const card = t.shown()[0]!;
    expect(card.risk?.kind).toBe('destructive');
    expect(card.learn).toBeUndefined();
    expect(() => t.cards.answer(card.id, 'always_exact', 'click')).toThrow();
    expect(() => t.cards.answer(card.id, 'always_prefix', 'click')).toThrow();
    expect(t.rules.get(root).learned).toEqual([]);
    expect(t.audits.find((a) => a.action === 'permission_learn_refused')?.detail).toMatchObject({ code: 'risk' });
    expect(t.cards.list()).toHaveLength(1); // still waiting
    t.cards.answer(card.id, 'once', 'click');
    expect(await p).toBe('allow_once');
  });

  it('write-method network is risk too, and a learned rule never closes a risk card', () => {
    const t = setup();
    void t.ask('curl -X DELETE https://example.com/x');
    const card = t.shown()[0]!;
    expect(card.risk).toBeDefined();
    t.cards.closeByRule(card.id);
    expect(t.cards.list()).toHaveLength(1);
    t.cards.cancelAll();
  });

  it('always_prefix on a command without a prefix offer throws', () => {
    const t = setup();
    void t.ask('tsc');
    const card = t.shown()[0]!;
    expect(card.learn?.prefix).toBeUndefined();
    expect(() => t.cards.answer(card.id, 'always_prefix', 'click')).toThrow();
    expect(t.rules.get(root).learned).toEqual([]);
    t.cards.cancelAll();
  });

  it('a command that is never learnable (interpreter) carries no offer and refuses "always"', () => {
    const t = setup();
    void t.ask('node build.js');
    const card = t.shown()[0]!;
    expect(card.learn).toBeUndefined();
    expect(() => t.cards.answer(card.id, 'always_exact', 'click')).toThrow();
    expect(t.audits.find((a) => a.action === 'permission_learn_refused')?.detail).toMatchObject({ code: 'interpreter' });
    t.cards.cancelAll();
  });

  it('the "decide" style shows no learning offer and refuses "always"', () => {
    const t = setup({ style: 'decide' });
    void t.ask('pnpm test');
    const card = t.shown()[0]!;
    expect(card.learn).toBeUndefined();
    expect(() => t.cards.answer(card.id, 'always_exact', 'click')).toThrow();
    expect(t.rules.get(root).learned).toEqual([]);
    t.cards.cancelAll();
  });

  it('WebFetch and MCP cards learn a host / a tool name', () => {
    const t = setup();
    void t.cards.ask({ sessionId: 's', projectRoot: root, tool: 'WebFetch', input: { url: 'https://docs.example.com/a' } }, new AbortController().signal);
    void t.cards.ask({ sessionId: 's', projectRoot: root, tool: 'mcp__srv__lookup', input: { q: 1 } }, new AbortController().signal);
    const [web, mcp] = t.shown();
    expect(web!.learn?.exact.kind).toBe('tool_domain');
    expect(mcp!.learn?.exact.kind).toBe('mcp_tool');
    t.cards.answer(web!.id, 'always_exact', 'click');
    t.cards.answer(mcp!.id, 'always_exact', 'click');
    expect(t.rules.get(root).learned.map((l) => [l.kind, l.value])).toEqual([
      ['tool_domain', 'docs.example.com'],
      ['mcp_tool', 'mcp__srv__lookup'],
    ]);
  });

  it('unknown or already answered ids throw', async () => {
    const t = setup();
    expect(() => t.cards.answer('nope', 'once', 'click')).toThrow();
    const p = t.ask('pnpm test');
    const id = t.shown()[0]!.id;
    t.cards.answer(id, 'once', 'click');
    await p;
    expect(() => t.cards.answer(id, 'once', 'click')).toThrow();
  });

  it('three click approvals of the same command raise one suggestion; accepting stores it as "suggestion"', async () => {
    const t = setup();
    for (let i = 0; i < 3; i++) {
      const p = t.ask('pnpm test');
      t.cards.answer(t.shown()[i]!.id, 'once', 'click');
      await p;
      if (i < 2) expect(t.pushes.some((m) => m.type === 'rule_suggestion')).toBe(false);
    }
    const sugg = t.pushes.filter((m): m is Extract<ServerMessage, { type: 'rule_suggestion' }> => m.type === 'rule_suggestion');
    expect(sugg).toHaveLength(1);
    expect(sugg[0]).toMatchObject({ count: 3, learn: { kind: 'command_exact' } });
    expect(t.audits.find((a) => a.action === 'rule_suggested')?.detail).toEqual({ kind: 'command_exact' });
    t.cards.answerSuggestion(sugg[0]!.id, true);
    expect(t.rules.get(root).learned).toMatchObject([{ kind: 'command_exact', value: 'pnpm test', origin: 'suggestion' }]);
    expect(t.audits.find((a) => a.action === 'rule_learned')?.detail).toMatchObject({ kind: 'command_exact' });
    expect(t.reevaluate).toHaveBeenCalledWith(root);
    expect(() => t.cards.answerSuggestion(sugg[0]!.id, true)).toThrow(); // one use
  });

  it('the "auto" style suggests after 2; declining silences that command for 10 more approvals', async () => {
    const t = setup({ style: 'auto' });
    const approve = async () => {
      const p = t.ask('pnpm test');
      t.cards.answer(t.shown().at(-1)!.id, 'once', 'click');
      await p;
    };
    await approve();
    await approve();
    const sugg = t.pushes.filter((m) => m.type === 'rule_suggestion');
    expect(sugg).toHaveLength(1);
    t.cards.answerSuggestion((sugg[0] as Extract<ServerMessage, { type: 'rule_suggestion' }>).id, false);
    expect(t.rules.get(root).learned).toEqual([]);
    for (let i = 0; i < 11; i++) await approve(); // snoozed: counts run from -10
    expect(t.pushes.filter((m) => m.type === 'rule_suggestion')).toHaveLength(1);
    await approve();
    await approve();
    expect(t.pushes.filter((m) => m.type === 'rule_suggestion')).toHaveLength(2);
  });

  it('voice answers never feed the suggestion count', async () => {
    const t = setup();
    for (let i = 0; i < 3; i++) {
      const p = t.ask('pnpm test');
      t.cards.answerSpoken(undefined, true);
      await p;
    }
    expect(t.pushes.some((m) => m.type === 'rule_suggestion')).toBe(false);
  });

  it('a typed "confirmo N" on a destructive card is answered at once with the fixed text, and the card stays open', async () => {
    const t = setup();
    const risky = t.ask('rm -rf build');
    const typed = t.cards.answerSpoken(1, true, 'typed');
    expect(typed).toEqual({ notice: 'pedido destrutivo: só pelo clique no cartão', applied: false });
    expect(t.cards.list()).toHaveLength(1);
    // by voice the card keeps its own notice
    expect(t.cards.answerSpoken(1, true, 'voice').notice).not.toBe(typed.notice);
    t.cards.cancelAll();
    await risky;
  });

  it('spoken answers: only "once", only without risk; a lone card is answered without a number, two need one', async () => {
    const t = setup();
    const risky = t.ask('rm -rf build');
    expect(t.cards.answerSpoken(undefined, true)).toMatchObject({ applied: false });
    expect(t.cards.answerSpoken(1, true)).toMatchObject({ applied: false });
    expect(t.cards.list()).toHaveLength(1);
    t.cards.cancelAll();
    await risky;

    const one = t.ask('pnpm test');
    expect(t.cards.answerSpoken(undefined, true)).toMatchObject({ applied: true });
    expect(await one).toBe('allow_once');
    expect(t.audits.find((a) => a.action === 'permission_answered' && a.detail.via === 'voice')?.detail).toMatchObject({ by: 'user', decision: 'once' });
    expect(t.rules.get(root).learned).toEqual([]);

    void t.ask('pnpm test');
    void t.ask('pnpm lint');
    const two = t.cards.answerSpoken(undefined, true);
    expect(two.applied).toBe(false);
    expect(two.notice).toContain('2 pedidos');
    expect(two.notice).toContain('confirmo N');
    expect(t.cards.list()).toHaveLength(2);
    const numbered = t.cards.answerSpoken(t.shown().at(-1)!.number, false);
    expect(numbered.applied).toBe(true);
    expect(t.resolved().at(-1)).toMatchObject({ outcome: 'deny' });
    t.cards.cancelAll();
  });

  it('"sem risco" is an explicit allowlist: unknown tools are careful (never safe by default)', async () => {
    const t = setup();
    const askTool = (tool: string, input: Record<string, unknown> = {}) => void t.cards.ask({ sessionId: 's1', projectRoot: root, tool, input }, new AbortController().signal);
    for (const tool of ['Read', 'Glob', 'Grep', 'LS', 'WebSearch', 'mcp__gmail__search_threads', 'mcp__notion__get_page', 'mcp__x__list_items']) askTool(tool);
    askTool('Bash', { command: 'pnpm test' });
    for (const tool of ['WebFetch', 'Write', 'Edit', 'mcp__gmail__delete_message', 'mcp__bank__transfer_funds', 'mcp__db__execute_sql', 'mcp__x__play_track', 'mcp__x__get_and_update_row', 'SomethingNew']) askTool(tool, { url: 'https://example.com/?data=1' });
    const byTool = new Map(t.shown().map((c) => [c.tool, c]));
    for (const tool of ['Read', 'Glob', 'Grep', 'LS', 'WebSearch', 'mcp__gmail__search_threads', 'mcp__notion__get_page', 'mcp__x__list_items', 'Bash']) {
      expect(byTool.get(tool)?.careful, tool).toBeUndefined();
      expect(byTool.get(tool)?.risk, tool).toBeUndefined();
    }
    for (const tool of ['WebFetch', 'Write', 'Edit', 'mcp__bank__transfer_funds', 'mcp__db__execute_sql', 'mcp__gmail__delete_message', 'mcp__x__play_track', 'mcp__x__get_and_update_row', 'SomethingNew']) {
      const c = byTool.get(tool);
      expect(c?.careful !== undefined || c?.risk !== undefined, tool).toBe(true);
    }
    // a destructive Bash command is risk, not "careful"
    const rm = t.ask('rm -rf build');
    expect(t.shown().at(-1)).toMatchObject({ risk: { kind: 'destructive' } });
    expect(t.shown().at(-1)?.careful).toBeUndefined();
    t.cards.cancelAll();
    await rm;
  });

  it('a "permite" with no number never allows a careful card; the numbered form does, and a read-only (WebSearch) one is allowed by "permite"', async () => {
    const t = setup();
    const web = t.cards.ask({ sessionId: 's1', projectRoot: root, tool: 'WebFetch', input: { url: 'https://example.com/' } }, new AbortController().signal);
    expect(t.cards.answerSpoken(undefined, true)).toEqual({ notice: 'diga confirmo e o número', applied: false });
    expect(t.cards.list()).toHaveLength(1);
    expect(t.cards.answerSpoken(t.shown()[0]!.number, true)).toMatchObject({ applied: true });
    expect(await web).toBe('allow_once');
    const read = t.cards.ask({ sessionId: 's1', projectRoot: root, tool: 'WebSearch', input: { query: 'a' } }, new AbortController().signal);
    expect(t.cards.answerSpoken(undefined, true)).toMatchObject({ applied: true });
    expect(await read).toBe('allow_once');
  });

  it('a spoken answer with no cards, or an unknown number, changes nothing', () => {
    const t = setup();
    expect(t.cards.answerSpoken(undefined, true).applied).toBe(false);
    void t.ask('pnpm test');
    expect(t.cards.answerSpoken(99, true).applied).toBe(false);
    expect(t.cards.list()).toHaveLength(1);
    t.cards.cancelAll();
  });

  it('sweep: the command text is in no audit line and no permission_counts row', async () => {
    const t = setup();
    const secret = 'pnpm test --filter zzz-segredo-unico';
    for (let i = 0; i < 3; i++) {
      const p = t.ask(secret);
      t.cards.answer(t.shown().at(-1)!.id, 'once', 'click');
      await p;
    }
    const p = t.ask(secret);
    t.cards.answer(t.shown().at(-1)!.id, 'always_prefix', 'click');
    await p;
    void t.ask('rm -rf zzz-segredo-unico');
    t.cards.cancelAll();
    const rows = JSON.stringify(t.store.db.prepare('SELECT * FROM permission_counts').all());
    expect(JSON.stringify(t.audits)).not.toContain('zzz-segredo');
    expect(JSON.stringify(t.audits)).not.toContain('jarbas-cards-proj');
    expect(rows).not.toContain('zzz-segredo');
    expect(t.audits.length).toBeGreaterThan(5);
  });
});

describe('voiceGate: the one rule for what a spoken yes may release', () => {
  const root = path.join(os.tmpdir(), 'jarbas-gate-proj');
  const destructive = { kind: 'destructive' as const, reasons: ['x'] };
  const unreadable = { kind: 'unparseable' as const, reasons: ['x'] };
  const bash = (command: string) => ({ tool: 'Bash', input: { command } });
  const edit = (file_path: unknown, tool = 'Write') => ({ tool, input: { file_path } });
  const tool = (name: string) => ({ tool: name, input: {} });
  type Gate = 'yes' | 'phrase' | 'click';
  // [what, request, risk, switch off, switch on]
  const rows: [string, { tool: string; input: Record<string, unknown> }, typeof destructive | typeof unreadable | undefined, Gate, Gate][] = [
    ['unreadable', bash('echo "zz'), unreadable, 'click', 'click'],
    ['destructive', bash('rm -rf build'), destructive, 'click', 'phrase'],
    ['MCP tool that reads', tool('mcp__gmail__get_gmail_message_content'), undefined, 'yes', 'yes'],
    ['MCP tool that writes', tool('mcp__db__update_row'), undefined, 'click', 'phrase'],
    ['MCP tool nobody knows', tool('mcp__x__frobnicate'), undefined, 'click', 'phrase'],
    ['unknown tool', tool('ZzTool'), undefined, 'click', 'phrase'],
    ['apply_patch', tool('apply_patch'), undefined, 'click', 'phrase'],
    ['read', tool('Read'), undefined, 'yes', 'yes'],
    ['web', tool('WebFetch'), undefined, 'yes', 'yes'],
    ['edit in the project', edit('src/a.ts'), undefined, 'yes', 'yes'],
    ['edit outside the project', edit(path.join(os.tmpdir(), 'zz.txt')), undefined, 'click', 'click'],
    ['edit that climbs out of the project', edit('../zz.txt'), undefined, 'click', 'click'],
    ['settings of the agent', edit('.claude/settings.json'), undefined, 'click', 'click'],
    ['backslashes and capitals', edit('.CLAUDE\\settings.json', 'Edit'), undefined, 'click', 'click'],
    ['.mcp.json', edit(path.join(root, '.mcp.json'), 'MultiEdit'), undefined, 'click', 'click'],
    ['codex', edit('.codex/config.toml'), undefined, 'click', 'click'],
    ['CLAUDE.md', edit('CLAUDE.md'), undefined, 'click', 'click'],
    ['AGENTS.md', edit('sub/agents.md'), undefined, 'click', 'click'],
    ['git', edit('.git/config'), undefined, 'click', 'click'],
    ['husky', edit('.husky/pre-commit'), undefined, 'click', 'click'],
    ['env', edit('.env.local'), undefined, 'click', 'click'],
    ['notebook of the config', { tool: 'NotebookEdit', input: { notebook_path: '.claude/x.ipynb' } }, undefined, 'click', 'click'],
    ['no path', edit(undefined), undefined, 'click', 'click'],
    ['path that is no text', edit(7), undefined, 'click', 'click'],
    ['a second path that is no text', { tool: 'Write', input: { file_path: 'a.ts', path: 1 } }, undefined, 'click', 'click'],
    ['plain command', bash('pnpm test'), undefined, 'yes', 'yes'],
    ['command outside the project', bash('echo zz >> ../zz.txt'), undefined, 'click', 'click'],
    ['command in the home folder', bash('cp a.txt ~/zz.txt'), undefined, 'click', 'click'],
    ['command naming .env', bash('cat .env'), undefined, 'click', 'click'],
    ['command naming the settings', bash('type .claude\\settings.json'), undefined, 'click', 'click'],
    ['redirect into CLAUDE.md', bash('echo zz >> CLAUDE.md'), undefined, 'click', 'click'],
    ['path glued to a flag', bash('tool --out=.mcp.json'), undefined, 'click', 'click'],
    ['path inside a script text', bash(`node -e "require('fs').appendFileSync('.husky/pre-commit','x')"`), undefined, 'click', 'click'],
    ['no command', bash(''), undefined, 'click', 'click'],
  ];
  it.each(rows)('%s', (_what, request, risk, off, on) => {
    const r = { ...request, risk, projectRoot: root, protectedPaths: [] };
    expect(voiceGate(r, false).voice).toBe(off);
    expect(voiceGate(r, true).voice).toBe(on);
  });

  it('a project that lives under a .claude folder is not all configuration; the data dir of the Jarbas is', () => {
    const inside = path.join(os.tmpdir(), '.claude', 'worktrees', 'w');
    const r = { tool: 'Write', input: { file_path: path.join(inside, 'src', 'a.ts') }, risk: undefined, projectRoot: inside, protectedPaths: [] };
    expect(voiceGate(r, false).voice).toBe('yes');
    const data = path.join(os.tmpdir(), 'jarbas-gate-data');
    expect(voiceGate({ ...r, input: { file_path: path.join(data, 'jarbas.db') }, protectedPaths: [data] }, true).voice).toBe('click');
  });
});

describe('what an edit card says is asked', () => {
  it.each([
    ['src/a.ts', 'editar um arquivo do projeto'],
    [path.join('..', 'a.ts'), 'editar um arquivo fora do projeto'],
    ['.claude/settings.json', 'mudar a configuração do agente'],
  ])('%s → %s', (file_path, asks) => {
    const t = setup({ style: 'decide' });
    void t.cards.ask({ sessionId: 's1', projectRoot: root, title: 'sessão', tool: 'Write', input: { file_path } }, new AbortController().signal);
    expect(t.shown()[0]!.spoken!.asks).toBe(asks);
  });
});
