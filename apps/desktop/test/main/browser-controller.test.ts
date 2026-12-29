import { describe, expect, it, vi } from 'vitest';
import { BrowserController } from '../../src/main/browser/controller';

type Cmd = { method: string; params: Record<string, unknown> };

/** A guest WebContents as far as the controller uses it: a recording debugger, canned page answers, a fake capture. */
function fakeGuest(page: { name: () => string; size?: { w: number; h: number }; capture?: { width: number; height: number } }) {
  const cmds: Cmd[] = [];
  let attached = false;
  const cap = page.capture ?? { width: 1920, height: 1080 };
  const image = (w: number, h: number) => ({
    getSize: () => ({ width: w, height: h }),
    resize: (o: { width: number }) => image(o.width, Math.round((h * o.width) / w)),
    toPNG: () => Buffer.from(`png${w}x${h}`),
  });
  const guest = {
    isDestroyed: () => false,
    isLoading: () => false,
    getURL: () => 'https://site.test/p',
    getTitle: () => 'Site',
    once: () => guest,
    on: () => guest,
    capturePage: async () => image(cap.width, cap.height),
    debugger: {
      isAttached: () => attached,
      attach: () => {
        attached = true;
      },
      once: () => {},
      sendCommand: async (method: string, params: Record<string, unknown> = {}) => {
        cmds.push({ method, params });
        if (method !== 'Runtime.evaluate') return {};
        const e = String(params.expression);
        const size = page.size ?? { w: 1920, h: 1080 };
        if (e.startsWith('({ w: window.innerWidth')) return { result: { value: size } };
        if (e.includes("defineProperty(window, '__jarbasEls'"))
          return { result: { value: { w: size.w, h: size.h, els: [{ papel: 'button', nome: 'Curtir', x: 960, y: 300, w: 90, h: 30 }] } } };
        if (e.includes('window.__jarbasEls[n - 1]')) return { result: { value: { x: 100, y: 200, name: page.name() } } };
        if (e.includes('elementFromPoint(x, y)')) return { result: { value: { name: page.name() } } };
        return { result: {} };
      },
    },
  };
  return { guest, cmds };
}

function setup(page: Parameters<typeof fakeGuest>[0], confirmTimeoutMs = 5000) {
  const states: { busy: boolean; confirm?: { id: string; name: string } }[] = [];
  const ui = { open: vi.fn(() => true), state: (s: (typeof states)[number]) => void states.push(s) };
  const c = new BrowserController({ ui, log: () => {}, confirmTimeoutMs });
  const g = fakeGuest(page);
  c.attach(g.guest as never);
  const presses = () => g.cmds.filter((x) => x.method === 'Input.dispatchMouseEvent' && x.params.type === 'mousePressed');
  const lastConfirm = () => [...states].reverse().find((s) => s.confirm)?.confirm;
  return { c, g, ui, states, presses, lastConfirm };
}
const tick = () => new Promise((r) => setTimeout(r, 20));

describe('BrowserController: clicks', () => {
  it('an ordinary click is made at once', async () => {
    const t = setup({ name: () => 'Curtir' });
    const r = await t.c.clicar({ n: 1 });
    expect(r.clicked).toBe(true);
    expect(t.presses()).toHaveLength(1);
    expect(t.presses()[0]!.params).toMatchObject({ x: 100, y: 200, button: 'left' });
  });

  it('a final click (by name) is held until the user clicks Clicar in the pane', async () => {
    const t = setup({ name: () => 'Publicar' });
    const p = t.c.clicar({ n: 1 });
    await tick();
    expect(t.presses()).toHaveLength(0);
    expect(t.lastConfirm()?.name).toBe('Publicar');
    t.c.decide(t.lastConfirm()!.id, true);
    const r = await p;
    expect(r.clicked).toBe(true);
    expect(r.text).toContain('«Publicar»');
    expect(t.presses()).toHaveLength(1);
    // the bar goes away once decided, and the busy label with the call
    expect(t.states.at(-1)).toEqual({ busy: false });
  });

  it('final:true holds a click on an innocent name', async () => {
    const t = setup({ name: () => 'Curtir' });
    const p = t.c.clicar({ n: 1, final: true });
    await tick();
    expect(t.presses()).toHaveLength(0);
    t.c.decide(t.lastConfirm()!.id, true);
    expect((await p).clicked).toBe(true);
  });

  it('Cancelar: nothing is clicked and the result says so', async () => {
    const t = setup({ name: () => 'Enviar' });
    const p = t.c.clicar({ n: 1 });
    await tick();
    t.c.decide(t.lastConfirm()!.id, false);
    const r = await p;
    expect(r.clicked).toBe(false);
    expect(r.text).toMatch(/^NÃO CLICADO/);
    expect(r.text).toContain('Cancelar');
    expect(t.presses()).toHaveLength(0);
  });

  it('no answer in time counts as cancelled', async () => {
    const t = setup({ name: () => 'Comprar' }, 30);
    const r = await t.c.clicar({ n: 1 });
    expect(r.clicked).toBe(false);
    expect(r.text).toMatch(/^NÃO CLICADO/);
    expect(r.text).toContain('120 segundos');
    expect(t.presses()).toHaveLength(0);
    expect(t.states.at(-1)).toEqual({ busy: false });
  });

  it('a decision for another id changes nothing', async () => {
    const t = setup({ name: () => 'Excluir' }, 80);
    const p = t.c.clicar({ n: 1 });
    await tick();
    t.c.decide('not-the-one', true);
    expect((await p).clicked).toBe(false);
    expect(t.presses()).toHaveLength(0);
  });

  it('if the page changed while the user decided, nothing is clicked', async () => {
    let name = 'Publicar';
    const t = setup({ name: () => name });
    const p = t.c.clicar({ n: 1 });
    await tick();
    name = 'Apagar tudo';
    t.c.decide(t.lastConfirm()!.id, true);
    const r = await p;
    expect(r.clicked).toBe(false);
    expect(r.text).toContain('A página mudou');
    expect(t.presses()).toHaveLength(0);
  });

  it('closing the controller (quit) cancels a held click', async () => {
    const t = setup({ name: () => 'Postar' });
    const p = t.c.clicar({ n: 1 });
    await tick();
    t.c.close();
    expect((await p).clicked).toBe(false);
    expect(t.presses()).toHaveLength(0);
  });
});

describe('BrowserController: screenshot space', () => {
  it('ver scales the screenshot to 1280 and the boxes with it; a click at a screenshot point lands in css px', async () => {
    const t = setup({ name: () => 'Curtir' });
    const v = await t.c.ver();
    expect(v.largura).toBe(1280);
    expect(v.png).toBe(Buffer.from('png1280x720').toString('base64'));
    expect(v.elementos).toEqual([{ n: 1, papel: 'button', nome: 'Curtir', x: 640, y: 200, w: 60, h: 20 }]);
    await t.c.clicar({ x: 640, y: 200 });
    const press = t.presses()[0]!.params;
    expect(press.x).toBeCloseTo(960);
    expect(press.y).toBeCloseTo(300);
  });

  it('a click by position before any ver is refused', async () => {
    const t = setup({ name: () => 'Curtir' });
    await expect(t.c.clicar({ x: 10, y: 10 })).rejects.toThrow(/navegador_ver/);
  });

  it('a click by position on a final-looking target is held too', async () => {
    const t = setup({ name: () => 'Publicar' });
    await t.c.ver();
    const p = t.c.clicar({ x: 640, y: 200 });
    await tick();
    expect(t.presses()).toHaveLength(0);
    t.c.decide(t.lastConfirm()!.id, false);
    expect((await p).clicked).toBe(false);
  });
});

describe('BrowserController: the pane', () => {
  it('the first call asks the canvas to open the pane and waits for the webview to attach', async () => {
    const states: unknown[] = [];
    const ui = { open: vi.fn(() => true), state: (s: unknown) => void states.push(s) };
    const c = new BrowserController({ ui, log: () => {}, attachTimeoutMs: 2000 });
    const g = fakeGuest({ name: () => 'x' });
    const p = c.ver();
    await tick();
    expect(ui.open).toHaveBeenCalledTimes(1);
    c.attach(g.guest as never);
    await expect(p).resolves.toMatchObject({ url: 'https://site.test/p' });
  });

  it('no canvas window: a clear error', async () => {
    const c = new BrowserController({ ui: { open: () => false, state: () => {} }, log: () => {} });
    await expect(c.ver()).rejects.toThrow(/modo canvas/);
  });

  it('rejects addresses that are not http(s) before touching anything', async () => {
    const c = new BrowserController({ ui: { open: () => true, state: () => {} }, log: () => {} });
    await expect(c.abrir('file:///C:/x')).rejects.toThrow(/http/);
  });
});
