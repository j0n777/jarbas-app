import { describe, expect, it, vi } from 'vitest';
import { AppTray, MENU_SHORTCUT, type TrayActions, type TrayItem, type TrayLike, type TrayState, closeToTray, trayMenuTemplate } from '../../src/main/tray';

const actions = (): TrayActions => ({ open: vi.fn(), toggleMute: vi.fn(), setMode: vi.fn(), quit: vi.fn() });
const labels = (items: readonly TrayItem[]) => items.filter((i) => i.type !== 'separator').map((i) => i.label);

describe('tray menu (Abrir, microfone, modo, Sair)', () => {
  it('has the four items in order, and each click does its one thing', () => {
    const a = actions();
    const items = trayMenuTemplate({ mode: 'canvas', voiceOn: true, muted: false }, a);
    expect(labels(items)).toEqual(['Abrir Jarbas', 'Silenciar microfone', 'Modo sistema', 'Sair do Jarbas']);
    const by = (l: string) => items.find((i) => i.label === l)!;
    by('Abrir Jarbas').click!();
    by('Silenciar microfone').click!();
    by('Modo sistema').click!();
    by('Sair do Jarbas').click!();
    expect(a.open).toHaveBeenCalledTimes(1);
    expect(a.toggleMute).toHaveBeenCalledWith(true);
    expect(a.setMode).toHaveBeenCalledWith('system');
    expect(a.quit).toHaveBeenCalledTimes(1);
  });

  it('follows the state: muted → "Ativar microfone" (unmutes); system mode → "Modo canvas"; voice off → the mic item is disabled', () => {
    const a = actions();
    const items = trayMenuTemplate({ mode: 'system', voiceOn: false, muted: true }, a);
    expect(labels(items)).toEqual(['Abrir Jarbas', 'Ativar microfone', 'Modo canvas', 'Sair do Jarbas']);
    const mic = items.find((i) => i.label === 'Ativar microfone')!;
    expect(mic.enabled).toBe(false);
    mic.click!();
    expect(a.toggleMute).toHaveBeenCalledWith(false);
    items.find((i) => i.label === 'Modo canvas')!.click!();
    expect(a.setMode).toHaveBeenCalledWith('canvas');
  });
});

describe('tray: island mode', () => {
  it('"Recolher para a ilha" follows "Abrir Jarbas" and is not offered while collapsed', () => {
    const a = { ...actions(), collapse: vi.fn() };
    const items = trayMenuTemplate({ mode: 'canvas', voiceOn: true, muted: false }, a);
    expect(labels(items).slice(0, 2)).toEqual(['Abrir Jarbas', 'Recolher para a ilha']);
    items.find((i) => i.label === 'Recolher para a ilha')!.click!();
    expect(a.collapse).toHaveBeenCalledTimes(1);
    expect(labels(trayMenuTemplate({ mode: 'canvas', voiceOn: true, muted: false, collapsed: true }, a))).not.toContain('Recolher para a ilha');
  });
  it('the shortcut is Ctrl+Shift+I', async () => {
    const { ISLAND_SHORTCUT } = await import('../../src/main/tray');
    expect(ISLAND_SHORTCUT).toBe('CommandOrControl+Shift+I');
  });
});

describe('tray: the HUD item', () => {
  it('"Mostrar/ocultar painel" exists only when main wires it, sits after the mode item, and toggles the HUD', () => {
    const a = { ...actions(), toggleHud: vi.fn() };
    const items = trayMenuTemplate({ mode: 'canvas', voiceOn: true, muted: false }, a);
    expect(labels(items)).toEqual(['Abrir Jarbas', 'Silenciar microfone', 'Modo sistema', 'Mostrar/ocultar painel', 'Sair do Jarbas']);
    items.find((i) => i.label === 'Mostrar/ocultar painel')!.click!();
    expect(a.toggleHud).toHaveBeenCalledTimes(1);
    expect(labels(trayMenuTemplate({ mode: 'canvas', voiceOn: true, muted: false }, actions()))).not.toContain('Mostrar/ocultar painel');
  });
  it('the shortcut is Ctrl+Shift+H', async () => {
    const { HUD_SHORTCUT } = await import('../../src/main/tray');
    expect(HUD_SHORTCUT).toBe('CommandOrControl+Shift+H');
  });
});

function fakeTray() {
  const t = { tooltip: '', menu: [] as readonly TrayItem[], dbl: undefined as (() => void) | undefined, destroyed: 0 };
  const like: TrayLike = {
    setToolTip: (s) => void (t.tooltip = s),
    setMenu: (m) => void (t.menu = m),
    onDoubleClick: (cb) => void (t.dbl = cb),
    destroy: () => void t.destroyed++,
  };
  return { t, like };
}

describe('tray: the camera indicator survives hidden windows', () => {
  it('while the camera is on: a "Desligar câmera" item (before Sair) that turns it off, and the tooltip says so', () => {
    const f = fakeTray();
    const a = { ...actions(), stopCamera: vi.fn() };
    let on = true;
    const tray = new AppTray({ create: () => f.like, state: () => ({ mode: 'canvas', voiceOn: true, muted: false, cameraOn: on }), actions: a, log: vi.fn() });
    tray.start();
    expect(f.t.tooltip).toBe('Jarbas — câmera ligada');
    expect(labels(f.t.menu)).toEqual(['Abrir Jarbas', 'Silenciar microfone', 'Modo sistema', 'Desligar câmera', 'Sair do Jarbas']);
    f.t.menu.find((i) => i.label === 'Desligar câmera')!.click!();
    expect(a.stopCamera).toHaveBeenCalledTimes(1);
    on = false;
    tray.refresh();
    expect(f.t.tooltip).toBe('Jarbas');
    expect(labels(f.t.menu)).not.toContain('Desligar câmera');
  });
});

describe('AppTray', () => {
  const state = (over: Partial<TrayState> = {}): TrayState => ({ mode: 'canvas', voiceOn: true, muted: false, ...over });

  it('start: tooltip, menu, double-click opens the main window; refresh rebuilds the menu from the current state', () => {
    const f = fakeTray();
    const a = actions();
    let s = state();
    const tray = new AppTray({ create: () => f.like, state: () => s, actions: a, log: vi.fn() });
    expect(tray.alive).toBe(false);
    tray.start();
    expect(tray.alive).toBe(true);
    expect(f.t.tooltip).toBe('Jarbas');
    expect(labels(f.t.menu)).toContain('Silenciar microfone');
    f.t.dbl!();
    expect(a.open).toHaveBeenCalledTimes(1);
    s = state({ muted: true, mode: 'system' });
    tray.refresh();
    expect(labels(f.t.menu)).toEqual(['Abrir Jarbas', 'Ativar microfone', 'Modo canvas', 'Sair do Jarbas']);
  });

  it('a tray that cannot be created (no icon, or a throw) is not alive and logs; destroy is safe twice', () => {
    const log = vi.fn();
    const none = new AppTray({ create: () => undefined, state: () => state(), actions: actions(), log });
    none.start();
    expect(none.alive).toBe(false);
    const boom = new AppTray({
      create: () => {
        throw new Error('x');
      },
      state: () => state(),
      actions: actions(),
      log,
    });
    boom.start();
    expect(boom.alive).toBe(false);
    expect(log).toHaveBeenCalledWith('tray: could not be created', expect.anything());
    const f = fakeTray();
    const ok = new AppTray({ create: () => f.like, state: () => state(), actions: actions(), log });
    ok.start();
    ok.destroy();
    ok.destroy();
    expect(f.t.destroyed).toBe(1);
    expect(ok.alive).toBe(false);
  });
});

describe('closeToTray (the canvas X)', () => {
  const o = (over: Partial<Parameters<typeof closeToTray>[0]> = {}) => ({
    enabled: () => true,
    trayAlive: () => true,
    quitting: () => false,
    noticed: () => false,
    hide: vi.fn(),
    notifyOnce: vi.fn(),
    ...over,
  });

  it('hides the window and shows the one-time notice the first time', () => {
    const x = o();
    expect(closeToTray(x)).toBe(true);
    expect(x.hide).toHaveBeenCalledTimes(1);
    expect(x.notifyOnce).toHaveBeenCalledTimes(1);
  });

  it('no notice once it was shown', () => {
    const x = o({ noticed: () => true });
    expect(closeToTray(x)).toBe(true);
    expect(x.hide).toHaveBeenCalledTimes(1);
    expect(x.notifyOnce).not.toHaveBeenCalled();
  });

  it('declines (the window closes and the app quits as before) when the setting is off, there is no tray, or the app is quitting', () => {
    for (const x of [o({ enabled: () => false }), o({ trayAlive: () => false }), o({ quitting: () => true })]) {
      expect(closeToTray(x)).toBe(false);
      expect(x.hide).not.toHaveBeenCalled();
      expect(x.notifyOnce).not.toHaveBeenCalled();
    }
  });
});

describe('Menu shortcut', () => {
  it('is Ctrl/Cmd+Shift+M: not Ctrl+J (conversation panel), Ctrl+N (new session) or Ctrl+Shift+J (dock focus)', () => {
    expect(MENU_SHORTCUT).toBe('CommandOrControl+Shift+M');
  });
});
