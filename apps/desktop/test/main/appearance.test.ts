import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AppearanceStore, DEFAULT_APPEARANCE, OPAQUE_WINDOW } from '../../src/main/appearance';
import { Bridge } from '../../src/main/bridge';
import { createAppearance } from '../../src/renderer/appearance/appearance';
import { type JarbasApi, MainToRenderer, RendererToMain } from '../../src/shared/ipc';
import { RENDERER_TYPES_FOR, allowsMessage } from '../../src/main/windows/routing';

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-appearance-')), 'appearance.json');

describe('AppearanceStore (<userData>/appearance.json, Plan 3E: mode)', () => {
  it('first run → canvas; a save round-trips; no tmp file left', async () => {
    const file = tmpFile();
    const s = new AppearanceStore(file, () => {});
    expect(await s.load()).toEqual(DEFAULT_APPEARANCE);
    expect(DEFAULT_APPEARANCE).toEqual({ mode: 'canvas', closeToTray: true, trayNoticed: false, effects3d: 'ligado', islandOnMinimize: true });
    await s.save({ mode: 'system' });
    expect(await new AppearanceStore(file, () => {}).load()).toEqual({ mode: 'system', closeToTray: true, trayNoticed: false, effects3d: 'ligado', islandOnMinimize: true });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ mode: 'system', closeToTray: true, trayNoticed: false, effects3d: 'ligado', islandOnMinimize: true });
    expect(fs.readdirSync(path.dirname(file))).toEqual(['appearance.json']);
  });

  it('close-to-tray: an old file with only the mode loads with it on and the notice pending; the saved choices round-trip', async () => {
    const file = tmpFile();
    const s = new AppearanceStore(file, () => {});
    fs.writeFileSync(file, '{"mode":"system"}');
    expect(await s.load()).toEqual({ mode: 'system', closeToTray: true, trayNoticed: false, effects3d: 'ligado', islandOnMinimize: true });
    await s.save({ mode: 'canvas', closeToTray: false, trayNoticed: true, effects3d: 'ligado', islandOnMinimize: true });
    expect(await new AppearanceStore(file, () => {}).load()).toEqual({ mode: 'canvas', closeToTray: false, trayNoticed: true, effects3d: 'ligado', islandOnMinimize: true });
    fs.writeFileSync(file, '{"mode":"canvas","closeToTray":"yes"}');
    expect(await s.load()).toEqual(DEFAULT_APPEARANCE);
  });

  it('the retired {translucent} file loads as the canvas mode with one log line (true or false alike)', async () => {
    const file = tmpFile();
    const logs: string[] = [];
    const s = new AppearanceStore(file, (m) => logs.push(m));
    fs.writeFileSync(file, '{"translucent":true}');
    expect(await s.load()).toEqual(DEFAULT_APPEARANCE);
    fs.writeFileSync(file, '{"translucent":false}');
    expect(await s.load()).toEqual(DEFAULT_APPEARANCE);
    expect(logs).toEqual(Array(2).fill('appearance: translucent option retired; using the canvas mode'));
  });

  it('an invalid file (bad JSON, extra keys, unknown mode) → defaults and a log line; an invalid save writes nothing', async () => {
    const file = tmpFile();
    const logs: string[] = [];
    const s = new AppearanceStore(file, (m) => logs.push(m));
    for (const raw of ['{', '{"mode":"system","x":1}', '{"mode":"translucent"}', '{"translucent":true,"mode":"system"}']) {
      fs.writeFileSync(file, raw);
      expect(await s.load()).toEqual(DEFAULT_APPEARANCE);
    }
    expect(logs).toEqual(Array(4).fill('appearance: file invalid; using the defaults'));
    fs.rmSync(file);
    await expect(s.save({ mode: 'glass' } as never)).rejects.toThrow();
    await expect(s.save({ mode: 'system', translucent: true } as never)).rejects.toThrow();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('the canvas window is opaque; the translucent option is gone', async () => {
    expect(OPAQUE_WINDOW).toEqual({ backgroundColor: '#060a10' });
    const mod = await import('../../src/main/appearance');
    expect('TRANSLUCENT_WINDOW' in mod).toBe(false);
  });
});

describe('mode and window IPC (strict)', () => {
  it('mode_set carries one of the two modes; appearance_set and window_control are gone', () => {
    expect(RendererToMain.safeParse({ type: 'mode_set', mode: 'system' }).success).toBe(true);
    expect(RendererToMain.safeParse({ type: 'mode_set', mode: 'canvas' }).success).toBe(true);
    expect(RendererToMain.safeParse({ type: 'mode_set', mode: 'translucent' }).success).toBe(false);
    expect(RendererToMain.safeParse({ type: 'mode_set', mode: 'system', relaunch: true }).success).toBe(false);
    expect(RendererToMain.safeParse({ type: 'appearance_set', translucent: true }).success).toBe(false);
    expect(RendererToMain.safeParse({ type: 'window_control', action: 'close' }).success).toBe(false);
  });

  it('the window messages: dialog_open (a known kind only), dialog_visible, dock_resize (bounded), session_focus, session:whoami', () => {
    const ok = (m: unknown) => RendererToMain.safeParse(m).success;
    expect(ok({ type: 'dialog_open', kind: 'tasks' })).toBe(true);
    // final review L1: no path or id relayed through main (the dock's quick actions open a dialog by kind only)
    expect(ok({ type: 'dialog_open', kind: 'tasks', taskId: 3 })).toBe(false);
    expect(ok({ type: 'dialog_open', kind: 'new_session', projectRoot: 'C:\\p' })).toBe(false);
    expect(ok({ type: 'dialog_open', kind: 'settings' })).toBe(false);
    expect(ok({ type: 'dialog_open', kind: 'tasks', taskId: 0 })).toBe(false);
    expect(ok({ type: 'dialog_open', kind: 'tasks', html: '<b>' })).toBe(false);
    expect(ok({ type: 'dialog_visible', open: true })).toBe(true);
    expect(ok({ type: 'dialog_visible', open: 'yes' })).toBe(false);
    expect(ok({ type: 'dock_resize', width: 720, height: 44 })).toBe(true);
    expect(ok({ type: 'dock_resize', width: 720, height: 43 })).toBe(false);
    expect(ok({ type: 'dock_resize', width: 199, height: 44 })).toBe(false);
    expect(ok({ type: 'dock_resize', width: 720, height: 901 })).toBe(false);
    expect(ok({ type: 'dock_resize', width: 720.5, height: 44 })).toBe(false);
    expect(ok({ type: 'dock_resize', width: 720, height: 44, x: 0 })).toBe(false);
    expect(ok({ type: 'session_focus', sessionId: 's1' })).toBe(true);
    expect(ok({ type: 'session_focus', sessionId: '' })).toBe(false);
    expect(ok({ type: 'session:whoami' })).toBe(true);
    expect(ok({ type: 'session:whoami', id: 's1' })).toBe(false);
  });

  it('close_to_tray_set and app_quit: strict, and only the right windows may send them', async () => {
    const ok = (m: unknown) => RendererToMain.safeParse(m).success;
    expect(ok({ type: 'close_to_tray_set', on: false })).toBe(true);
    expect(ok({ type: 'close_to_tray_set', on: 'no' })).toBe(false);
    expect(ok({ type: 'close_to_tray_set', on: true, x: 1 })).toBe(false);
    expect(ok({ type: 'app_quit' })).toBe(true);
    expect(ok({ type: 'app_quit', force: true })).toBe(false);
    const { RENDERER_TYPES_FOR, allowsMessage } = await import('../../src/main/windows/routing');
    expect(['canvas', 'dock'].every((k) => RENDERER_TYPES_FOR[k as 'canvas' | 'dock'].has('app_quit'))).toBe(true);
    expect(['aura', 'session', 'dialogs'].some((k) => RENDERER_TYPES_FOR[k as 'aura'].has('app_quit'))).toBe(false);
    // the setting lives in the Voz dialog (canvas or dialogs window), never in the dock
    expect(RENDERER_TYPES_FOR.canvas.has('close_to_tray_set') && RENDERER_TYPES_FOR.dialogs.has('close_to_tray_set')).toBe(true);
    expect(RENDERER_TYPES_FOR.dock.has('close_to_tray_set') || RENDERER_TYPES_FOR.session.has('close_to_tray_set')).toBe(false);
    // open_menu (the global shortcut) reaches the canvas and the dock only
    const m = { type: 'open_menu' } as const;
    expect(MainToRenderer.safeParse(m).success).toBe(true);
    expect(allowsMessage('canvas', m) && allowsMessage('dock', m)).toBe(true);
    expect(allowsMessage('dialogs', m) || allowsMessage('session', m) || allowsMessage('aura', m)).toBe(false);
  });

  it('main → renderer: appearance {mode, closeToTray}, open_dialog, close_dialog, session_id', () => {
    const ok = (m: unknown) => MainToRenderer.safeParse(m).success;
    expect(ok({ type: 'appearance', mode: 'system' })).toBe(true);
    expect(ok({ type: 'appearance', mode: 'system', closeToTray: false })).toBe(true);
    expect(ok({ type: 'appearance', mode: 'system', closeToTray: 'x' })).toBe(false);
    expect(ok({ type: 'appearance', translucent: true, active: true })).toBe(false);
    expect(ok({ type: 'appearance', mode: 'system', active: true })).toBe(false);
    expect(ok({ type: 'open_dialog', kind: 'voice' })).toBe(true);
    expect(ok({ type: 'open_dialog', kind: 'tasks', taskId: 7 })).toBe(false);
    expect(ok({ type: 'open_dialog', kind: 'register_project', projectRoot: 'C:\\p' })).toBe(false);
    expect(ok({ type: 'open_dialog', kind: 'nope' })).toBe(false);
    expect(ok({ type: 'close_dialog' })).toBe(true);
    expect(ok({ type: 'session_id', sessionId: 'abc' })).toBe(true);
    expect(ok({ type: 'session_id', sessionId: '' })).toBe(false);
    expect(ok({ type: 'session_id', sessionId: 'abc', title: 't' })).toBe(false);
  });

  it('the Bridge hands mode_set to onAppearance and the window messages to onWindows (never the daemon)', () => {
    const onAppearance = vi.fn();
    const onWindows = vi.fn();
    const layout = { load: async () => ({ version: 1 as const, zoom: 1, pan: { x: 0, y: 0 }, windows: {} }), save: async () => {} };
    const b = new Bridge({ emit: () => {}, layout, pickFolder: async () => undefined, log: () => {}, onAppearance, onWindows });
    b.handleRenderer({ type: 'mode_set', mode: 'system' });
    b.handleRenderer({ type: 'appearance_set', translucent: true });
    b.handleRenderer({ type: 'dialog_open', kind: 'voice' });
    b.handleRenderer({ type: 'dialog_visible', open: false });
    b.handleRenderer({ type: 'dock_resize', width: 800, height: 44 });
    b.handleRenderer({ type: 'session_focus', sessionId: 's1' });
    b.handleRenderer({ type: 'session:whoami' });
    b.handleRenderer({ type: 'close_to_tray_set', on: false });
    b.handleRenderer({ type: 'app_quit' });
    expect(onAppearance.mock.calls).toEqual([[{ type: 'mode_set', mode: 'system' }], [{ type: 'close_to_tray_set', on: false }]]);
    expect(onWindows.mock.calls.map((c) => c[0].type)).toEqual(['dialog_open', 'dialog_visible', 'dock_resize', 'session_focus', 'session:whoami', 'app_quit']);
  });
});

describe('renderer appearance (mode)', () => {
  it('createAppearance follows main\'s `appearance {mode}` and sends a strict mode_set; nothing on <html>', () => {
    let listener: ((m: MainToRenderer) => void) | undefined;
    const sent: unknown[] = [];
    const api: JarbasApi = { send: (m) => void sent.push(m), on: (cb) => ((listener = cb), () => {}) };
    const a = createAppearance(api);
    const seen = vi.fn();
    a.subscribe(seen);
    expect(a.getState()).toEqual({ mode: 'canvas', closeToTray: true, pcEngine: 'jarbas', effects3d: 'ligado', islandOnMinimize: true });
    listener?.({ type: 'appearance', mode: 'system' });
    expect(a.getState()).toEqual({ mode: 'system', closeToTray: true, pcEngine: 'jarbas', effects3d: 'ligado', islandOnMinimize: true });
    listener?.({ type: 'conn', state: 'open' });
    expect(seen).toHaveBeenCalledTimes(1);
    a.setMode('system');
    expect(sent).toEqual([{ type: 'mode_set', mode: 'system' }]);
  });

  it('the CSS keeps only the drag grip (no data-translucent rules, no window buttons)', () => {
    const css = fs.readFileSync(path.join(__dirname, '../../src/renderer/appearance/appearance.css'), 'utf8');
    expect(css).not.toMatch(/data-translucent|jx-winbar/);
    expect(css).toMatch(/\.jx-grip \{[^}]*-webkit-app-region: drag;/);
    expect(fs.existsSync(path.join(__dirname, '../../src/renderer/appearance/WindowControls.tsx'))).toBe(false);
    const voiceSrc = fs.readFileSync(path.join(__dirname, '../../src/renderer/dialogs/Voice.tsx'), 'utf8');
    expect(voiceSrc).not.toContain('Fundo translúcido');
    expect(voiceSrc).toContain('Modo canvas');
    expect(voiceSrc).toContain('Modo sistema');
  });
});

describe('"Efeitos 3D" (appearance.json effects3d)', () => {
  it('defaults to ligado; a file without the key loads ligado; each of the three values round-trips', async () => {
    const file = tmpFile();
    const s = new AppearanceStore(file, () => {});
    expect(DEFAULT_APPEARANCE.effects3d).toBe('ligado');
    fs.writeFileSync(file, '{"mode":"system","closeToTray":false,"trayNoticed":true}');
    expect((await s.load()).effects3d).toBe('ligado');
    for (const v of ['leve', 'desligado', 'ligado'] as const) {
      await s.save({ ...DEFAULT_APPEARANCE, effects3d: v });
      expect((await new AppearanceStore(file, () => {}).load()).effects3d).toBe(v);
    }
  });
  it('an unknown value is never saved and a file with one loads the defaults', async () => {
    const file = tmpFile();
    const s = new AppearanceStore(file, () => {});
    await expect(s.save({ ...DEFAULT_APPEARANCE, effects3d: 'max' as never })).rejects.toThrow();
    fs.writeFileSync(file, '{"mode":"canvas","effects3d":"max"}');
    expect(await s.load()).toEqual(DEFAULT_APPEARANCE);
  });
  it('wire format: effects3d_set from the canvas and the dialogs only; main tells the saved value with the appearance message', () => {
    expect(RendererToMain.safeParse({ type: 'effects3d_set', mode: 'leve' }).success).toBe(true);
    expect(RendererToMain.safeParse({ type: 'effects3d_set', mode: 'x' }).success).toBe(false);
    expect(RendererToMain.safeParse({ type: 'effects3d_set', mode: 'leve', extra: 1 }).success).toBe(false);
    expect(RENDERER_TYPES_FOR.canvas.has('effects3d_set')).toBe(true);
    expect(RENDERER_TYPES_FOR.dialogs.has('effects3d_set')).toBe(true);
    expect(RENDERER_TYPES_FOR.dock.has('effects3d_set')).toBe(false);
    expect(RENDERER_TYPES_FOR.session.has('effects3d_set')).toBe(false);
    expect(MainToRenderer.safeParse({ type: 'appearance', mode: 'canvas', effects3d: 'desligado' }).success).toBe(true);
    expect(MainToRenderer.safeParse({ type: 'appearance', mode: 'canvas', effects3d: 'nope' }).success).toBe(false);
    // the dock receives the appearance message (that is how the orb there learns the setting)
    expect(allowsMessage('dock', { type: 'appearance', mode: 'system', effects3d: 'leve' })).toBe(true);
  });
});
