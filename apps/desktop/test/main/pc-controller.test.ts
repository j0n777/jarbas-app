import { describe, expect, it, vi } from 'vitest';
import { ToolError } from '../../src/main/browser/controller';
import { PcController } from '../../src/main/pc/controller';
import { HelperDown, type HelperReply } from '../../src/main/pc/helper';

type Call = { op: string; args: Record<string, unknown> };
type Handler = (args: Record<string, unknown>, n: number) => HelperReply | Promise<HelperReply>;

const FORBID = 9999;
const elementsWith = (name: string): Handler => () => ({ ok: true, hwnd: 5, pid: 100, proc: 'notepad', title: 'Bloco', timedOut: false, elements: [{ name, kind: 'Button', x: 2220, y: 150, w: 90, h: 30 }] });
const probeReply = (o: Partial<Record<string, unknown>> = {}): HelperReply => ({ ok: true, hwnd: 5, pid: 100, proc: 'notepad', title: 'Bloco', name: 'Botão', kind: 'Button', focus: '', ...o });

function setup(handlers: Record<string, Handler> = {}, opts: { confirmTimeoutMs?: number; idleThresholdMs?: number; now?: () => number } = {}) {
  const calls: Call[] = [];
  const counts: Record<string, number> = {};
  const states: { busy: boolean; confirm?: { id: string; text: string } }[] = [];
  const defaults: Record<string, Handler> = {
    shot: () => ({ ok: true, data: 'QUJD', w: 1920, h: 1080, x: 1920, y: 0, pw: 1280, ph: 720, scale: 2 / 3, mon: 1, count: 2 }),
    elements: () => ({
      ok: true,
      hwnd: 5,
      pid: 100,
      proc: 'notepad',
      title: 'Bloco',
      timedOut: false,
      elements: [{ name: 'Botão', kind: 'Button', x: 2220, y: 150, w: 90, h: 30 }],
    }),
    probe: () => probeReply(),
    fg: () => ({ ok: true, hwnd: 5, pid: 100, proc: 'notepad', title: 'Bloco', focus: '' }),
    click: () => ({ ok: true }),
    type: () => ({ ok: true }),
    key: () => ({ ok: true }),
    scroll: () => ({ ok: true }),
    focus: () => ({ ok: true, focused: true }),
    windows: () => ({ ok: true, windows: [] }),
    idle: () => ({ ok: true, idleMs: 60_000 }),
    invoke: () => ({ ok: false, error: 'no_pattern' }),
    set_value: () => ({ ok: true }),
  };
  const table = { ...defaults, ...handlers };
  const helper = {
    call: vi.fn(async (op: string, args: Record<string, unknown> = {}) => {
      calls.push({ op, args });
      counts[op] = (counts[op] ?? 0) + 1;
      const h = table[op];
      if (!h) throw new Error(`unexpected op ${op}`);
      return h(args, counts[op]!);
    }),
  };
  const ui = { state: (s: (typeof states)[number]) => void states.push(s) };
  const c = new PcController({ helper, ui, log: () => {}, forbidPids: [FORBID], ...opts });
  const ops = (op: string) => calls.filter((x) => x.op === op);
  const lastConfirm = () => [...states].reverse().find((s) => s.confirm)?.confirm;
  const waitConfirm = async () => {
    for (let i = 0; i < 200; i++) {
      // the confirm is "live" only while the latest state still carries it
      const last = states[states.length - 1];
      if (last?.confirm) return last.confirm;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('no confirm was published');
  };
  return { c, helper, calls, ops, states, lastConfirm, waitConfirm };
}

describe('PcController.ver', () => {
  it('maps element boxes into screenshot space (scale 2/3, monitor offset)', async () => {
    const t = setup();
    const v = await t.c.ver();
    expect(v).toMatchObject({ jpg: 'QUJD', largura: 1920, altura: 1080, tela: 2, telas: 2, semLista: false, janela: { title: 'Bloco', proc: 'notepad' } });
    expect(v.elementos).toEqual([{ n: 1, papel: 'botão', nome: 'Botão', x: 200, y: 100, w: 60, h: 20 }]);
    // the element query is bounded to the screenshot's physical rectangle
    expect(t.ops('elements')[0]!.args).toMatchObject({ x: 1920, y: 0, w: 1280, h: 720 });
  });

  it('passes the screen number as a zero-based monitor', async () => {
    const t = setup();
    await t.c.ver(2);
    expect(t.ops('shot')[0]!.args).toMatchObject({ mon: 1 });
    await t.c.ver();
    expect(t.ops('shot')[1]!.args).not.toHaveProperty('mon');
  });

  it('reports semLista when the listing timed out', async () => {
    const t = setup({ elements: () => ({ ok: true, elements: [], timedOut: true, title: '', proc: '' }) });
    expect((await t.c.ver()).semLista).toBe(true);
  });
});

describe('PcController.clicar', () => {
  it('click by n uses the PHYSICAL center of the element', async () => {
    const t = setup();
    await t.c.ver();
    const r = await t.c.clicar({ n: 1 });
    expect(r.clicked).toBe(true);
    expect(t.ops('click')).toHaveLength(1);
    expect(t.ops('click')[0]!.args).toEqual({ x: 2265, y: 165, right: false, double: false });
    expect(t.ops('probe')[0]!.args).toEqual({ x: 2265, y: 165 });
  });

  it('click by x,y converts back with offset and scale; right and double are forwarded', async () => {
    const t = setup();
    await t.c.ver();
    await t.c.clicar({ x: 200, y: 100, botao: 'direito', duplo: true });
    expect(t.ops('click')[0]!.args).toEqual({ x: 2220, y: 150, right: true, double: true });
  });

  it('x,y before any pc_ver is a ToolError, and so is an n that is not in the list', async () => {
    const t = setup();
    await expect(t.c.clicar({ x: 1, y: 1 })).rejects.toThrow(/pc_ver/);
    await t.c.ver();
    await expect(t.c.clicar({ n: 7 })).rejects.toThrow(ToolError);
    expect(t.ops('click')).toHaveLength(0);
  });

  it('refuses (without clicking) when the probed window belongs to the Jarbas', async () => {
    const t = setup({ probe: () => probeReply({ pid: FORBID }) });
    await t.c.ver();
    await expect(t.c.clicar({ n: 1 })).rejects.toThrow(/próprio Jarbas/);
    expect(t.ops('click')).toHaveLength(0);
  });

  it('a final click (name Enviar) is held; nothing is clicked until decide(id, true)', async () => {
    const t = setup({ elements: elementsWith('Enviar'), probe: () => probeReply({ name: 'Enviar' }) });
    await t.c.ver();
    const p = t.c.clicar({ n: 1 });
    const confirm = await t.waitConfirm();
    expect(confirm.text).toContain('Enviar');
    await new Promise((r) => setTimeout(r, 30));
    expect(t.ops('click')).toHaveLength(0);
    t.c.decide('wrong-id', true);
    await new Promise((r) => setTimeout(r, 30));
    expect(t.ops('click')).toHaveLength(0);
    t.c.decide(confirm.id, true);
    const r = await p;
    expect(r.clicked).toBe(true);
    expect(t.ops('click')).toHaveLength(1);
    expect(t.states[t.states.length - 1]!.confirm).toBeUndefined();
  });

  it('final:true holds even on an innocent name', async () => {
    const t = setup();
    await t.c.ver();
    const p = t.c.clicar({ n: 1, final: true });
    t.c.decide((await t.waitConfirm()).id, false);
    expect((await p).clicked).toBe(false);
    expect(t.ops('click')).toHaveLength(0);
  });

  it('cancel returns clicked:false and never clicks', async () => {
    const t = setup({ probe: () => probeReply({ name: 'Enviar' }) });
    await t.c.ver();
    const p = t.c.clicar({ n: 1 });
    t.c.decide((await t.waitConfirm()).id, false);
    const r = await p;
    expect(r.clicked).toBe(false);
    expect(r.text).toMatch(/^NÃO FEITO\. O usuário cancelou/);
    expect(t.ops('click')).toHaveLength(0);
  });

  it('timeout counts as cancelled', async () => {
    const t = setup({ probe: () => probeReply({ name: 'Enviar' }) }, { confirmTimeoutMs: 30 });
    await t.c.ver();
    const r = await t.c.clicar({ n: 1 });
    expect(r.clicked).toBe(false);
    expect(r.text).toMatch(/não respondeu/);
    expect(t.ops('click')).toHaveLength(0);
  });

  it('after approval, a different window or element under the point means no click', async () => {
    const t = setup({ probe: (_a, n) => probeReply(n === 1 ? { name: 'Enviar' } : { name: 'Enviar', hwnd: 77 }) });
    await t.c.ver();
    const p = t.c.clicar({ n: 1 });
    t.c.decide((await t.waitConfirm()).id, true);
    const r = await p;
    expect(r.clicked).toBe(false);
    expect(r.text).toMatch(/NÃO CLICADO/);
    expect(t.ops('click')).toHaveLength(0);

    const t2 = setup({ probe: (_a, n) => probeReply(n === 1 ? { name: 'Enviar' } : { name: 'Outra coisa' }) });
    await t2.c.ver();
    const p2 = t2.c.clicar({ n: 1 });
    t2.c.decide((await t2.waitConfirm()).id, true);
    expect((await p2).clicked).toBe(false);
    expect(t2.ops('click')).toHaveLength(0);
  });

  it('a double click on a runnable file in Explorer is held', async () => {
    const t = setup({ elements: elementsWith('setup.exe'), probe: () => probeReply({ proc: 'explorer', name: 'setup.exe' }) });
    await t.c.ver();
    const p = t.c.clicar({ n: 1, duplo: true });
    const confirm = await t.waitConfirm();
    expect(confirm.text).toContain('setup.exe');
    t.c.decide(confirm.id, false);
    await p;
    expect(t.ops('click')).toHaveLength(0);
  });

  it('a helper refusal becomes a ToolError with the Portuguese message', async () => {
    const t = setup({ click: () => ({ ok: false, error: 'jarbas_window' }) });
    await t.c.ver();
    const e = await t.c.clicar({ n: 1 }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ToolError);
    expect((e as Error).message).toMatch(/janela do próprio Jarbas/);
  });

  it('a dead helper becomes a ToolError, not a raw HelperDown', async () => {
    const t = setup({
      probe: () => {
        throw new HelperDown('timeout');
      },
    });
    await t.c.ver();
    const e = await t.c.clicar({ n: 1 }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ToolError);
    expect((e as Error).message).toMatch(/não respondeu/);
  });
});

describe('PcController keyboard', () => {
  it('digitar types in a normal program', async () => {
    const t = setup();
    await t.c.ver();
    await t.c.digitar('olá');
    expect(t.ops('type')[0]!.args).toEqual({ text: 'olá' });
  });

  it('digitar is refused when the foreground is cmd, without a type call', async () => {
    const t = setup({ fg: () => ({ ok: true, hwnd: 5, pid: 100, proc: 'cmd', title: 'C:\\', focus: '' }) });
    await expect(t.c.digitar('del *.*')).rejects.toThrow(/não digita em cmd/);
    expect(t.ops('type')).toHaveLength(0);
  });

  it('digitar is refused when the foreground window is the Jarbas', async () => {
    const t = setup({ fg: () => ({ ok: true, hwnd: 5, pid: FORBID, proc: 'jarbas', title: 'Jarbas', focus: '' }) });
    await expect(t.c.digitar('oi')).rejects.toThrow(/próprio Jarbas/);
    expect(t.ops('type')).toHaveLength(0);
  });

  it('tecla sends a plain key press with the repeat count', async () => {
    const t = setup();
    await t.c.ver();
    const r = await t.c.tecla('ctrl+l', 2);
    expect(r.clicked).toBe(true);
    expect(r.text).toMatch(/em «Bloco»\.$/);
    expect(t.ops('key')[0]!.args).toEqual({ vks: [0x11, 0x4c], times: 2 });
  });

  it('digitar and tecla with no prior ver/focar/click are refused, without any type or key call', async () => {
    const t = setup();
    await expect(t.c.digitar('oi')).rejects.toThrow(ToolError);
    await expect(t.c.digitar('oi')).rejects.toThrow(/pc_ver/);
    await expect(t.c.tecla('enter')).rejects.toThrow(/pc_ver/);
    expect(t.ops('type')).toHaveLength(0);
    expect(t.ops('key')).toHaveLength(0);
  });

  it('if the foreground differs from what ver saw, digitar is refused and the target is cleared until ver again', async () => {
    let fgHwnd = 200;
    const t = setup({
      elements: () => ({ ok: true, hwnd: 100, pid: 100, proc: 'notepad', title: 'Bloco', timedOut: false, elements: [] }),
      fg: () => ({ ok: true, hwnd: fgHwnd, pid: 100, proc: 'notepad', title: 'Outro', focus: '' }),
    });
    await t.c.ver();
    await expect(t.c.digitar('oi')).rejects.toThrow(/A janela da frente mudou/);
    expect(t.ops('type')).toHaveLength(0);
    // the target was cleared: even if the foreground is now the old one, a new ver is needed
    fgHwnd = 100;
    await expect(t.c.digitar('oi')).rejects.toThrow(/pc_ver/);
    expect(t.ops('type')).toHaveLength(0);
    await t.c.ver();
    await t.c.digitar('oi');
    expect(t.ops('type')).toHaveLength(1);
  });

  it('after a successful focar the keyboard goes to that window', async () => {
    const t = setup({
      windows: () => ({ ok: true, windows: [{ hwnd: 33, title: 'Calc', proc: 'calc', pid: 101, min: false }] }),
      fg: () => ({ ok: true, hwnd: 33, pid: 101, proc: 'calc', title: 'Calc', focus: '' }),
    });
    await t.c.janelas();
    await t.c.focar(1);
    const r = await t.c.tecla('f5');
    expect(r.clicked).toBe(true);
    expect(t.ops('key')).toHaveLength(1);
  });

  it('a click makes the clicked window the keyboard target', async () => {
    const t = setup({ probe: () => probeReply({ hwnd: 5 }), fg: () => ({ ok: true, hwnd: 5, pid: 100, proc: 'notepad', title: 'Bloco', focus: '' }) });
    await t.c.ver();
    await t.c.clicar({ n: 1 });
    await t.c.digitar('x');
    expect(t.ops('type')).toHaveLength(1);
  });

  it('media tecla works with no target', async () => {
    const t = setup();
    const r = await t.c.tecla('mudo');
    expect(r.clicked).toBe(true);
    expect(t.ops('key')[0]!.args).toMatchObject({ media: true });
  });

  it('tecla media key goes out as media:true even if the foreground is cmd', async () => {
    const t = setup({ fg: () => ({ ok: true, hwnd: 5, pid: 100, proc: 'cmd', title: '', focus: '' }) });
    await t.c.tecla('proxima');
    expect(t.ops('key')[0]!.args).toMatchObject({ vks: [0xb0], media: true, times: 1 });
    expect(t.ops('fg')).toHaveLength(0);
  });

  it('tecla refuses unknown and blocked combinations, and any key in a terminal', async () => {
    const t = setup({ fg: () => ({ ok: true, hwnd: 5, pid: 100, proc: 'powershell', title: '', focus: '' }) });
    await expect(t.c.tecla('banana')).rejects.toThrow(ToolError);
    await expect(t.c.tecla('win+r')).rejects.toThrow(/Executar/);
    await expect(t.c.tecla('enter')).rejects.toThrow(/não digita em powershell/);
    expect(t.ops('key')).toHaveLength(0);
  });

  it('tecla enter in WhatsApp is held, then pressed once (vezes is not repeated after approval)', async () => {
    const t = setup({ fg: () => ({ ok: true, hwnd: 5, pid: 100, proc: 'WhatsApp', title: 'WhatsApp', focus: 'Digite uma mensagem' }) });
    await t.c.ver();
    const p = t.c.tecla('enter', 3);
    const confirm = await t.waitConfirm();
    expect(confirm.text).toContain('enter');
    await new Promise((r) => setTimeout(r, 30));
    expect(t.ops('key')).toHaveLength(0);
    t.c.decide(confirm.id, true);
    const r = await p;
    expect(r.clicked).toBe(true);
    expect(t.ops('key')).toHaveLength(1);
    expect(t.ops('key')[0]!.args).toEqual({ vks: [0x0d], times: 1 });
  });

  it('tecla held: a different foreground window after approval means no key', async () => {
    const t = setup({ fg: (_a, n) => ({ ok: true, hwnd: n === 1 ? 5 : 6, pid: 100, proc: 'whatsapp', title: 'W', focus: '' }) });
    await t.c.ver();
    const p = t.c.tecla('enter');
    t.c.decide((await t.waitConfirm()).id, true);
    const r = await p;
    expect(r.clicked).toBe(false);
    expect(t.ops('key')).toHaveLength(0);
  });

  it('tecla held and cancelled: nothing pressed', async () => {
    const t = setup({ fg: () => ({ ok: true, hwnd: 5, pid: 100, proc: 'whatsapp', title: 'W', focus: '' }) });
    await t.c.ver();
    const p = t.c.tecla('enter');
    t.c.decide((await t.waitConfirm()).id, false);
    expect((await p).clicked).toBe(false);
    expect(t.ops('key')).toHaveLength(0);
  });
});

describe('PcController hardening', () => {
  it.each(['WindowsTerminal', 'osk', 'mstsc'])('clicar refuses a probe in %s without a click', async (proc) => {
    const t = setup({ probe: () => probeReply({ proc }) });
    await t.c.ver();
    await expect(t.c.clicar({ n: 1 })).rejects.toThrow(ToolError);
    expect(t.ops('click')).toHaveLength(0);
  });

  it('focar refuses a pointer-blocked window without a focus call', async () => {
    const t = setup({ windows: () => ({ ok: true, windows: [{ hwnd: 44, title: 'Terminal', proc: 'WindowsTerminal', pid: 102, min: false }] }) });
    await t.c.janelas();
    await expect(t.c.focar(1)).rejects.toThrow(/não clica em/);
    expect(t.ops('focus')).toHaveLength(0);
  });

  it('digitar refuses text naming a runnable file, without a type call', async () => {
    const t = setup();
    await t.c.ver();
    await expect(t.c.digitar('x.bat')).rejects.toThrow(/executa/);
    expect(t.ops('type')).toHaveLength(0);
  });

  it('tecla f12 in brave is refused, without a key call', async () => {
    const t = setup({ fg: () => ({ ok: true, hwnd: 5, pid: 100, proc: 'brave', title: 'Site', focus: '' }) });
    await t.c.ver();
    await expect(t.c.tecla('f12')).rejects.toThrow(/desenvolvedor/);
    expect(t.ops('key')).toHaveLength(0);
  });

  it('a held key is dropped after approval when the title or the focused field changed (same hwnd)', async () => {
    for (const change of ['title', 'focus'] as const) {
      const t = setup({
        fg: (_a, n) => ({ ok: true, hwnd: 5, pid: 100, proc: 'whatsapp', title: change === 'title' && n > 1 ? 'Outra conversa' : 'W', focus: change === 'focus' && n > 1 ? 'Outro campo' : 'Campo' }),
      });
      await t.c.ver();
      const p = t.c.tecla('enter');
      t.c.decide((await t.waitConfirm()).id, true);
      const r = await p;
      expect(r.clicked, change).toBe(false);
      expect(r.text, change).toMatch(/NÃO APERTADO/);
      expect(t.ops('key'), change).toHaveLength(0);
    }
  });
});

describe('PcController.rolar, janelas, focar', () => {
  it('rolar needs pc_ver first, then scrolls at the window center or at a converted point', async () => {
    const t = setup();
    await expect(t.c.rolar('baixo')).rejects.toThrow(/pc_ver/);
    await t.c.ver();
    await t.c.rolar('baixo', 2);
    expect(t.ops('scroll')[0]!.args).toEqual({ x: 1920 + 640, y: 360, wheel: -240, hwheel: 0 });
    await t.c.rolar('direita', 1, 200, 100);
    expect(t.ops('scroll')[1]!.args).toEqual({ x: 2220, y: 150, wheel: 0, hwheel: 120 });
  });

  it('janelas filters out the Jarbas pids and focar uses the listed hwnd', async () => {
    const t = setup({
      windows: () => ({
        ok: true,
        windows: [
          { hwnd: 11, title: 'Jarbas', proc: 'jarbas', pid: FORBID, min: false },
          { hwnd: 22, title: 'Bloco', proc: 'notepad', pid: 100, min: false },
          { hwnd: 33, title: 'Calc', proc: 'calc', pid: 101, min: true },
        ],
      }),
    });
    const list = await t.c.janelas();
    expect(list).toEqual([
      { n: 1, title: 'Bloco', proc: 'notepad', min: false },
      { n: 2, title: 'Calc', proc: 'calc', min: true },
    ]);
    const msg = await t.c.focar(2);
    expect(t.ops('focus')[0]!.args).toEqual({ hwnd: 33 });
    expect(msg).toMatch(/em primeiro plano/);
  });

  it('focar before janelas, or with a bad n, is a ToolError; a refused focus says so', async () => {
    const t = setup({ windows: () => ({ ok: true, windows: [{ hwnd: 22, title: 'Bloco', proc: 'notepad', pid: 100, min: false }] }), focus: () => ({ ok: true, focused: false }) });
    await expect(t.c.focar(1)).rejects.toThrow(/pc_janelas/);
    await t.c.janelas();
    await expect(t.c.focar(5)).rejects.toThrow(ToolError);
    expect(await t.c.focar(1)).toMatch(/não deixou/);
  });

  it('focar with a helper no_window refusal is a ToolError', async () => {
    const t = setup({
      windows: () => ({ ok: true, windows: [{ hwnd: 22, title: 'Bloco', proc: 'notepad', pid: 100, min: false }] }),
      focus: () => ({ ok: false, error: 'no_window' }),
    });
    await t.c.janelas();
    await expect(t.c.focar(1)).rejects.toThrow(/não existe mais/);
  });
});

describe('PcController state', () => {
  it('publishes busy true while a call runs', async () => {
    let busyDuring: boolean | undefined;
    const t = setup();
    t.helper.call.mockImplementationOnce(async () => {
      busyDuring = t.states[t.states.length - 1]?.busy;
      return { ok: true, data: '', w: 10, h: 10, x: 0, y: 0, pw: 10, ph: 10, scale: 1, mon: 0, count: 1 };
    });
    await t.c.ver();
    expect(busyDuring).toBe(true);
  });

  it('tools run one at a time, in order', async () => {
    const order: string[] = [];
    const t = setup({
      fg: async () => {
        order.push('fg:start');
        await new Promise((r) => setTimeout(r, 30));
        order.push('fg:end');
        return { ok: true, hwnd: 5, pid: 100, proc: 'notepad', title: '', focus: '' };
      },
      type: () => {
        order.push('type');
        return { ok: true };
      },
      windows: () => {
        order.push('windows');
        return { ok: true, windows: [] };
      },
    });
    await t.c.ver();
    order.length = 0;
    await Promise.all([t.c.digitar('a'), t.c.janelas()]);
    expect(order).toEqual(['fg:start', 'fg:end', 'type', 'windows']);
  });

  it('parar() makes the next tool reject', async () => {
    const t = setup();
    t.c.parar();
    await expect(t.c.ver()).rejects.toThrow(/Parar/);
    await expect(t.c.janelas()).rejects.toBeInstanceOf(ToolError);
    expect(t.calls).toHaveLength(0);
    expect(t.states[t.states.length - 1]!.busy).toBe(false);
  });

  it('parar() expires after PC_STOP_MS (injected clock)', async () => {
    let now = 1_000_000;
    const calls: string[] = [];
    const c = new PcController({
      helper: { call: async (op) => (calls.push(op), { ok: true, windows: [] }) },
      ui: { state: () => {} },
      log: () => {},
      forbidPids: [],
      now: () => now,
    });
    c.parar();
    await expect(c.janelas()).rejects.toThrow(/Parar/);
    now += 20_001;
    await expect(c.janelas()).resolves.toEqual([]);
  });

  it('parar() stops the helper process when the port has stop()', async () => {
    const stop = vi.fn();
    const c = new PcController({ helper: { call: async () => ({ ok: true }), stop }, ui: { state: () => {} }, log: () => {}, forbidPids: [] });
    c.parar();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('parar() cancels a pending hold, and nothing is clicked', async () => {
    const t = setup({ probe: () => probeReply({ name: 'Enviar' }) });
    await t.c.ver();
    const p = t.c.clicar({ n: 1 });
    await t.waitConfirm();
    t.c.parar();
    const r = await p;
    expect(r.clicked).toBe(false);
    expect(t.ops('click')).toHaveLength(0);
    expect(t.states[t.states.length - 1]!.confirm).toBeUndefined();
  });

  it('close() cancels a pending hold', async () => {
    const t = setup({ probe: () => probeReply({ name: 'Enviar' }) });
    await t.c.ver();
    const p = t.c.clicar({ n: 1 });
    await t.waitConfirm();
    t.c.close();
    expect((await p).clicked).toBe(false);
  });
});

describe('PcController idle guard', () => {
  it('refuses click, type, key, scroll, focus and fill while the user is using the PC, without any input call', async () => {
    const t = setup({ idle: () => ({ ok: true, idleMs: 1000 }), windows: () => ({ ok: true, windows: [{ hwnd: 22, title: 'Bloco', proc: 'notepad', pid: 100, min: false }] }) });
    await t.c.ver();
    await t.c.janelas();
    const busy = /usando o computador agora/;
    await expect(t.c.clicar({ n: 1 })).rejects.toThrow(busy);
    await expect(t.c.digitar('oi')).rejects.toThrow(busy);
    await expect(t.c.tecla('tab')).rejects.toThrow(busy);
    await expect(t.c.rolar('baixo')).rejects.toThrow(busy);
    await expect(t.c.focar(1)).rejects.toThrow(busy);
    await expect(t.c.preencher(1, 'x')).rejects.toThrow(busy);
    for (const op of ['click', 'invoke', 'type', 'key', 'scroll', 'focus', 'set_value']) expect(t.ops(op), op).toHaveLength(0);
  });

  it('reading is never blocked, and media keys are not guarded', async () => {
    const t = setup({ idle: () => ({ ok: true, idleMs: 100 }) });
    await t.c.ver();
    expect((await t.c.tecla('tocar_pausar')).clicked).toBe(true);
    expect(await setup({ idle: () => ({ ok: true, idleMs: 100 }) }).c.ocioso()).toEqual({ segundos: 0, usando: true });
  });

  it('the threshold is configurable', async () => {
    const t = setup({ idle: () => ({ ok: true, idleMs: 3000 }) }, { idleThresholdMs: 2000 });
    await t.c.ver();
    await t.c.digitar('oi');
    expect(t.ops('type')).toHaveLength(1);
  });

  it('only input inside our latest action is ours: a user typing between chained actions is seen', async () => {
    let tick = 100_000;
    let last = 0;
    const t = setup({ idle: () => ({ ok: true, idleMs: tick - last, tick, last }), key: () => ({ ok: true, t0: 100_000, t1: 100_100 }) });
    await t.c.ver();
    last = 40_000;
    await t.c.tecla('tab'); // the user is idle: allowed
    tick = 102_000;
    last = 100_100; // the only input is our own key
    await t.c.tecla('tab');
    expect(t.ops('key')).toHaveLength(2);
    tick = 104_000;
    last = 103_900; // the user types 100 ms before the next chained action
    await expect(t.c.tecla('tab')).rejects.toThrow(/usando o computador agora/);
    expect(t.ops('key')).toHaveLength(2);
  });

  it('input right after the grace window of our action is the user, even a few ms later', async () => {
    const t = setup({ idle: () => ({ ok: true, idleMs: 100, tick: 5000, last: 4900 }), click: () => ({ ok: true, t0: 4000, t1: 4600 }), key: () => ({ ok: true, t0: 4000, t1: 4600 }) });
    await t.c.ver();
    await expect(t.c.tecla('tab')).rejects.toThrow(/usando/); // no action of ours yet
    const own = setup({ idle: () => ({ ok: true, idleMs: 100, tick: 5000, last: 4900 }), key: () => ({ ok: true, t0: 4000, t1: 4600 }), scroll: () => ({ ok: true, t0: 4000, t1: 4600 }) });
    await own.c.ver();
    await own.c.tecla('tocar_pausar'); // unguarded, and it records t0/t1 of our input
    await expect(own.c.tecla('tab')).rejects.toThrow(/usando/); // last 4900 > 4600 + 250
  });

  it('invoke and set_value send no input, so they are never taken as our own', async () => {
    const t = setup({ idle: () => ({ ok: true, idleMs: 100, tick: 5000, last: 4900 }), invoke: () => ({ ok: true, via: 'invoke', t0: 4800, t1: 4900 }), set_value: () => ({ ok: true, t0: 4800, t1: 4900 }) });
    await t.c.ver();
    await expect(t.c.clicar({ n: 1 })).rejects.toThrow(/usando/);
    expect(t.ops('invoke')).toHaveLength(0);
    const calm = setup({ invoke: () => ({ ok: true, via: 'invoke', t0: 4800, t1: 4900 }) });
    await calm.c.ver();
    await calm.c.clicar({ n: 1 }); // invoked while the user is away
    await calm.c.preencher(1, 'x');
    // an input only from the user right after: the invoke must not have become our own window
    const after = setup({ idle: () => ({ ok: true, idleMs: 100, tick: 5000, last: 4900 }) });
    await after.c.ver();
    await expect(after.c.digitar('x')).rejects.toThrow(/usando/);
  });

  it('a held final action is not blocked by the user clicking the card', async () => {
    let idle = 60_000;
    const t = setup({ idle: () => ({ ok: true, idleMs: idle }), probe: () => probeReply({ name: 'Enviar' }) });
    await t.c.ver();
    const p = t.c.clicar({ n: 1 });
    const confirm = await t.waitConfirm();
    idle = 100; // the user's own click on the dock
    t.c.decide(confirm.id, true);
    expect((await p).clicked).toBe(true);
  });

  it('the helper failing to read the idle time means no action', async () => {
    const t = setup({ idle: () => ({ ok: false, error: 'idle_unavailable' }) });
    await t.c.ver();
    await expect(t.c.digitar('oi')).rejects.toThrow(/não consegui saber/i);
    expect(t.ops('type')).toHaveLength(0);
  });

  it('pc_ocioso uses the wrap-safe tick difference when the helper gives raw ticks', async () => {
    const t = setup({ idle: () => ({ ok: true, idleMs: 1, tick: 5, last: 4_294_967_290 }) });
    expect(await t.c.ocioso()).toEqual({ segundos: 0, usando: true });
    const t2 = setup({ idle: () => ({ ok: true, idleMs: 1, tick: 20_000, last: 4_294_967_290 }) });
    expect(await t2.c.ocioso()).toEqual({ segundos: 20, usando: false });
  });
});

describe('PcController target guard', () => {
  it('click, scroll, type and fill are refused when another window came to the front since pc_ver', async () => {
    let fgHwnd = 5;
    const t = setup({ fg: () => ({ ok: true, hwnd: fgHwnd, pid: 100, proc: 'notepad', title: 'Outro', focus: '' }) });
    await t.c.ver();
    fgHwnd = 7;
    await expect(t.c.clicar({ n: 1 })).rejects.toThrow(/pc_ver de novo/);
    await expect(t.c.rolar('baixo')).rejects.toThrow(/pc_ver de novo/);
    await expect(t.c.digitar('oi')).rejects.toThrow(/pc_ver de novo/);
    await expect(t.c.preencher(1, 'x')).rejects.toThrow(/pc_ver de novo/);
    for (const op of ['probe', 'click', 'invoke', 'scroll', 'type', 'set_value']) expect(t.ops(op), op).toHaveLength(0);
  });

  it('pc_focar is exempt and makes the focused window the new reference', async () => {
    let fgHwnd = 5;
    const t = setup({
      fg: () => ({ ok: true, hwnd: fgHwnd, pid: 100, proc: 'notepad', title: 'T', focus: '' }),
      windows: () => ({ ok: true, windows: [{ hwnd: 22, title: 'Bloco', proc: 'notepad', pid: 100, min: false }] }),
    });
    await t.c.ver();
    fgHwnd = 7;
    await t.c.janelas();
    await t.c.focar(1); // allowed although the foreground is not the one pc_ver saw
    fgHwnd = 22;
    await t.c.rolar('baixo');
    expect(t.ops('scroll')).toHaveLength(1);
  });
});

describe('PcController element actions', () => {
  it('pc_clicar by n invokes the element: no mouse click', async () => {
    const t = setup({ invoke: () => ({ ok: true, via: 'invoke' }) });
    await t.c.ver();
    const r = await t.c.clicar({ n: 1 });
    expect(r.clicked).toBe(true);
    expect(r.text).toMatch(/^Acionei/);
    expect(t.ops('invoke')[0]!.args).toEqual({ n: 1, hwnd: 5 });
    expect(t.ops('click')).toHaveLength(0);
  });

  it('falls back to the real click when the element has no pattern; right and double clicks never invoke', async () => {
    const t = setup();
    await t.c.ver();
    await t.c.clicar({ n: 1 });
    expect(t.ops('invoke')).toHaveLength(1);
    expect(t.ops('click')).toHaveLength(1);
    await t.c.clicar({ n: 1, botao: 'direito' });
    await t.c.clicar({ n: 1, duplo: true });
    expect(t.ops('invoke')).toHaveLength(1);
    expect(t.ops('click')).toHaveLength(3);
  });

  it('a vanished element is an error, not a click on stale coordinates', async () => {
    const t = setup({ invoke: () => ({ ok: false, error: 'no_element' }) });
    await t.c.ver();
    await expect(t.c.clicar({ n: 1 })).rejects.toThrow(/não existe mais/);
    expect(t.ops('click')).toHaveLength(0);
  });

  it('a final element still waits for the card, and is invoked only after approval', async () => {
    const t = setup({ invoke: () => ({ ok: true, via: 'invoke' }), probe: () => probeReply({ name: 'Enviar' }) });
    await t.c.ver();
    const p = t.c.clicar({ n: 1 });
    const confirm = await t.waitConfirm();
    expect(t.ops('invoke')).toHaveLength(0);
    t.c.decide(confirm.id, true);
    expect((await p).text).toMatch(/acionei/);
    expect(t.ops('invoke')).toHaveLength(1);
  });

  it('a helper refusal on invoke (Jarbas window) is not retried as a click', async () => {
    const t = setup({ invoke: () => ({ ok: false, error: 'jarbas_window' }) });
    await t.c.ver();
    await expect(t.c.clicar({ n: 1 })).rejects.toThrow(/do próprio Jarbas/);
    expect(t.ops('click')).toHaveLength(0);
  });

  it('preencher sends the element number and text to set_value', async () => {
    const t = setup();
    await t.c.ver();
    await t.c.preencher(1, 'Maria');
    expect(t.ops('set_value')[0]!.args).toEqual({ n: 1, hwnd: 5, text: 'Maria' });
  });

  it('preencher: a field without direct write is a clear error; an unknown n is too', async () => {
    const t = setup({ set_value: () => ({ ok: false, error: 'no_value' }) });
    await t.c.ver();
    await expect(t.c.preencher(1, 'x')).rejects.toThrow(/não aceita escrita direta/);
    await expect(t.c.preencher(9, 'x')).rejects.toThrow(/pc_ver de novo/);
  });

  it('preencher uses the typing refusals: terminals, the Jarbas and runnable file names', async () => {
    const term = setup({ fg: () => ({ ok: true, hwnd: 5, pid: 100, proc: 'cmd', title: 'cmd', focus: '' }) });
    await term.c.ver();
    await expect(term.c.preencher(1, 'dir')).rejects.toThrow(/não digita em cmd/);
    const jarbas = setup({ fg: () => ({ ok: true, hwnd: 5, pid: FORBID, proc: 'jarbas', title: 'J', focus: '' }) });
    await jarbas.c.ver();
    await expect(jarbas.c.preencher(1, 'x')).rejects.toThrow(/próprio Jarbas/);
    const exe = setup();
    await exe.c.ver();
    await expect(exe.c.preencher(1, 'C:\\tmp\\setup.exe')).rejects.toThrow(/executa/);
    for (const x of [term, jarbas, exe]) expect(x.ops('set_value')).toHaveLength(0);
  });

  it('preencher in a chat app fills the field; Enter after it is still the held card', async () => {
    const wa = { ok: true, hwnd: 5, pid: 100, proc: 'whatsapp', title: 'WhatsApp', focus: 'Digite uma mensagem' };
    const t = setup({ fg: () => wa });
    await t.c.ver();
    await t.c.preencher(1, 'chego às 8');
    expect(t.ops('set_value')).toHaveLength(1);
    const p = t.c.tecla('enter');
    const confirm = await t.waitConfirm();
    expect(t.ops('key')).toHaveLength(0);
    t.c.decide(confirm.id, false);
    expect((await p).clicked).toBe(false);
    expect(t.ops('key')).toHaveLength(0);
  });
});

describe('PcController.ver with janela', () => {
  const wins = (): HelperReply => ({
    ok: true,
    windows: [
      { hwnd: 5, title: 'Bloco', proc: 'notepad', pid: 100, min: false },
      { hwnd: 33, title: 'Calc', proc: 'calc', pid: 101, min: false },
    ],
  });
  const calcEls = (kind = 'Button'): Handler => (a) => ({ ok: true, hwnd: a.hwnd, pid: 101, proc: 'calc', title: 'Calc', timedOut: false, elements: [{ name: 'Igual', kind, x: 2220, y: 150, w: 90, h: 30 }] });

  it('reads another window by hwnd, read-only: no focus call, the foreground stays the reference', async () => {
    const t = setup({ windows: wins, elements: calcEls() });
    await t.c.janelas();
    const v = await t.c.ver(undefined, 2);
    expect(t.ops('elements')[0]!.args).toMatchObject({ hwnd: 33 });
    expect(v.janela).toEqual({ title: 'Calc', proc: 'calc', fundo: true });
    expect(v.elementos[0]).toMatchObject({ n: 1, nome: 'Igual' });
    expect(t.ops('focus')).toHaveLength(0);
    // the keyboard target was not moved to the background window
    await expect(t.c.digitar('x')).rejects.toThrow(/pc_ver/);
  });

  it('a covered background element is not clicked blindly; invoke works without any click', async () => {
    const covered = setup({ windows: wins, elements: calcEls(), probe: () => probeReply({ hwnd: 5 }) });
    await covered.c.janelas();
    await covered.c.ver(undefined, 2);
    await expect(covered.c.clicar({ n: 1 })).rejects.toThrow(/coberta por outra/);
    expect(covered.ops('click')).toHaveLength(0);
    const free = setup({ windows: wins, elements: calcEls(), probe: () => probeReply({ hwnd: 5 }), invoke: () => ({ ok: true, via: 'invoke' }) });
    await free.c.janelas();
    await free.c.ver(undefined, 2);
    expect((await free.c.clicar({ n: 1 })).clicked).toBe(true);
    expect(free.ops('click')).toHaveLength(0);
  });

  it('pc_preencher refuses a field of a background window', async () => {
    const t = setup({ windows: wins, elements: calcEls('Edit') });
    await t.c.janelas();
    await t.c.ver(undefined, 2);
    await expect(t.c.preencher(1, 'x')).rejects.toThrow(/não está na frente/);
    expect(t.ops('set_value')).toHaveLength(0);
  });

  it('a janela number that is not in the list is an error, before any screenshot', async () => {
    const t = setup();
    await expect(t.c.ver(undefined, 1)).rejects.toThrow(/pc_janelas/);
    expect(t.ops('shot')).toHaveLength(0);
  });
});

describe('PcController review fixes', () => {
  const listing = (o: { kind: string; proc?: string; name?: string; hwnd?: number; pid?: number }): Handler => () => ({
    ok: true,
    hwnd: o.hwnd ?? 5,
    pid: o.pid ?? 100,
    proc: o.proc ?? 'notepad',
    title: 'T',
    timedOut: false,
    elements: [{ name: o.name ?? 'Item', kind: o.kind, x: 2220, y: 150, w: 90, h: 30 }],
  });

  it('list, grid and tree items are never invoked (Invoke opens them): the real click classification applies', async () => {
    for (const kind of ['ListItem', 'DataItem', 'TreeItem']) {
      const t = setup({ elements: listing({ kind, proc: 'explorer' }), invoke: () => ({ ok: true, via: 'invoke' }) });
      await t.c.ver();
      await t.c.clicar({ n: 1 });
      expect(t.ops('invoke'), kind).toHaveLength(0);
      expect(t.ops('click'), kind).toHaveLength(1);
    }
  });

  it('finality uses the element\'s own program, not the one under the probe point', async () => {
    const t = setup({ elements: listing({ kind: 'Button', proc: 'explorer', name: 'Abrir' }), probe: () => probeReply({ proc: 'notepad', name: 'Abrir' }) });
    await t.c.ver();
    const p = t.c.clicar({ n: 1 });
    const confirm = await t.waitConfirm();
    expect(t.ops('invoke')).toHaveLength(0);
    t.c.decide(confirm.id, false);
    expect((await p).clicked).toBe(false);
  });

  it('the element\'s program is checked against the pointer-blocked list and the Jarbas pids too', async () => {
    const term = setup({ elements: listing({ kind: 'Button', proc: 'cmd' }) });
    await term.c.ver();
    await expect(term.c.clicar({ n: 1 })).rejects.toThrow(/não clica em cmd/);
    const own = setup({ elements: listing({ kind: 'Button', pid: FORBID }) });
    await own.c.ver();
    await expect(own.c.clicar({ n: 1 })).rejects.toThrow(/próprio Jarbas/);
    for (const x of [term, own]) expect(x.ops('invoke').length + x.ops('click').length).toBe(0);
  });

  it('invoke and set_value carry the hwnd recorded at pc_ver, so a stale list is refused by the helper', async () => {
    const t = setup({ invoke: () => ({ ok: false, error: 'stale' }) });
    await t.c.ver();
    expect(t.ops('invoke')).toHaveLength(0);
    await expect(t.c.clicar({ n: 1 })).rejects.toThrow(/lista de elementos mudou/);
    expect(t.ops('invoke')[0]!.args).toEqual({ n: 1, hwnd: 5 });
    expect(t.ops('click')).toHaveLength(0);
    const s = setup();
    await s.c.ver();
    await s.c.preencher(1, 'x');
    expect(s.ops('set_value')[0]!.args).toEqual({ n: 1, hwnd: 5, text: 'x' });
  });

  it('a failed pc_ver (even a janela one) clears the old list and the reference window', async () => {
    let fail = false;
    const t = setup({
      windows: () => ({ ok: true, windows: [{ hwnd: 33, title: 'Calc', proc: 'calc', pid: 101, min: false }] }),
      elements: (a) => {
        if (fail) throw new HelperDown('timeout');
        return { ok: true, hwnd: a.hwnd ?? 5, pid: 100, proc: 'notepad', title: 'T', timedOut: false, elements: [{ name: 'B', kind: 'Button', x: 2220, y: 150, w: 90, h: 30 }] };
      },
    });
    await t.c.janelas();
    await t.c.ver();
    fail = true;
    await expect(t.c.ver(undefined, 1)).rejects.toThrow(ToolError);
    await expect(t.c.clicar({ n: 1 })).rejects.toThrow(/não está na última lista/);
    await expect(t.c.preencher(1, 'x')).rejects.toThrow(/não está na última lista/);
    await expect(t.c.rolar('baixo')).rejects.toThrow(/pc_ver/);
    expect(t.ops('click').length + t.ops('invoke').length + t.ops('set_value').length + t.ops('scroll').length).toBe(0);
  });

  it('a pc_ver that finds no foreground window (hwnd 0) leaves no valid target: input is refused', async () => {
    const t = setup({ elements: listing({ kind: 'Button', hwnd: 0 }), fg: () => ({ ok: true, hwnd: 0, pid: 0, proc: '', title: '', focus: '' }) });
    await t.c.ver();
    await expect(t.c.rolar('baixo')).rejects.toThrow(/pc_ver/);
    await expect(t.c.clicar({ n: 1 })).rejects.toThrow(/pc_ver/);
    expect(t.ops('scroll').length + t.ops('click').length + t.ops('invoke').length).toBe(0);
  });

  it('an invoke that times out may have happened: no retry, no click, and nothing else until pc_ver', async () => {
    const t = setup({ invoke: () => ({ ok: false, error: 'timeout' }) });
    await t.c.ver();
    await expect(t.c.clicar({ n: 1 })).rejects.toThrow(/PODE ter acontecido.*NÃO repita/);
    expect(t.ops('invoke')).toHaveLength(1);
    expect(t.ops('click')).toHaveLength(0);
    await expect(t.c.clicar({ n: 1 })).rejects.toThrow(/não está na última lista/);
    await expect(t.c.rolar('baixo')).rejects.toThrow(/pc_ver/);
    expect(t.ops('invoke')).toHaveLength(1);
  });

  it('a helper that stops answering during invoke or set_value is the same maybe-happened result', async () => {
    const t = setup({
      invoke: () => {
        throw new HelperDown('timeout');
      },
      set_value: () => {
        throw new HelperDown('timeout');
      },
    });
    await t.c.ver();
    await expect(t.c.clicar({ n: 1 })).rejects.toThrow(/PODE ter acontecido/);
    await t.c.ver();
    await expect(t.c.preencher(1, 'x')).rejects.toThrow(/PODE ter acontecido/);
  });
});
