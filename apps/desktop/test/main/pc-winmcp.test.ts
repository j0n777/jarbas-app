import { describe, expect, it, vi } from 'vitest';
import { ToolError } from '../../src/main/browser/controller';
import { PcController, WINMCP_FALLBACK } from '../../src/main/pc/controller';
import type { HelperReply } from '../../src/main/pc/helper';
import { PC_USER_BUSY, describePcVer } from '../../src/main/pc/logic';
import { WinMcpDown, type WinMcpPort, WinMcpToolError, type WinMcpTool, WinMcpUnavailable } from '../../src/main/pc/windows-mcp';

type Handler = (args: Record<string, unknown>, n: number) => HelperReply | Promise<HelperReply>;
const FORBID = 9999;
const SNAPSHOT = `Screenshot Size: 1920x1080
UI Tree:
window "Bloco"
├── [#1] (100,200) button "Salvar"  [action: click]
├── [#2] (300,400) edit "Texto"  [action: fill]
├── [#3] (500,600) edit "Senha"  [action: fill]  [password]
└── [#4] (700,300) button "Enviar"  [action: click]`;
const probeReply = (o: Partial<Record<string, unknown>> = {}): HelperReply => ({ ok: true, hwnd: 5, pid: 100, proc: 'notepad', title: 'Bloco', name: 'Botão', kind: 'Button', focus: '', ...o });

function setup(o: { handlers?: Record<string, Handler>; enabled?: boolean; now?: () => number; port?: Partial<WinMcpPort> & { call?: WinMcpPort['call'] } } = {}) {
  const hcalls: { op: string; args: Record<string, unknown> }[] = [];
  const counts: Record<string, number> = {};
  const states: { busy: boolean; confirm?: { id: string; text: string } }[] = [];
  const logs: { msg: string; extra?: unknown }[] = [];
  const defaults: Record<string, Handler> = {
    shot: () => ({ ok: true, data: 'QUJD', w: 1920, h: 1080, x: 0, y: 0, pw: 1280, ph: 720, scale: 2 / 3, mon: 0, count: 1 }),
    elements: () => ({ ok: true, hwnd: 5, pid: 100, proc: 'notepad', title: 'Bloco', timedOut: false, elements: [{ name: 'Botão', kind: 'Button', x: 10, y: 10, w: 90, h: 30 }] }),
    probe: () => probeReply(),
    fg: () => ({ ok: true, hwnd: 5, pid: 100, proc: 'notepad', title: 'Bloco', focus: '' }),
    click: () => ({ ok: true }),
    type: () => ({ ok: true }),
    key: () => ({ ok: true }),
    scroll: () => ({ ok: true }),
    focus: () => ({ ok: true, focused: true }),
    windows: () => ({ ok: true, windows: [{ hwnd: 7, pid: 200, proc: 'notepad', title: 'Outro', min: false }] }),
    idle: () => ({ ok: true, idleMs: 60_000 }),
    invoke: () => ({ ok: false, error: 'no_pattern' }),
    set_value: () => ({ ok: true }),
  };
  const table = { ...defaults, ...o.handlers };
  const helper = {
    call: vi.fn(async (op: string, args: Record<string, unknown> = {}) => {
      hcalls.push({ op, args });
      counts[op] = (counts[op] ?? 0) + 1;
      const h = table[op];
      if (!h) throw new Error(`unexpected op ${op}`);
      return h(args, counts[op]!);
    }),
  };
  const wcalls: { tool: WinMcpTool; args: Record<string, unknown> }[] = [];
  const port: WinMcpPort = {
    ensure: vi.fn(async () => {}),
    call: vi.fn(async (tool, args) => {
      wcalls.push({ tool, args });
      if (tool === 'Snapshot') return { text: SNAPSHOT, ...(args.use_vision ? { image: { data: 'UE5H', mimeType: 'image/png' } } : {}) };
      if (tool === 'Screenshot') return { text: '', image: { data: 'UE5H', mimeType: 'image/png' } };
      return { text: `${tool} ok` };
    }),
    close: vi.fn(async () => {}),
    ...o.port,
  };
  const ui = { state: (s: (typeof states)[number]) => void states.push(s) };
  const c = new PcController({ helper, ui, log: (msg, extra) => logs.push({ msg, extra }), forbidPids: [FORBID], ...(o.now ? { now: o.now } : {}), winmcp: { port, enabled: () => o.enabled ?? true } });
  const ops = (op: string) => hcalls.filter((x) => x.op === op);
  const w = (tool: WinMcpTool) => wcalls.filter((x) => x.tool === tool);
  const waitConfirm = async () => {
    for (let i = 0; i < 200; i++) {
      const last = states[states.length - 1];
      if (last?.confirm) return last.confirm;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('no confirm was published');
  };
  return { c, port, ops, w, wcalls, logs, waitConfirm };
}

describe('engine: Windows-MCP through the PcController', () => {
  it('is off by default in effect: with the setting off the server is never even started', async () => {
    const t = setup({ enabled: false });
    await t.c.ver();
    await t.c.clicar({ n: 1 });
    expect(t.port.ensure).not.toHaveBeenCalled();
    expect(t.wcalls).toHaveLength(0);
    expect(t.ops('shot')).toHaveLength(1);
  });

  it('pc_ver lists the Snapshot elements in the same shape, PNG print, screen pixels, and still records the front window for the guards', async () => {
    const t = setup();
    const v = await t.c.ver();
    expect(t.w('Snapshot')[0]!.args).toMatchObject({ use_vision: true, use_ui_tree: true });
    expect(t.ops('shot')).toHaveLength(0);
    expect(v).toMatchObject({ jpg: 'UE5H', mime: 'image/png', motor: 'windows-mcp', largura: 1920, altura: 1080, janela: { title: 'Bloco', proc: 'notepad' }, semLista: false });
    expect(v.elementos.map((e) => [e.n, e.papel, e.nome, e.x, e.y])).toEqual([
      [1, 'botão', 'Salvar', 100, 200],
      [2, 'campo', 'Texto', 300, 400],
      [3, 'campo', 'Senha', 500, 600],
      [4, 'botão', 'Enviar', 700, 300],
    ]);
    const text = describePcVer(v);
    expect(text).toContain('[1] botão «Salvar» x=100 y=200');
    expect(text).not.toContain('NaN');
    expect(text).toContain('Windows-MCP');
  });

  it('pc_ver print:false asks the server for no image; a display number is sent zero-based', async () => {
    const t = setup();
    const v = await t.c.ver(2, undefined, false);
    expect(t.w('Snapshot')[0]!.args).toMatchObject({ use_vision: false, display: [1] });
    expect(v.jpg).toBe('');
  });

  it('a downscaled print: the list and x,y are print pixels, converted back to screen pixels for the server; by number the exact center is used', async () => {
    const scaled = `Screenshot Original Size: (2970,1680)\nScreenshot Coordinate Scale: 1.5 — multiply every image pixel coordinate by 1.5, then add (0,-354), the screen coordinate of image pixel (0, 0)\n${SNAPSHOT}`;
    const call = vi.fn(async (tool: WinMcpTool, _args: Record<string, unknown>) => (tool === 'Snapshot' ? { text: scaled, image: { data: 'UE5H', mimeType: 'image/png' } } : { text: 'ok' }));
    const t = setup({ port: { call } });
    const v = await t.c.ver();
    expect([v.largura, v.altura]).toEqual([1980, 1120]);
    // (100,200) on the screen is (100/1.5, (200+354)/1.5) in the print
    expect(v.elementos[0]).toMatchObject({ n: 1, x: 67, y: 369 });
    expect(describePcVer(v)).toContain('pixels do print');
    await t.c.clicar({ x: 200, y: 400 });
    await t.c.ver();
    await t.c.clicar({ n: 1 });
    expect(call.mock.calls.filter((x) => x[0] === 'Click').map((x) => x[1].loc)).toEqual([
      [300, 246],
      [100, 200],
    ]);
  });

  it('the no-print answer of the real server (a JSON array of strings) still lists the elements, in screen pixels', async () => {
    const call = vi.fn(async (tool: WinMcpTool, _args: Record<string, unknown>) => (tool === 'Snapshot' ? { text: JSON.stringify([SNAPSHOT]) } : { text: 'ok' }));
    const t = setup({ port: { call } });
    const v = await t.c.ver(undefined, undefined, false);
    expect(v.elementos.map((e) => [e.n, e.nome, e.x, e.y])).toEqual([[1, 'Salvar', 100, 200], [2, 'Texto', 300, 400], [3, 'Senha', 500, 600], [4, 'Enviar', 700, 300]]);
    expect(v.semLista).toBe(false);
    expect(describePcVer(v)).toContain('pixels da tela');
  });

  it('pc_ver of another window (janela) stays on the Jarbas engine', async () => {
    const t = setup();
    await t.c.janelas();
    await t.c.ver(undefined, 1);
    expect(t.w('Snapshot')).toHaveLength(0);
    expect(t.ops('elements')).toHaveLength(1);
  });

  it('a click goes to Click at the probed point, after the target guard and the probe; the helper never clicks', async () => {
    const t = setup();
    await t.c.ver();
    const r = await t.c.clicar({ n: 1 });
    expect(r.clicked).toBe(true);
    expect(t.w('Click')).toEqual([{ tool: 'Click', args: { loc: [100, 200], button: 'left', clicks: 1 } }]);
    expect(t.ops('click')).toHaveLength(0);
    expect(t.ops('probe').length).toBeGreaterThan(0);
    expect(t.ops('fg').length).toBeGreaterThan(0);
  });

  it('right and double click map to button and clicks; x,y are screen pixels', async () => {
    const t = setup();
    await t.c.ver();
    await t.c.clicar({ x: 40, y: 50, botao: 'direito', duplo: true });
    expect(t.w('Click')[0]!.args).toEqual({ loc: [40, 50], button: 'right', clicks: 2 });
  });

  it('IDLE GUARD: no Click while the user is using the PC (the server is not called), and a fresh read is still allowed', async () => {
    const t = setup({ handlers: { idle: () => ({ ok: true, idleMs: 500 }) } });
    await t.c.ver();
    await expect(t.c.clicar({ n: 1 })).rejects.toThrow(PC_USER_BUSY);
    await expect(t.c.digitar('oi')).rejects.toThrow(PC_USER_BUSY);
    await expect(t.c.preencher(2, 'oi')).rejects.toThrow(PC_USER_BUSY);
    await expect(t.c.tecla('ctrl+l')).rejects.toThrow(PC_USER_BUSY);
    await expect(t.c.rolar('baixo')).rejects.toThrow(PC_USER_BUSY);
    await t.c.janelas();
    await expect(t.c.focar(1)).rejects.toThrow(PC_USER_BUSY);
    expect(t.wcalls.filter((x) => x.tool !== 'Snapshot')).toHaveLength(0);
  });

  it('IDLE GUARD: input inside our own Click (measured on the helper clock around the call) is ours; the user right after is seen', async () => {
    let tick = 1_000_000;
    let last = 0;
    const t = setup({ handlers: { idle: () => ({ ok: true, tick, last }) } });
    await t.c.ver();
    tick = 1_000_000;
    last = 0; // idle 1_000_000 ms
    await t.c.clicar({ n: 1 });
    // the Click made the OS timer move: last = a tick inside our window
    last = 1_000_000;
    tick = 1_000_100;
    await expect(t.c.clicar({ n: 1 })).resolves.toMatchObject({ clicked: true });
    // a user keystroke well after our action: busy
    last = 1_000_100 + 5000;
    tick = last + 100;
    await expect(t.c.clicar({ n: 1 })).rejects.toThrow(PC_USER_BUSY);
  });

  it('TARGET GUARD: when another window came to the front since pc_ver, no Click', async () => {
    let fg = 5;
    const t = setup({ handlers: { fg: () => ({ ok: true, hwnd: fg, pid: 100, proc: 'notepad', title: 'Bloco', focus: '' }) } });
    await t.c.ver();
    fg = 6;
    await expect(t.c.clicar({ n: 1 })).rejects.toThrow('mudou');
    await expect(t.c.tecla('ctrl+l')).rejects.toThrow('mudou');
    expect(t.w('Click')).toHaveLength(0);
    expect(t.w('Shortcut')).toHaveLength(0);
  });

  it('refuses a click on a Jarbas window or a terminal, without calling the server', async () => {
    const t = setup({ handlers: { probe: (a, n) => (n === 1 ? probeReply({ pid: FORBID }) : probeReply({ proc: 'powershell' })) } });
    await t.c.ver();
    await expect(t.c.clicar({ n: 1 })).rejects.toBeInstanceOf(ToolError);
    await expect(t.c.clicar({ n: 1 })).rejects.toThrow('terminal');
    expect(t.w('Click')).toHaveLength(0);
  });

  it('a final click (Enviar) waits for the user: cancel means no Click, approval means one Click', async () => {
    const t = setup();
    await t.c.ver();
    const p1 = t.c.clicar({ n: 4 });
    const conf = await t.waitConfirm();
    expect(conf.text).toContain('Enviar');
    expect(t.w('Click')).toHaveLength(0);
    t.c.decide(conf.id, false);
    expect(await p1).toMatchObject({ clicked: false });
    expect(t.w('Click')).toHaveLength(0);
    const p2 = t.c.clicar({ n: 4 });
    t.c.decide((await t.waitConfirm()).id, true);
    expect(await p2).toMatchObject({ clicked: true });
    expect(t.w('Click')).toHaveLength(1);
  });

  it('pc_digitar needs a click first, then types at that point (re-checked), and a terminal in front is refused', async () => {
    const t = setup();
    await t.c.ver();
    await expect(t.c.digitar('oi')).rejects.toThrow('último clique');
    await t.c.clicar({ n: 2 });
    await t.c.digitar('olá');
    expect(t.w('Type')).toEqual([{ tool: 'Type', args: { text: 'olá', loc: [300, 400], clear: false, press_enter: false } }]);
    expect(t.ops('type')).toHaveLength(0);
  });

  it('pc_digitar is refused in a terminal / for a runnable name, with no Type call', async () => {
    const t = setup({ handlers: { fg: () => ({ ok: true, hwnd: 5, pid: 100, proc: 'cmd', title: 'cmd', focus: '' }) } });
    await t.c.ver();
    await expect(t.c.digitar('dir')).rejects.toThrow('não digita em cmd');
    const t2 = setup();
    await t2.c.ver();
    await t2.c.clicar({ n: 2 });
    await expect(t2.c.digitar('setup.exe')).rejects.toThrow('executa');
    expect(t.w('Type').length + t2.w('Type').length).toBe(0);
  });

  it('pc_digitar with a line break stays on the Jarbas engine (there it is Shift+Enter, never Enter)', async () => {
    const t = setup();
    await t.c.ver();
    await t.c.clicar({ n: 2 });
    await t.c.digitar('a\nb');
    expect(t.w('Type')).toHaveLength(0);
    expect(t.ops('type')).toHaveLength(1);
  });

  it('pc_preencher replaces the field text through Type clear:true; password fields are refused', async () => {
    const t = setup();
    await t.c.ver();
    await t.c.preencher(2, 'novo');
    expect(t.w('Type')[0]!.args).toEqual({ text: 'novo', loc: [300, 400], clear: true, press_enter: false });
    await expect(t.c.preencher(3, 'x')).rejects.toThrow('senhas');
    expect(t.w('Type')).toHaveLength(1);
    expect(t.ops('set_value')).toHaveLength(0);
  });

  it('pc_tecla goes to Shortcut once per repeat (escape spelled esc); media keys stay on the helper; blocked combos never reach the server', async () => {
    const t = setup();
    await t.c.ver();
    await t.c.tecla('ctrl+l');
    await t.c.tecla('escape', 2);
    expect(t.w('Shortcut').map((x) => x.args)).toEqual([{ shortcut: 'ctrl+l' }, { shortcut: 'esc' }, { shortcut: 'esc' }]);
    await t.c.tecla('volume_mais');
    expect(t.ops('key').filter((k) => k.args.media === true)).toHaveLength(1);
    await expect(t.c.tecla('win+r')).rejects.toBeInstanceOf(ToolError);
    expect(t.w('Shortcut')).toHaveLength(3);
  });

  it('pc_tecla Enter in a chat is held for the user and pressed once', async () => {
    const t = setup({ handlers: { fg: () => ({ ok: true, hwnd: 5, pid: 100, proc: 'whatsapp', title: 'WhatsApp', focus: 'Mensagem' }) } });
    await t.c.ver();
    const p = t.c.tecla('enter', 3);
    const conf = await t.waitConfirm();
    expect(t.w('Shortcut')).toHaveLength(0);
    t.c.decide(conf.id, true);
    expect(await p).toMatchObject({ clicked: true });
    expect(t.w('Shortcut')).toEqual([{ tool: 'Shortcut', args: { shortcut: 'enter' } }]);
  });

  it('pc_rolar maps to Scroll at the point checked by a probe, at the middle of the listed elements when none is given', async () => {
    const t = setup();
    await expect(t.c.rolar('baixo')).rejects.toThrow('pc_ver');
    await t.c.ver();
    await t.c.rolar('direita', 4, 10, 20);
    expect(t.w('Scroll')[0]!.args).toEqual({ loc: [10, 20], type: 'horizontal', direction: 'right', wheel_times: 4 });
    await t.c.rolar('cima');
    expect(t.w('Scroll')[1]!.args).toMatchObject({ type: 'vertical', direction: 'up', wheel_times: 3, loc: [500, 400] });
  });

  it('pc_rolar is refused when the point is in another window', async () => {
    const t = setup({ handlers: { probe: () => probeReply({ hwnd: 77 }) } });
    await t.c.ver();
    await expect(t.c.rolar('baixo', 1, 5, 5)).rejects.toThrow('mostrou');
    expect(t.w('Scroll')).toHaveLength(0);
  });

  it('pc_focar always uses the native helper (the server\'s App switch matches windows by fuzzy name)', async () => {
    const t = setup();
    await t.c.janelas();
    expect(await t.c.focar(1)).toContain('primeiro plano');
    expect(t.ops('focus')).toEqual([{ op: 'focus', args: { hwnd: 7 } }]);
    expect(t.w('App')).toHaveLength(0);
    const t2 = setup({ handlers: { windows: () => ({ ok: true, windows: [{ hwnd: 8, pid: 300, proc: 'powershell', title: 'PS', min: false }] }) } });
    await t2.c.janelas();
    await expect(t2.c.focar(1)).rejects.toBeInstanceOf(ToolError);
  });

  it('the server cannot start: every tool falls back to the Jarbas engine and SAYS so in PT-BR', async () => {
    const t = setup({ port: { ensure: vi.fn(async () => { throw new WinMcpUnavailable('sem uv'); }) } });
    const v = await t.c.ver();
    expect(v.nota).toBe(WINMCP_FALLBACK);
    expect(describePcVer(v).startsWith(WINMCP_FALLBACK)).toBe(true);
    expect(v.motor).toBeUndefined();
    expect(t.ops('shot')).toHaveLength(1);
    const r = await t.c.clicar({ n: 1 });
    expect(r.text).toContain(WINMCP_FALLBACK);
    expect(t.ops('click').length + t.ops('invoke').length).toBeGreaterThan(0);
    expect(await t.c.digitar('oi')).toBe(WINMCP_FALLBACK);
    expect(t.ops('type')).toHaveLength(1);
    expect(t.wcalls).toHaveLength(0);
    expect(WINMCP_FALLBACK).toMatch(/uv e Python 3\.14/);
  });

  it('the guards still apply on the fallback path (idle guard)', async () => {
    const t = setup({ handlers: { idle: () => ({ ok: true, idleMs: 100 }) }, port: { ensure: vi.fn(async () => { throw new WinMcpUnavailable('x'); }) } });
    await t.c.ver();
    await expect(t.c.clicar({ n: 1 })).rejects.toThrow(PC_USER_BUSY);
  });

  it('Snapshot failing falls back to the Jarbas listing with a note', async () => {
    const t = setup({ port: { call: vi.fn(async () => { throw new WinMcpDown('x'); }) } });
    const v = await t.c.ver();
    expect(v.nota).toContain('não respondeu');
    expect(v.elementos).toHaveLength(1);
  });

  it('a server that dies during an input is NEVER repeated and tells the model it may have happened', async () => {
    const call = vi.fn(async (tool: WinMcpTool) => {
      if (tool === 'Snapshot') return { text: SNAPSHOT };
      throw new WinMcpDown('x');
    });
    const t = setup({ port: { call } });
    await t.c.ver();
    await expect(t.c.clicar({ n: 1 })).rejects.toThrow('PODE ter acontecido');
    expect(call.mock.calls.filter((c) => c[0] === 'Click')).toHaveLength(1);
    // the listing is no longer valid: another action needs a new pc_ver
    await expect(t.c.clicar({ n: 1 })).rejects.toThrow('pc_ver');
  });

  it('the server\'s own refusal becomes a PT-BR sentence', async () => {
    const call = vi.fn(async (tool: WinMcpTool) => {
      if (tool === 'Snapshot') return { text: SNAPSHOT };
      throw new WinMcpToolError('Failed to find element');
    });
    const t = setup({ port: { call } });
    await t.c.ver();
    await expect(t.c.clicar({ n: 1 })).rejects.toThrow('O Windows-MCP recusou');
  });

  it('every input is audited with the tool name only, never the text', async () => {
    const t = setup();
    await t.c.ver();
    await t.c.clicar({ n: 2 });
    await t.c.digitar('segredo-123');
    const audit = t.logs.filter((l) => l.msg === 'pc windows-mcp: input');
    expect(audit.map((a) => a.extra)).toEqual([{ tool: 'Click' }, { tool: 'Type' }]);
    expect(JSON.stringify(t.logs)).not.toContain('segredo-123');
  });

  it('pc_tela: refused with the setting off; a PNG with it on', async () => {
    const off = setup({ enabled: false });
    await expect(off.c.tela()).rejects.toThrow('motor experimental');
    const on = setup();
    expect(await on.c.tela()).toMatchObject({ data: 'UE5H', mimeType: 'image/png' });
    expect(on.w('Screenshot')).toHaveLength(1);
    const down = setup({ port: { ensure: vi.fn(async () => { throw new WinMcpUnavailable('x'); }) } });
    await expect(down.c.tela()).rejects.toThrow('uv e Python 3.14');
  });

  describe('review fixes', () => {
    it('pc_preencher on a button is refused (Type would click it), with no server call and no card', async () => {
      const t = setup();
      await t.c.ver();
      await expect(t.c.preencher(4, 'x')).rejects.toThrow('não aceita escrita direta');
      await expect(t.c.preencher(1, 'x')).rejects.toThrow('não aceita escrita direta');
      expect(t.w('Type')).toHaveLength(0);
    });

    it('pc_preencher on a field whose probed name is a final action is held for the card; cancel means no Type', async () => {
      const t = setup({ handlers: { probe: () => probeReply({ name: 'Excluir tudo' }) } });
      await t.c.ver();
      const p = t.c.preencher(2, 'x');
      const conf = await t.waitConfirm();
      expect(conf.text).toContain('para escrever nele');
      expect(t.w('Type')).toHaveLength(0);
      t.c.decide(conf.id, false);
      await expect(p).rejects.toThrow('NÃO FEITO');
      expect(t.w('Type')).toHaveLength(0);
    });

    it('pc_digitar: a stale click point is dropped on the next pc_ver and after the TTL; an element that became "Excluir tudo" there is held', async () => {
      let name = 'Campo';
      let clock = 1_000_000;
      const t = setup({ handlers: { probe: () => probeReply({ name }) }, now: () => clock });
      await t.c.ver();
      await t.c.clicar({ n: 2 });
      await t.c.ver();
      await expect(t.c.digitar('oi')).rejects.toThrow('último clique');
      await t.c.clicar({ n: 2 });
      clock += 20_000;
      await expect(t.c.digitar('oi')).rejects.toThrow('último clique');
      await t.c.clicar({ n: 2 });
      name = 'Excluir tudo';
      const p = t.c.digitar('oi');
      const conf = await t.waitConfirm();
      expect(t.w('Type')).toHaveLength(0);
      t.c.decide(conf.id, false);
      await expect(p).rejects.toThrow('NÃO FEITO');
      expect(t.w('Type')).toHaveLength(0);
    });

    it('a repeated shortcut stops when the foreground changes between repetitions', async () => {
      let fgCalls = 0;
      const t = setup({ handlers: { fg: () => ((++fgCalls) > 4 ? { ok: true, hwnd: 6, pid: 100, proc: 'notepad', title: 'Outra', focus: '' } : { ok: true, hwnd: 5, pid: 100, proc: 'notepad', title: 'Bloco', focus: '' }) } });
      await t.c.ver();
      await expect(t.c.tecla('tab', 5)).rejects.toThrow('mudou');
      expect(t.w('Shortcut').length).toBeLessThan(5);
      expect(t.w('Shortcut').length).toBeGreaterThan(0);
    });

    it('Parar aborts the call in flight and stops a repeated shortcut', async () => {
      let signal: AbortSignal | undefined;
      const call = vi.fn(async (tool: WinMcpTool, _a: Record<string, unknown>, _t?: number, s?: AbortSignal) => {
        if (tool === 'Snapshot') return { text: SNAPSHOT };
        signal = s;
        await new Promise<void>((_r, rej) => s?.addEventListener('abort', () => rej(new WinMcpDown('x'))));
        return { text: '' };
      });
      const t = setup({ port: { call } });
      await t.c.ver();
      const p = t.c.tecla('tab', 5);
      p.catch(() => {});
      for (let i = 0; i < 100 && !signal; i++) await new Promise((r) => setTimeout(r, 10));
      t.c.parar();
      await expect(p).rejects.toThrow('Parar');
      expect(signal?.aborted).toBe(true);
      expect(call.mock.calls.filter((c) => c[0] === 'Shortcut')).toHaveLength(1);
    });

    it('a long text is typed in chunks of 12 with the foreground checked between them', async () => {
      let fgCalls = 0;
      const t = setup({ handlers: { fg: () => ((++fgCalls) > 6 ? { ok: true, hwnd: 6, pid: 100, proc: 'notepad', title: 'Outra', focus: '' } : { ok: true, hwnd: 5, pid: 100, proc: 'notepad', title: 'Bloco', focus: '' }) } });
      await t.c.ver();
      await t.c.clicar({ n: 2 });
      await expect(t.c.digitar('a'.repeat(60))).rejects.toThrow('mudou');
      const typed = t.w('Type');
      expect(typed.length).toBeGreaterThan(0);
      expect(typed.length).toBeLessThan(5);
      expect(typed.every((x) => (x.args.text as string).length <= 12)).toBe(true);
      expect(typed[0]!.args.caret_position).toBeUndefined();
      if (typed[1]) expect(typed[1].args).toMatchObject({ clear: false, caret_position: 'end' });
    });

    it('the point is probed again right before the server acts: a different element there means no Click', async () => {
      let n = 0;
      const t = setup({ handlers: { probe: () => probeReply({ name: ++n >= 2 ? 'Excluir tudo' : 'Salvar' }) } });
      await t.c.ver();
      await expect(t.c.clicar({ n: 1 })).rejects.toThrow('último instante');
      expect(t.w('Click')).toHaveLength(0);
    });
  });
});
