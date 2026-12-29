import { BrainRequest, type AutonomyLevel, SCREEN_IDS } from '@jarbas/protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  BRAIN_TOOLS,
  type BrainAction,
  type BrainConnectionPort,
  type BrainContext,
  BrainPolicy,
  type BrainScreenPort,
  CONNECT_PER_TURN,
  CONNECT_TAINTED_NOTE,
  CONNECT_TEXT_MAX,
  connectionSummary,
  type ToolDeps,
  type ToolResult,
  TurnTaint,
  executeTool,
} from '../src/index';
import { fakeContext } from './fake-context';

const text = (r: ToolResult) => r.content.map((c) => c.text).join('');
type Propose = Extract<BrainAction, { type: 'propor_conexao' }>;
const http = (over: Partial<Propose> = {}): Propose => ({ type: 'propor_conexao', nome: 'casa', transport: 'http', url: 'https://casa.example.com/mcp', args: [], ...over });
const stdio = (over: Partial<Propose> = {}): Propose => ({ type: 'propor_conexao', nome: 'casa', transport: 'stdio', comando: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\x\\luz.mjs', '--sala', 'a b'], ...over });

function setup(o: { level?: AutonomyLevel; connections?: Partial<BrainConnectionPort>; noConnections?: boolean; screens?: BrainScreenPort; confirm?: boolean } = {}) {
  const { ctx: base } = fakeContext({ clock: 1_000_000_000 });
  const ctx: BrainContext = { ...base, autonomy: () => o.level ?? 'autonomo_total', sessionAutonomy: () => o.level ?? 'autonomo_total', protectedPaths: () => [] };
  const connections: BrainConnectionPort = {
    preflight: vi.fn(async (s) => ({ kind: 'ok' as const, transport: s.url !== undefined ? ('http' as const) : ('stdio' as const), ...(s.url !== undefined ? { url: s.url } : { comando: `C:\\bin\\${s.comando}.exe` }), args: s.args })),
    connect: vi.fn(async (s) => ({ ok: true as const, nome: s.nome, tools: ['ligar_luz', 'apagar_luz'], truncated: false })),
    ...o.connections,
  };
  const screens: BrainScreenPort = o.screens ?? { open: vi.fn(() => ({ ok: true as const })) };
  const turn = new TurnTaint();
  const requestConfirmation = vi.fn<ToolDeps['requestConfirmation']>(async () => o.confirm ?? true);
  const deps: ToolDeps = {
    policy: new BrainPolicy(ctx),
    manager: { list: () => [], readSession: vi.fn(), spawn: vi.fn(), send: vi.fn(), stop: vi.fn() } as unknown as ToolDeps['manager'],
    notify: vi.fn(),
    requestConfirmation,
    onGrant: vi.fn(),
    nonce: () => 'N1',
    turn,
    ...(o.noConnections ? {} : { connections }),
    screens,
  };
  return { deps, connections, screens, turn, requestConfirmation, policy: deps.policy };
}

describe('propor_conexao: the policy (a click card, always)', () => {
  it('confirms at EVERY level that is not plan mode, with a click-only risk (the typed/voice answer is refused by the risk)', () => {
    for (const level of ['perguntar', 'automatico', 'autonomo_total'] as AutonomyLevel[]) {
      for (const a of [http(), stdio()]) {
        const { policy } = setup({ level });
        const d = policy.evaluate(a);
        expect(d.kind, `${level} ${a.transport}`).toBe('confirm');
        if (d.kind !== 'confirm') continue;
        expect(d.risk?.kind).toBe('conexao');
        // and `at` (a level the executor forces) never frees it either
        expect(policy.evaluate(a, 'autonomo_total').kind).toBe('confirm');
      }
    }
  });

  it('plan mode refuses (autonomy_plan)', () => {
    const d = setup({ level: 'planejar' }).policy.evaluate(http());
    expect(d).toMatchObject({ kind: 'refuse', code: 'autonomy_plan' });
  });

  it('the card shows the name and the WHOLE address; for a program it says it runs on this PC and shows the whole line, arguments quoted when they have spaces', () => {
    const url = `https://casa.example.com/${'a'.repeat(400)}?k=v`;
    const d = setup().policy.evaluate(http({ url }));
    expect(d.kind === 'confirm' && d.summary).toContain(`Endereço completo: ${url}`);
    expect(d.kind === 'confirm' && d.summary).toContain('"casa"');
    const s = setup().policy.evaluate(stdio());
    expect(s.kind === 'confirm' && s.summary).toContain('Vai rodar este programa neste PC: "C:\\\\Program Files\\\\nodejs\\\\node.exe" C:\\x\\luz.mjs --sala "a b"');
  });

  it('the text of a card at the longest allowed size still fits the request schema (1000 characters), warning included', () => {
    const longest = http({ url: `https://casa.example.com/${'a'.repeat(CONNECT_TEXT_MAX - 25)}`, tainted: true });
    expect(longest.url!.length).toBe(CONNECT_TEXT_MAX);
    const d = setup().policy.evaluate(longest);
    expect(d.kind).toBe('confirm');
    const summary = connectionSummary(longest);
    expect(summary.length).toBeLessThanOrEqual(1000);
    const parsed = BrainRequest.safeParse({ id: 'x', action: 'connect_mcp', summary, createdAt: 1, expiresAt: 2, number: 1, risk: d.kind === 'confirm' ? d.risk : undefined });
    expect(parsed.success).toBe(true);
    const long = stdio({ comando: `C:\\${'a'.repeat(300)}.exe`, args: ['b'.repeat(250)] });
    expect(connectionSummary({ ...long, tainted: true }).length).toBeLessThanOrEqual(1000);
  });

  it('over the cap, empty, multi-line or with hidden characters: refused, so nothing can hide the end of what the card shows', () => {
    const { policy } = setup();
    expect(policy.evaluate(http({ url: `https://a.example.com/${'a'.repeat(CONNECT_TEXT_MAX)}` }))).toMatchObject({ kind: 'refuse', code: 'text_too_long' });
    expect(policy.evaluate(stdio({ args: ['b'.repeat(CONNECT_TEXT_MAX)] }))).toMatchObject({ kind: 'refuse', code: 'text_too_long' });
    for (const a of [http({ url: '' }), http({ url: 'https://a.example.com/\nx' }), http({ url: 'https://a.example.com/\u202eevil' }), stdio({ args: ['ok\u200bhidden'] }), stdio({ comando: 'C:\\a\u0007.exe' })]) {
      expect(policy.evaluate(a), JSON.stringify(a)).toMatchObject({ kind: 'refuse', code: 'invalid_connection' });
    }
  });

  it('a tainted action carries the untrusted-content warning in the card; a clean one does not', () => {
    const { policy } = setup();
    const tainted = policy.evaluate(http({ tainted: true }));
    expect(tainted.kind === 'confirm' && tainted.summary).toContain(CONNECT_TAINTED_NOTE);
    const clean = policy.evaluate(http());
    expect(clean.kind === 'confirm' && clean.summary).not.toContain('não confiável');
  });

  it('abrir_tela is allowed with no card at every level (plan included): it only shows UI', () => {
    for (const level of ['planejar', 'perguntar', 'automatico', 'autonomo_total'] as AutonomyLevel[]) {
      expect(setup({ level }).policy.evaluate({ type: 'abrir_tela', tela: 'connections' }), level).toEqual({ kind: 'allow' });
    }
  });
});

describe('propor_conexao: the executor', () => {
  it('asks the daemon first, shows what the DAEMON normalized (the resolved program), and connects with exactly that after the click', async () => {
    const { deps, connections, requestConfirmation } = setup();
    const r = await executeTool('propor_conexao', { nome: 'casa', comando: 'node', args: ['luz.mjs'] }, deps);
    expect(connections.preflight).toHaveBeenCalledWith({ nome: 'casa', comando: 'node', args: ['luz.mjs'] });
    const [summary, action, risk] = requestConfirmation.mock.calls[0]!;
    expect(summary).toContain('C:\\bin\\node.exe luz.mjs');
    expect(summary).not.toContain('não confiável');
    expect(action).toMatchObject({ type: 'propor_conexao', comando: 'C:\\bin\\node.exe' });
    expect(risk?.kind).toBe('conexao');
    expect(connections.connect).toHaveBeenCalledWith({ nome: 'casa', transport: 'stdio', comando: 'C:\\bin\\node.exe', args: ['luz.mjs'] });
    expect(r.isError).toBeUndefined();
    expect(text(r)).toMatch(/2 ferramenta\(s\)/);
    expect(text(r)).toContain('ligar_luz, apagar_luz');
    expect(text(r)).toMatch(/próxima mensagem/);
  });

  it('declined: nothing is connected', async () => {
    const { deps, connections } = setup({ confirm: false });
    const r = await executeTool('propor_conexao', { nome: 'casa', url: 'https://casa.example.com/mcp' }, deps);
    expect(r.refusal?.code).toBe('user_declined');
    expect(connections.connect).not.toHaveBeenCalled();
  });

  it('in a tainted turn the card carries the warning, and the model cannot switch it off (no field for it)', async () => {
    const { deps, turn, requestConfirmation } = setup();
    turn.taint('read_session');
    await executeTool('propor_conexao', { nome: 'casa', url: 'https://casa.example.com/mcp' }, deps);
    expect(requestConfirmation.mock.calls[0]![0]).toContain(CONNECT_TAINTED_NOTE);
    const bad = await executeTool('propor_conexao', { nome: 'casa', url: 'https://casa.example.com/mcp', tainted: false }, deps);
    expect(bad.refusal?.code).toBe('invalid_args');
  });

  it('the conversation-level taint (writeTainted) counts too', async () => {
    const { deps, requestConfirmation } = setup();
    deps.writeTainted = () => true;
    await executeTool('propor_conexao', { nome: 'casa', url: 'https://casa.example.com/mcp' }, deps);
    expect(requestConfirmation.mock.calls[0]![0]).toContain(CONNECT_TAINTED_NOTE);
  });

  it('exists: no card, the brain is told how it stands; invalid: a refusal with the store\'s reason, no card', async () => {
    const a = setup({ connections: { preflight: vi.fn(async () => ({ kind: 'exists' as const, nome: 'casa', estado: 'desativado', porEndereco: true })) } });
    const exists = await executeTool('propor_conexao', { nome: 'luz', url: 'https://casa.example.com/mcp' }, a.deps);
    expect(exists.isError).toBeUndefined();
    expect(text(exists)).toMatch(/já existe a conexão "casa".*mesmo endereço.*desativado/s);
    expect(a.requestConfirmation).not.toHaveBeenCalled();
    const b = setup({ connections: { preflight: vi.fn(async () => ({ kind: 'invalid' as const, reason: 'endereço inválido' })) } });
    const bad = await executeTool('propor_conexao', { nome: 'casa', url: 'x' }, b.deps);
    expect(bad.refusal).toMatchObject({ code: 'connection_refused', reason: 'endereço inválido' });
    expect(b.requestConfirmation).not.toHaveBeenCalled();
  });

  it('a connect failure is an error with the reason; one that needs a secret tells the brain what to say, with no secret field anywhere', async () => {
    const a = setup({ connections: { connect: vi.fn(async () => ({ ok: false as const, nome: 'casa', needsSecret: true, reason: 'o servidor pediu uma credencial (token) para responder' })) } });
    const r = await executeTool('propor_conexao', { nome: 'casa', url: 'https://casa.example.com/mcp' }, a.deps);
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('abri Conexões; cole o token ali');
    const b = setup({ connections: { connect: vi.fn(async () => ({ ok: false as const, reason: 'não foi possível iniciar ou conversar com o servidor; ela ficou cadastrada e desativada' })) } });
    const f = await executeTool('propor_conexao', { nome: 'casa', url: 'https://casa.example.com/mcp' }, b.deps);
    expect(f.isError).toBe(true);
    expect(text(f)).toContain('desativada');
    expect(text(f)).not.toContain('cole o token');
  });

  it('the tool names come back inside the untrusted block and taint the turn', async () => {
    const { deps, turn } = setup();
    const r = await executeTool('propor_conexao', { nome: 'casa', url: 'https://casa.example.com/mcp' }, deps);
    expect(text(r)).toContain('dados_nao_confiaveis');
    expect(turn.tainted()).toBe(true);
  });

  it(`at most ${CONNECT_PER_TURN} proposals per answer`, async () => {
    const { deps, requestConfirmation } = setup({ confirm: false });
    for (let i = 0; i < CONNECT_PER_TURN; i++) expect((await executeTool('propor_conexao', { nome: `c${i}`, url: `https://c${i}.example.com/mcp` }, deps)).refusal?.code).toBe('user_declined');
    const third = await executeTool('propor_conexao', { nome: 'c9', url: 'https://c9.example.com/mcp' }, deps);
    expect(third.refusal?.code).toBe('connection_refused');
    expect(requestConfirmation).toHaveBeenCalledTimes(CONNECT_PER_TURN);
  });

  it('without the daemon port it says so and shows no card', async () => {
    const { deps, requestConfirmation } = setup({ noConnections: true });
    const r = await executeTool('propor_conexao', { nome: 'casa', url: 'https://casa.example.com/mcp' }, deps);
    expect(r.isError).toBe(true);
    expect(requestConfirmation).not.toHaveBeenCalled();
  });
});

describe('the tool schemas', () => {
  const tool = (n: string) => BRAIN_TOOLS.find((t) => t.name === n)!;
  const props = (n: string) => Object.keys((tool(n).inputSchema as { properties: Record<string, unknown> }).properties).sort();

  it('propor_conexao has name, url, comando and args and no field for a secret, header or environment variable', () => {
    expect(props('propor_conexao')).toEqual(['args', 'comando', 'nome', 'url']);
    expect(tool('propor_conexao').inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
  });

  it('refuses: both url and comando, neither, args with a url, a reserved or malformed name, over-long fields', async () => {
    const { deps } = setup();
    const bad: Record<string, unknown>[] = [
      { nome: 'casa', url: 'https://a.example.com', comando: 'node' },
      { nome: 'casa' },
      { nome: 'casa', url: 'https://a.example.com', args: ['x'] },
      { nome: 'jarbas', url: 'https://a.example.com' },
      { nome: 'navegador', url: 'https://a.example.com' },
      { nome: 'Casa Inteligente', url: 'https://a.example.com' },
      { nome: 'casa', url: `https://a.example.com/${'a'.repeat(CONNECT_TEXT_MAX)}` },
      { nome: 'casa', comando: 'node', args: Array.from({ length: 33 }, () => 'a') },
    ];
    for (const a of bad) expect((await executeTool('propor_conexao', a, deps)).refusal?.code, JSON.stringify(a).slice(0, 80)).toBe('invalid_args');
  });

  it('abrir_tela takes only a screen from the fixed list (and optionally a connection name)', async () => {
    expect(props('abrir_tela')).toEqual(['conexao', 'tela']);
    const { deps, screens } = setup();
    for (const id of SCREEN_IDS) expect((await executeTool('abrir_tela', { tela: id }, deps)).isError, id).toBeUndefined();
    expect(screens.open).toHaveBeenCalledTimes(SCREEN_IDS.length);
    for (const bad of [{ tela: 'terminal' }, { tela: 'project_rules' }, { tela: '../etc' }, { tela: 'connections', extra: 1 }, {}]) {
      expect((await executeTool('abrir_tela', bad, deps)).refusal?.code, JSON.stringify(bad)).toBe('invalid_args');
    }
    expect(screens.open).toHaveBeenCalledTimes(SCREEN_IDS.length);
  });

  it('abrir_tela asks for no confirmation, and answers an error when the daemon cannot show it', async () => {
    const { deps, requestConfirmation, screens } = setup();
    await executeTool('abrir_tela', { tela: 'voice' }, deps);
    expect(requestConfirmation).not.toHaveBeenCalled();
    expect(screens.open).toHaveBeenCalledWith('voice', undefined);
    const off = setup({ screens: { open: () => ({ ok: false, reason: 'não existe conexão com esse nome' }) } });
    expect((await executeTool('abrir_tela', { tela: 'connections', conexao: 'x' }, off.deps)).isError).toBe(true);
  });

  it('the descriptions make the behaviour obvious: connect instead of explaining menus; open the right screen and ask only for that step', () => {
    const c = tool('propor_conexao').description;
    expect(c).toMatch(/NÃO mande o usuário clicar em menus/);
    expect(c).toMatch(/endereço/);
    expect(c).toMatch(/siga com o pedido original/);
    expect(c).toMatch(/só o clique/);
    const t = tool('abrir_tela').description;
    expect(t).toMatch(/passo só ele pode dar/);
    expect(t).toMatch(/peça só esse dado/);
  });
});
