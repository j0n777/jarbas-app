import type { AutonomyLevel } from '@jarbas/protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  BRAIN_TOOLS,
  type BrainPcPort,
  BrainPolicy,
  buildSystemPrompt,
  checkLink,
  executeTool,
  JARBAS_SYSTEM_PROMPT,
  PC_OUTPUT_CAP,
  type ProgramOutcome,
  type ToolDeps,
  TurnTaint,
} from '../src/index';
import { fakeContext } from './fake-context';

const text = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join('');

function setup(o: { level?: AutonomyLevel; confirm?: boolean; pc?: Partial<BrainPcPort> | null; taint?: boolean } = {}) {
  const { ctx, state } = fakeContext();
  const pc: BrainPcPort = {
    openProgram: vi.fn(async (): Promise<ProgramOutcome> => ({ status: 'opened', name: 'Spotify' })),
    openLink: vi.fn(async () => {}),
    run: vi.fn(async () => ({ output: 'ok', exitCode: 0, timedOut: false, truncated: false })),
    ...o.pc,
  };
  const turn = new TurnTaint();
  if (o.taint) turn.taint('read_session');
  let n = 0;
  const deps: ToolDeps = {
    policy: new BrainPolicy({ ...ctx, autonomy: () => o.level ?? 'perguntar', protectedPaths: () => ['C:/jarbas-data'] }),
    manager: { list: () => state.sessions, readSession: vi.fn(), spawn: vi.fn(), send: vi.fn(), stop: vi.fn() } as unknown as ToolDeps['manager'],
    notify: vi.fn(),
    requestConfirmation: vi.fn(async () => o.confirm ?? true),
    onGrant: vi.fn(),
    nonce: () => `N${++n}`,
    turn,
    ...(o.pc === null ? {} : { pc }),
  };
  return { deps, pc, turn };
}

describe('pc tools — definitions', () => {
  it('are strict and PT-BR', () => {
    for (const name of ['abrir_programa', 'abrir_link', 'executar_comando']) {
      const t = BRAIN_TOOLS.find((x) => x.name === name)!;
      expect(t.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
      expect(t.description.length).toBeGreaterThan(40);
    }
  });

  it('refuse extra or missing fields', async () => {
    const { deps, pc } = setup();
    for (const [tool, args] of [
      ['abrir_programa', {}],
      ['abrir_programa', { nome: '' }],
      ['abrir_programa', { nome: 'x'.repeat(81) }],
      ['abrir_programa', { nome: 'a', extra: 1 }],
      ['abrir_link', {}],
      ['abrir_link', { url: 'https://a.com', extra: 1 }],
      ['executar_comando', {}],
      ['executar_comando', { comando: '' }],
      ['executar_comando', { comando: 'dir', pasta: 5 }],
      ['executar_comando', { comando: 'dir', admin: true }],
    ] as const) {
      expect((await executeTool(tool, args, deps)).refusal?.code, `${tool} ${JSON.stringify(args)}`).toBe('invalid_args');
    }
    expect(pc.openProgram).not.toHaveBeenCalled();
    expect(pc.run).not.toHaveBeenCalled();
  });

  it('without a pc port: "indisponível"', async () => {
    const { deps } = setup({ pc: null });
    for (const [tool, args] of [['abrir_programa', { nome: 'x' }], ['abrir_link', { url: 'https://a.com' }]] as const) {
      const r = await executeTool(tool, args, deps);
      expect(r.isError).toBe(true);
      expect(text(r)).toMatch(/indisponível/);
    }
  });
});

describe('abrir_programa', () => {
  it('opens with no card and says the display name', async () => {
    const { deps, pc } = setup();
    const r = await executeTool('abrir_programa', { nome: ' spotify ' }, deps);
    expect(r.isError).toBeUndefined();
    expect(pc.openProgram).toHaveBeenCalledWith('spotify');
    expect(text(r)).toContain('Spotify');
    expect(deps.requestConfirmation).not.toHaveBeenCalled();
  });

  it('several candidates: nothing opened, the names come back as untrusted data for the brain to pick', async () => {
    const { deps } = setup({ pc: { openProgram: vi.fn(async () => ({ status: 'many', names: ['Word', 'WordPad'] }) as ProgramOutcome) } });
    const r = await executeTool('abrir_programa', { nome: 'word' }, deps);
    expect(r.isError).toBeUndefined();
    expect(text(r)).toMatch(/nome exato/);
    expect(text(r)).toContain('- WordPad');
    expect(text(r)).toContain('nao_confiavel');
  });

  it('nothing found: a hint to try other tools, not an error', async () => {
    const { deps } = setup({ pc: { openProgram: vi.fn(async () => ({ status: 'none' }) as ProgramOutcome) } });
    const r = await executeTool('abrir_programa', { nome: 'zzz' }, deps);
    expect(r.isError).toBeUndefined();
    expect(text(r)).toMatch(/abrir_link ou executar_comando/);
  });

  it('a port that throws becomes its fixed reason', async () => {
    const { deps } = setup({ pc: { openProgram: vi.fn(async () => { throw new Error('não suportado neste sistema'); }) } });
    expect(text(await executeTool('abrir_programa', { nome: 'x' }, deps))).toBe('erro: não suportado neste sistema');
  });
});

describe('abrir_link — the scheme allow-list', () => {
  it.each([
    ['https://example.com/a?b=c', 'https', 'example.com', false],
    ['HTTPS://Example.COM', 'https', 'example.com', false],
    ['spotify:search:legiao%20urbana', 'spotify', '', false],
    ['spotify:track:4uLU6hMCjMI75M1A2tKUQC', 'spotify', '', false],
    ['http://example.com', 'http', 'example.com', true],
    ['mailto:a@b.com', 'mailto', '', true],
    ['tel:+5511999999999', 'tel', '', true],
    ['whatsapp://send?phone=5511999999999', 'whatsapp', '', true],
  ] as const)('%s → %s, card=%s', (url, scheme, host, card) => {
    const l = checkLink(url);
    expect(l).toMatchObject({ ok: true, scheme, card });
    if (l.ok) expect(l.host).toBe(host);
  });

  it.each([
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'file:///c:/windows/system32/calc.exe',
    'ms-settings:privacy',
    'data:text/html,<script>1</script>',
    'vbscript:msgbox(1)',
    'ftp://a.com/x',
    'steam://run/1',
    'search-ms:query=x',
    'ms-msdt:/id',
    'calc',
    'c:\\windows\\system32\\calc.exe',
    '\\\\evil\\share\\x',
    'https://a.com" --flag',
    'https://a.com/ b',
    'https://a.com/\nb',
    'https://user:pass@a.com',
    'https://',
    'spotify://x',
    'tel:+55;calc',
    'mailto:\u0000a@b.c',
    ' ',
    '',
    `https://a.com/${'x'.repeat(2000)}`,
  ])('refuses %j', (url) => {
    expect(checkLink(url).ok).toBe(false);
  });

  it('a Spotify search in plain words is encoded, never refused nor passed raw (real run: "spotify:search:alguma coisa")', () => {
    const enc = (u: string) => {
      const c = checkLink(u);
      return c.ok ? c.href : `REFUSED ${c.reason}`;
    };
    expect(enc('spotify:search:legião urbana')).toBe('spotify:search:legi%C3%A3o%20urbana');
    expect(enc('spotify:search:x;calc')).toBe('spotify:search:x%3Bcalc');
    expect(enc('spotify:search:"x" & calc')).toBe('spotify:search:%22x%22%20%26%20calc');
    expect(enc('spotify:search:legi%C3%A3o')).toBe('spotify:search:legi%C3%A3o');
    expect(enc('spotify:search:   ')).toMatch(/^REFUSED/);
  });

  it('https and spotify: open with no card; the href is the normalized one', async () => {
    const { deps, pc } = setup();
    const r = await executeTool('abrir_link', { url: 'HTTPS://Example.COM/a b'.replace(' ', '%20') }, deps);
    expect(r.isError).toBeUndefined();
    expect(pc.openLink).toHaveBeenCalledWith('https://example.com/a%20b');
    await executeTool('abrir_link', { url: 'spotify:search:x' }, deps);
    expect(pc.openLink).toHaveBeenLastCalledWith('spotify:search:x');
    expect(deps.requestConfirmation).not.toHaveBeenCalled();
  });

  it('http, mailto, tel and whatsapp ask first; declined: nothing opens', async () => {
    const { deps, pc } = setup({ confirm: false });
    for (const url of ['http://a.com', 'mailto:a@b.com', 'tel:+551199999999', 'whatsapp://send?phone=1']) {
      const r = await executeTool('abrir_link', { url }, deps);
      expect(r.refusal?.code, url).toBe('user_declined');
    }
    expect(pc.openLink).not.toHaveBeenCalled();
    expect(deps.requestConfirmation).toHaveBeenCalledTimes(4);
  });

  it('refused schemes never reach the port nor a card, with a stable code', async () => {
    const { deps, pc } = setup();
    for (const url of ['javascript:alert(1)', 'file:///c:/x', 'ms-settings:privacy', 'data:text/plain,x', 'vbscript:x', 'https://u:p@a.com']) {
      expect((await executeTool('abrir_link', { url }, deps)).refusal?.code, url).toBe('invalid_link');
    }
    expect(pc.openLink).not.toHaveBeenCalled();
    expect(deps.requestConfirmation).not.toHaveBeenCalled();
  });

  it('after untrusted content in the turn even an https link asks', async () => {
    const { deps, pc } = setup({ taint: true, confirm: false });
    const r = await executeTool('abrir_link', { url: 'https://a.com' }, deps);
    expect(r.refusal?.code).toBe('user_declined');
    expect(pc.openLink).not.toHaveBeenCalled();
    expect(deps.requestConfirmation).toHaveBeenCalledTimes(1);
  });
});

describe('executar_comando — gating', () => {
  const SAFE = 'Get-Date';
  const DESTRUCTIVE = 'Remove-Item C:/temp/x -Recurse -Force';
  const UNPARSEABLE = 'echo "unterminated';

  it('perguntar: a safe line asks (plain card, no risk), runs on yes; "no" runs nothing', async () => {
    const yes = setup({ level: 'perguntar' });
    const r = await executeTool('executar_comando', { comando: SAFE }, yes.deps);
    expect(r.isError).toBeUndefined();
    const [summary, action, risk] = (yes.deps.requestConfirmation as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(summary).toBe('Executar no PC: Get-Date');
    expect(action).toMatchObject({ type: 'executar_comando' });
    expect(risk).toBeUndefined();
    expect(yes.pc.run).toHaveBeenCalledWith('Get-Date', undefined);
    const no = setup({ level: 'perguntar', confirm: false });
    expect((await executeTool('executar_comando', { comando: SAFE }, no.deps)).refusal?.code).toBe('user_declined');
    expect(no.pc.run).not.toHaveBeenCalled();
  });

  it('destructive and unparseable lines ask WITH a risk at every level (click only: the daemon never lets voice release a card with a risk)', async () => {
    for (const level of ['perguntar', 'automatico', 'autonomo_total'] as const) {
      for (const comando of [DESTRUCTIVE, UNPARSEABLE]) {
        const t = setup({ level });
        await executeTool('executar_comando', { comando }, t.deps);
        const call = (t.deps.requestConfirmation as ReturnType<typeof vi.fn>).mock.calls[0]!;
        expect(call[2], `${level} ${comando}`).toBeDefined();
        expect(t.deps.onGrant).not.toHaveBeenCalled();
      }
    }
  });

  it('autônomo total and automático free a read-only line (audited as a grant, no card)', async () => {
    for (const level of ['autonomo_total', 'automatico'] as const) {
      const free = setup({ level });
      const r = await executeTool('executar_comando', { comando: SAFE }, free.deps);
      expect(r.isError, level).toBeUndefined();
      expect(free.deps.requestConfirmation, level).not.toHaveBeenCalled();
      expect(free.deps.onGrant, level).toHaveBeenCalledTimes(1);
      expect(free.pc.run, level).toHaveBeenCalledTimes(1);
    }
  });

  it('automático still asks for a normal change (opening a program); autônomo total frees it', async () => {
    const auto = setup({ level: 'automatico' });
    await executeTool('executar_comando', { comando: 'Start-Process notepad' }, auto.deps);
    expect(auto.deps.requestConfirmation).toHaveBeenCalledTimes(1);
    const total = setup({ level: 'autonomo_total' });
    await executeTool('executar_comando', { comando: 'Start-Process notepad' }, total.deps);
    expect(total.deps.requestConfirmation).not.toHaveBeenCalled();
    expect(total.pc.run).toHaveBeenCalledTimes(1);
  });

  it('a line that touches a secret or a path outside the scope asks even at autônomo total', async () => {
    const t = setup({ level: 'autonomo_total' });
    await executeTool('executar_comando', { comando: 'Get-Content $env:USERPROFILE/.ssh/id_rsa' }, t.deps);
    expect(t.deps.requestConfirmation).toHaveBeenCalledTimes(1);
    expect(t.deps.onGrant).not.toHaveBeenCalled();
  });

  it('after untrusted content in the turn no level frees a command: it asks', async () => {
    const t = setup({ level: 'autonomo_total', taint: true });
    await executeTool('executar_comando', { comando: SAFE }, t.deps);
    expect(t.deps.requestConfirmation).toHaveBeenCalledTimes(1);
    expect(t.deps.onGrant).not.toHaveBeenCalled();
  });

  it('plan mode, elevation, multi-line, empty and over-long lines are refused before any card', async () => {
    const plan = setup({ level: 'planejar' });
    expect((await executeTool('executar_comando', { comando: SAFE }, plan.deps)).refusal?.code).toBe('autonomy_plan');
    const t = setup({ level: 'autonomo_total' });
    for (const [comando, code] of [
      ['Start-Process x -Verb RunAs', 'elevation'],
      ['runas /user:admin cmd', 'elevation'],
      ['sudo ls', 'elevation'],
      ['Get-Date\nGet-Process', 'multiline_text'],
      ['   ', 'empty_text'],
      ['x'.repeat(481), 'text_too_long'],
    ] as const) {
      expect((await executeTool('executar_comando', { comando }, t.deps)).refusal?.code, comando).toBe(code);
    }
    expect((await executeTool('executar_comando', { comando: SAFE, pasta: 'relativa/pasta' }, t.deps)).refusal?.code).toBe('invalid_path');
    expect(t.pc.run).not.toHaveBeenCalled();
    expect(t.deps.requestConfirmation).not.toHaveBeenCalled();
  });

  it('the folder travels to the port and shows on the card', async () => {
    const t = setup({ level: 'perguntar' });
    await executeTool('executar_comando', { comando: SAFE, pasta: 'C:\\Users\\x' }, t.deps);
    expect((t.deps.requestConfirmation as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('C:\\Users\\x');
    expect(t.pc.run).toHaveBeenCalledWith('Get-Date', 'C:\\Users\\x');
  });
});

describe('executar_comando — output', () => {
  it('is wrapped as untrusted, redacted, capped, and taints the turn', async () => {
    const big = `${'a'.repeat(PC_OUTPUT_CAP + 500)}`;
    const secret = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const t = setup({
      level: 'autonomo_total',
      pc: { run: vi.fn(async () => ({ output: `token ${secret}\n${big}\u0007`, exitCode: 3, timedOut: false, truncated: false })) },
    });
    const r = await executeTool('executar_comando', { comando: 'Get-Date' }, t.deps);
    const out = text(r);
    expect(out).toContain('código de saída 3');
    expect(out).toContain('saida_de_sessao');
    expect(out).toContain('nao_confiavel');
    expect(out).toContain('(saída cortada)');
    expect(out).not.toContain(secret);
    expect(out).not.toContain('\u0007');
    expect(out.length).toBeLessThan(PC_OUTPUT_CAP + 600);
    expect(t.turn.tainted()).toBe(true);
  });

  it('a timeout is said, an empty output too', async () => {
    const t = setup({ level: 'autonomo_total', pc: { run: vi.fn(async () => ({ output: '', exitCode: null, timedOut: true, truncated: false })) } });
    const out = text(await executeTool('executar_comando', { comando: 'Get-Date' }, t.deps));
    expect(out).toMatch(/passou de 60 segundos/);
    expect(out).toContain('(sem saída)');
  });

  it('a port that throws becomes its fixed reason', async () => {
    const t = setup({ level: 'autonomo_total', pc: { run: vi.fn(async () => { throw new Error('não consegui executar o comando'); }) } });
    const r = await executeTool('executar_comando', { comando: 'Get-Date' }, t.deps);
    expect(r.isError).toBe(true);
    expect(text(r)).toBe('erro: não consegui executar o comando');
  });
});

describe('the system prompt', () => {
  it('has the "atitude" section: chain tools, try before giving up, say what was tried, keep voice short; the safety rules stay last', () => {
    const p = JARBAS_SYSTEM_PROMPT;
    expect(p).toContain('<atitude>');
    expect(p).toContain('encadeie');
    expect(p).toContain('Só diga que não consegue depois de tentar, e diga o que tentou');
    expect(p).toContain('spawn_session');
    expect(p).toContain('executar_comando');
    expect(p).toMatch(/canal voz, mantenha curto/);
    expect(p.indexOf('<atitude>')).toBeLessThan(p.indexOf('<regras_inviolaveis>'));
    expect(p.endsWith('</regras_inviolaveis>')).toBe(true);
    expect(p).toContain('Comando destrutivo (apagar ou sobrescrever arquivos');
    expect(buildSystemPrompt('', '')).toContain('<atitude>');
  });
});
