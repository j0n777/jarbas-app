import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const indexSrc = fs.readFileSync(path.join(here, '../../src/main/index.ts'), 'utf8');
const factorySrc = fs.readFileSync(path.join(here, '../../src/main/windows/electron-factory.ts'), 'utf8');

describe('index.ts wiring (source mirror: main cannot be loaded outside Electron) — Plan 3E', () => {
  it('the WindowManager owns the windows: the Electron facades, the Bridge\'s stop/strict list, the quit request, the page URLs; started after the mode is read and before the backup recovery', () => {
    expect(indexSrc).toContain('windows = new WindowManager({');
    expect(indexSrc).toContain(
      'createWindow: createElectronFactory({ preload: preloadPath, auraPreload: auraPreloadPath, icon: appIconPath(repoRoot), devTools: !app.isPackaged, crashHtml, log, isQuitting: () => quitting || sessionEnding, onSessionEnd: () => markSessionEnding(), onDockCrashLoop: () => void modes?.fallBackToCanvas(), onCanvasClose: (e) => void guardTrainingQuit(e), onPageReset: () => voice?.rendererReset() }),',
    );
    // the dock's last monitor and y: its own userData file, loaded before the manager exists, saved on a drop
    expect(indexSrc).toContain("path.join(app.getPath('userData'), 'dock-placement.json')");
    expect(indexSrc).toContain('...(dockPlacement ? { dockPlacement } : {}),');
    expect(indexSrc).toContain('saveDockPlacement: (p) => void dockPlacementStore.save(p)');
    expect(indexSrc.indexOf('await dockPlacementStore.load()')).toBeLessThan(indexSrc.indexOf('windows = new WindowManager({'));
    expect(indexSrc).toContain('screen: electronScreen(),');
    expect(indexSrc).toContain('shortcuts: electronShortcuts(),');
    expect(indexSrc).toContain('askClose: askCloseSession,');
    expect(indexSrc).toContain('stopSession: (id) => b.stopSession(id),');
    // amendment 2: a malformed list rejects (never "no sessions", which would close every session window)
    expect(indexSrc).toContain('listSessions: () => b.listSessionsStrict(),');
    expect(indexSrc).toContain('onQuitRequest: () => app.quit(),');
    const m = indexSrc.slice(indexSrc.indexOf('async function main('));
    expect(m.indexOf('appearance = await appearanceStore.load();')).toBeLessThan(m.indexOf('windows = new WindowManager({'));
    expect(m.indexOf('await ws.start(appearance.mode);')).toBeLessThan(m.indexOf('await bs.start()'));
    expect(indexSrc).toMatch(/session: \(id: string\) => `\$\{pageUrl\('session\.html'\)\}\?id=\$\{encodeURIComponent\(id\)\}`/);
    expect(indexSrc).toContain("const auraPreloadPath = path.join(here, '../preload/aura.cjs');");
    expect(indexSrc).not.toMatch(/let win: BrowserWindow|mainContentsIds|function createWindow\(|TRANSLUCENT_WINDOW|translucent|framePagesFor/);
    expect(indexSrc).not.toMatch(/\bwin\b/);
  });

  it('every renderer message (amendments 1, 12): identify → strict parse → admits → tagRequest → the Bridge; no ipcMain.handle', () => {
    const ipc = indexSrc.slice(indexSrc.indexOf('ipcMain.on(IPC_RENDERER_TO_MAIN'), indexSrc.indexOf('// the saved mode is read'));
    expect(ipc).toContain('windows.identify(event.sender.id, frame.url, frame === event.sender.mainFrame)');
    expect(ipc).toContain("log('ipc: message from an unexpected sender ignored');");
    // fix round 1 M2: the tag carries the page load (an answer to a previous load never matches)
    const order = ['windows.identify(', 'RendererToMain.safeParse(raw)', 'windows.admits(who, parsed.data, event.sender.id)', 'b.handleRenderer(tagRequest(parsed.data, event.sender.id, windows.generation(event.sender.id)))'].map((s) => ipc.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(ipc).toMatch(/if \(!windows\.admits\(who, parsed\.data, event\.sender\.id\)\) return;/);
    // a request that failed the parse is still answered (the Bridge's behaviour when it parsed first)
    expect(ipc).toMatch(/if \(!parsed\.success\) \{[\s\S]*?windows\.answerInvalid\(raw, event\.sender\.id\);[\s\S]*?return;/);
    expect(ipc).toMatch(/currentSender = event\.sender\.id;[\s\S]*?b\.handleRenderer\(tagRequest\(parsed\.data, event\.sender\.id, windows\.generation\(event\.sender\.id\)\)\);[\s\S]*?currentSender = 0;/);
    // the Bridge gets only what passed the gate: never the raw message
    expect(ipc).not.toContain('b.handleRenderer(raw)');
    expect(indexSrc).not.toContain('ipcMain.handle');
    // amendment 4: onWindows synchronous inside handleRenderer, with its sender
    expect(indexSrc).toContain('onWindows: (m) => windows?.onWindows(m, currentSender),');
    // the frame allowlist per web contents: the audio window its page, every Jarbas window its own page
    expect(indexSrc).toContain('const pages = contents.id === audioWin?.webContentsId ? [audioUrl] : contents.id === visionWin?.webContentsId ? [visionUrl] : (windows?.pagesFor(contents.id) ?? []);');
    expect(indexSrc).toContain('if (!isAllowedFrameUrl(e.url, pages)) e.preventDefault();');
  });

  it('main → renderer goes through the manager (amendment 12); a loaded page (never the aura) gets every state again (amendment 5); focusMain and the second instance go to the manager', () => {
    expect(indexSrc).toMatch(/function emit\(msg: MainToRenderer\): void \{\s*windows\?\.emit\(msg\);\s*\}/);
    expect(indexSrc).not.toContain('IPC_MAIN_TO_RENDERER');
    expect(indexSrc).not.toMatch(/webContents\.send\(/);
    expect(indexSrc).toMatch(/function onLoaded\(kind: WindowKind, _w: WindowLike\): void \{\s*if \(kind === 'aura'\) return;/);
    expect(indexSrc).toMatch(/function onLoaded\([\s\S]*?releaseLayoutAfterRestore\(\);\s*bridge\?\.resendState\(\);\s*voice\?\.resend\(\);\s*vision\?\.resend\(\);\s*routines\?\.resend\(\);\s*backup\?\.resend\(\);\s*emitRemote\(\);\s*chatExport\?\.resend\(\);\s*localModel\?\.resend\(\);\s*emitAppearance\(\);/);
    expect(indexSrc).toContain('focusMain: () => windows?.focusMain(),');
    // fix round 1 M3: no window left after a failed switch → the saved mode's windows open again
    expect(indexSrc).toMatch(/app\.on\('second-instance', \(\) => \{\s*if \(!modes\?\.ensureWindows\(\)\) windows\?\.restore\(\{ open: true \}\);\s*\}\);/);
    expect(indexSrc).toContain('isFocused: () => windows?.isFocused() ?? false,');
    expect(indexSrc).toMatch(/onControlOpen: \(\) => \{[\s\S]*?void b\.listSessionsStrict\(\)\.then\(\s*\(list\) => windows\?\.onSessionsListed\(list\),/);
  });

  it('native dialogs: the parent is the window whose message is being handled (the dialogs window for a picker it asked for), else the focused one', () => {
    expect(indexSrc).toMatch(/function dialogParent\(\): BrowserWindow \| undefined \{\s*return nativeOf\(windows\?\.windowFor\(currentSender\)\) \?\? BrowserWindow\.getFocusedWindow\(\) \?\? undefined;\s*\}/);
    // the three pickers take it directly; the three message boxes through nativeBox (checked again when the box opens)
    expect(indexSrc.match(/const parent = dialogParent\(\);/g)?.length).toBe(3);
    expect(indexSrc.match(/nativeBox\(dialogParent\(\), opts\)/g)?.length).toBe(3);
  });

  it('mode switch (amendments 7, 10; fix round 1 M3/L1/L3/L5): every mode_set goes to the ModeSwitcher (mode-switch.test.ts) wired to the store, the manager, the retraining refusal, the queued audit and the quit; window-all-closed never quits mid-switch; a dock crash loop falls back to the canvas', () => {
    expect(indexSrc).toMatch(/function onAppearance\(m: AppearanceRendererMessage\): void \{[\s\S]*?\n  if \(!modes\) return emitAppearance\(\);\s*void modes\.request\(m\.mode\);\s*\}/);
    // close-to-tray: its own message, saved in appearance.json and pushed back
    expect(indexSrc).toMatch(/if \(m\.type === 'close_to_tray_set'\) \{\s*void saveAppearance\(\{ closeToTray: m\.on \}\)\.then\(emitAppearance,/);
    const ctor = indexSrc.slice(indexSrc.indexOf('modes = new ModeSwitcher({'), indexSrc.indexOf('await ws.start(appearance.mode);'));
    expect(ctor).toContain('initial: appearance.mode,');
    expect(ctor).toContain('save: (mode) => saveAppearance({ mode }),');
    expect(ctor).toContain('windows: ws,');
    expect(ctor).toContain('isTraining: () => voice?.training ?? false,');
    expect(ctor).toContain("message: 'Espere o retreino da palavra terminar para mudar o modo de uso.'");
    expect(ctor).toContain('audit: (mode) => void modeAudit?.record(mode),');
    expect(ctor).toContain('quit: () => app.quit(),');
    expect(indexSrc).not.toMatch(/app\.relaunch|switchingMode|modeSwitches|async function setMode\(/);
    expect(indexSrc).toMatch(/function emitAppearance\(\): void \{\s*emit\(\{ type: 'appearance', mode: modes\?\.mode \?\? appearance\.mode, closeToTray: appearance\.closeToTray, pcEngine, effects3d: appearance\.effects3d, islandOnMinimize: appearance\.islandOnMinimize \}\);\s*tray\?\.refresh\(\);\s*\}/);
    expect(indexSrc).toContain("modeAudit = new ModeAudit({ audit: (mode) => b.auditEvent('appearance_mode', { mode }), log });");
    expect(indexSrc).toMatch(/onControlOpen: \(\) => \{[\s\S]*?void modeAudit\?\.flush\(\);/);
    expect(indexSrc).toMatch(/app\.on\('window-all-closed', \(\) => \{\s*if \(!modes\?\.switching\) app\.quit\(\);\s*\}\);/);
  });

  it('quit (amendment 16): the windows close after the audio window and before app.exit; quitting is set synchronously before anything awaits; a Windows session end lets every close through; a restore reloads every page through the manager', () => {
    const quit = indexSrc.slice(indexSrc.indexOf("app.on('before-quit'"), indexSrc.indexOf("app.on('will-quit'"));
    expect(quit).toMatch(/if \(quitting\) return void e\.preventDefault\(\);\s*\/\/[^\n]*\n\s*if \(guardTrainingQuit\(e\)\) return;\s*quitting = true;/);
    const done = quit.slice(quit.indexOf('const done'));
    expect(done.indexOf('audioWin?.close();')).toBeLessThan(done.indexOf('windows?.close();'));
    expect(done.indexOf('windows?.close();')).toBeLessThan(done.indexOf('app.exit(0)'));
    // the session end also tries the graceful quit (voice, daemon) as far as Windows lets it run
    expect(indexSrc).toMatch(/function markSessionEnding\(\): void \{\s*sessionEnding = true;\s*(?:\/\/[^\n]*\n\s*)?app\.quit\(\);\s*\}/);
    const guard = indexSrc.slice(indexSrc.indexOf('function guardTrainingQuit('), indexSrc.indexOf('function onLoaded('));
    expect(guard).toContain('if (sessionEnding) return false;');
    expect(indexSrc).toMatch(/if \(windows\?\.reloadPages\(\)\) releaseLayoutOnLoad = true;\s*else b\.holdLayoutSaves\(false\);/);
  });
});

describe('electron-factory.ts (source mirror: BrowserWindow options per kind)', () => {
  const branch = (kind: string) => {
    const start = factorySrc.indexOf(`case '${kind}':`);
    const next = factorySrc.indexOf('case ', start + 5);
    return factorySrc.slice(start, next < 0 ? undefined : next);
  };

  it('alwaysOnTop only on the dock, the aura, the island and the single-display HUD overlay; the aura is unfocusable, click-through and uses the read-only preload; the dialogs window is a modal child; sessions are framed and the canvas is frameless, both with the icon', () => {
    expect(factorySrc.match(/alwaysOnTop: true/g)).toHaveLength(3);
    expect(branch('island')).toContain('alwaysOnTop: true');
    expect(branch('island')).toContain('skipTaskbar: true');
    expect(branch('island')).toContain('secureWebPreferences(o.preload');
    expect(factorySrc.match(/setAlwaysOnTop\(/g)).toHaveLength(1);
    expect(branch('dock')).toContain('alwaysOnTop: true');
    expect(branch('dock')).toContain('skipTaskbar: true');
    expect(branch('dock')).toContain('frame: false');
    expect(branch('aura')).toContain('alwaysOnTop: true');
    expect(branch('aura')).toContain('focusable: false');
    expect(branch('aura')).toContain('skipTaskbar: true');
    expect(branch('aura')).toContain('webPreferences: secureWebPreferences(o.auraPreload, o.devTools)');
    expect(factorySrc.match(/o\.auraPreload/g)).toHaveLength(1);
    expect(factorySrc).toContain("if (spec.kind === 'aura') w.setIgnoreMouseEvents(true);");
    // the level is explicit for both (Electron's default 'floating' sits behind the taskbar on Windows and is not
    // topmost when the taskbar is not): only the dock and the aura have one; keepOnTop re-asserts it
    expect(factorySrc).toContain("const ON_TOP_LEVEL = { dock: 'pop-up-menu', aura: 'screen-saver', hud: 'pop-up-menu', island: 'pop-up-menu' } as const;");
    expect(factorySrc).toContain("const onTopLevel = spec.kind === 'dock' || spec.kind === 'aura' || spec.kind === 'island' || (spec.kind === 'hud' && spec.hudOverlay === true) ? ON_TOP_LEVEL[spec.kind] : undefined;");
    expect(factorySrc).toMatch(/const keepOnTop = \(\): void => \{\s*if \(onTopLevel !== undefined && !w\.isDestroyed\(\)\) w\.setAlwaysOnTop\(true, onTopLevel\);\s*\};\s*keepOnTop\(\);/);
    expect(factorySrc).toContain('keepOnTop: () => alive() && keepOnTop(),');
    expect(factorySrc).not.toMatch(/'floating'|'status'|'main-menu'|'modal-panel'|'torn-off-menu'/);
    expect(branch('dialogs')).toContain('modal: true');
    expect(branch('dialogs')).toContain('parent: nativeOf(spec.parent)');
    for (const k of ['session', 'dialogs', 'dock', 'hud']) expect(branch(k)).toContain('webPreferences: secureWebPreferences(o.preload, o.devTools)');
    // the canvas alone may host a <webview> (the Navegador pane); no other window kind turns webviewTag on
    expect(branch('canvas')).toContain('webPreferences: { ...secureWebPreferences(o.preload, o.devTools), webviewTag: true }');
    expect(factorySrc.match(/webviewTag: true/g)).toHaveLength(1);
    // DevTools only outside packaged builds, for every window kind (the audio window gets the same rule from `packaged`)
    expect(indexSrc).toContain('devTools: !app.isPackaged');
    expect(factorySrc.match(/secureWebPreferences\(/g)).toHaveLength(7);
    expect(factorySrc.match(/secureWebPreferences\([^)]*o\.devTools\)/g)).toHaveLength(7);
    expect(branch('session')).toContain('icon: o.icon');
    expect(branch('session')).not.toMatch(/alwaysOnTop|frame: false/);
    expect(branch('dialogs')).not.toMatch(/alwaysOnTop|frame: false/);
    expect(branch('canvas')).toContain('...OPAQUE_WINDOW');
    expect(branch('canvas')).toContain('icon: o.icon');
    // the canvas has no native title bar or border (its page draws the window controls); it stays resizable and opaque
    expect(branch('canvas')).toContain('frame: false');
    expect(branch('canvas')).not.toMatch(/alwaysOnTop|resizable: false|transparent/);
    expect(factorySrc).toContain('toggleMaximize: () => alive() && (w.isMaximized() ? w.unmaximize() : w.maximize()),');
    expect(factorySrc).toContain('close: () => alive() && w.close(),');
    expect(factorySrc).not.toMatch(/backgroundMaterial|titleBarOverlay|transparent: true,\s*frame: false,\s*backgroundColor: '#00000000',\s*width: 1400/);
  });

  it('every window: the window-open handler denied, no navigation, the crash limiter reloading or showing crash.html (never in the dialogs window: hidden instead); a close is a request to the manager unless quitting; the canvas close runs the training guard; a Windows session end', () => {
    expect(factorySrc).toContain("w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));");
    expect(factorySrc).toContain("w.webContents.on('will-navigate', (e) => e.preventDefault());");
    expect(factorySrc).toContain('const crashes = new CrashLimiter(5, 60_000);');
    expect(factorySrc).toContain('void w.loadFile(o.crashHtml);');
    // amendment 16: exactly this adapter
    expect(factorySrc).toMatch(/onCloseRequest\(cb\) \{\s*w\.on\('close', \(e\) => \{\s*if \(o\.isQuitting\(\)\) return;\s*e\.preventDefault\(\);\s*cb\(\);\s*\}\);\s*\}/);
    // fix round 1 M1: only the final session-end (a query-session-end may still be cancelled); untestable outside a
    // real Windows shutdown/logoff
    expect(factorySrc).not.toMatch(/w\.on\('query-session-end'/);
    expect(factorySrc).toContain("w.on('session-end', () => o.onSessionEnd());");
    // fix round 1 L1: a dock that keeps crashing never gets the crash page: back to the canvas mode
    expect(factorySrc).toMatch(/if \(spec\.kind === 'dock'\) \{[\s\S]*?return o\.onDockCrashLoop\(\);\s*\}[\s\S]*?void w\.loadFile\(o\.crashHtml\);/);
    // the factory never closes a window on its own: the only .close() is the canvas window's own button (frame_control)
    expect(factorySrc.match(/\.close\(\)/g)).toHaveLength(1);
    expect(factorySrc).toContain("if (spec.kind === 'canvas') w.on('close', (e) => o.onCanvasClose(e));");
    // the voice assistant lives in the canvas or the dialogs window: only their page resets close it
    expect(factorySrc).toContain("const hostsVoiceDialog = spec.kind === 'canvas' || spec.kind === 'dialogs';");
    expect(factorySrc).toContain("w.webContents.on('did-start-loading', () => {");
    expect(factorySrc).toContain("if (spec.kind === 'session') w.on('page-title-updated', (e) => e.preventDefault());");
    // amendments 14/15: a crashed dialogs page never stays on screen and never gets the crash page
    const gone = factorySrc.slice(factorySrc.indexOf("'render-process-gone'"), factorySrc.indexOf("w.once('ready-to-show'"));
    expect(gone.indexOf("if (spec.kind === 'dialogs') w.hide();")).toBeGreaterThan(-1);
    expect(gone.indexOf("if (spec.kind === 'dialogs') w.hide();")).toBeLessThan(gone.indexOf('void w.loadFile(o.crashHtml);'));
    expect(gone).toMatch(/if \(spec\.kind === 'dialogs'\) \{[\s\S]*?return;\s*\}[\s\S]*?void w\.loadFile\(o\.crashHtml\);/);
  });

  it('the adapter (amendment 6): isDestroyed is true right after destroy(); events map to the Electron ones', () => {
    expect(factorySrc).toMatch(/destroy: \(\) => \{\s*destroyed = true;\s*if \(!w\.isDestroyed\(\)\) w\.destroy\(\);\s*\},/);
    expect(factorySrc).toContain('isDestroyed: () => destroyed || w.isDestroyed(),');
    // final review M1: a non-activating show (also before the first paint) and a raise that never focuses
    expect(factorySrc).toContain("const show = (inactive: boolean) => (inactive || spec.kind === 'aura' ? w.showInactive() : w.show());");
    expect(factorySrc).toContain('showInactive: () => request(true),');
    expect(factorySrc).toContain('moveTop: () => alive() && w.moveTop(),');
    expect(factorySrc).toMatch(/w\.once\('ready-to-show', \(\) => \{\s*ready = true;\s*if \(pendingShow && alive\(\)\) show\(pendingInactive\);/);
    expect(factorySrc).toContain("if (event === 'loading') w.webContents.on('did-start-loading', cb);");
    expect(factorySrc).toContain("else if (event === 'loaded') w.webContents.on('did-finish-load', cb);");
  });

  it('askCloseSession (amendment 9): the native question, serialized, with "Só fechar a janela" as the default and Cancelar as the escape; parentless when the parent is gone', () => {
    const fn = factorySrc.slice(factorySrc.indexOf('export function askCloseSession('));
    expect(fn).toContain("buttons: ['Cancelar', 'Só fechar a janela', 'Parar a sessão'],");
    expect(fn).toContain('defaultId: 1,');
    expect(fn).toContain('cancelId: 0,');
    expect(fn).toContain("message: 'Parar a sessão ou só fechar a janela?',");
    expect(fn).toMatch(/r\.response === 2 \? 'stop' : r\.response === 1 \? 'close' : 'cancel'/);
    // fix round 1 L6: the app-wide chain of native boxes (native-queue.test.ts)
    expect(fn).toContain('return nativeDialog(run);');
    expect(fn).toContain('const r = native && !native.isDestroyed() ? await dialog.showMessageBox(native, opts) : await dialog.showMessageBox(opts);');
  });
});

describe('lote C wiring: tray, close-to-tray, graceful quit, Menu shortcut (source mirror)', () => {
  it('the canvas X goes to hideCanvasToTray (setting, tray alive, one-time notice); native closes (Alt+F4, taskkill) are not hijacked', () => {
    expect(indexSrc).toContain('onCloseButton: hideCanvasToTray,');
    expect(indexSrc).toMatch(/function hideCanvasToTray\(w: WindowLike\): boolean \{\s*return closeToTray\(\{\s*enabled: \(\) => appearance\.closeToTray,\s*trayAlive: \(\) => tray\?\.alive \?\? false,\s*quitting: \(\) => quitting \|\| sessionEnding,\s*noticed: \(\) => appearance\.trayNoticed,/);
    expect(indexSrc).toContain('hide: () => w.hide(),');
    expect(indexSrc).toContain('body: TRAY_NOTICE.body');
    // the factory's native 'close' still only runs the training guard: a WM_CLOSE (taskkill, Alt+F4) quits through window-all-closed → before-quit
    expect(factorySrc).toContain("if (spec.kind === 'canvas') w.on('close', (e) => o.onCanvasClose(e));");
    expect(indexSrc).toMatch(/app\.on\('window-all-closed', \(\) => \{\s*if \(!modes\?\.switching\) app\.quit\(\);\s*\}\);/);
  });

  it('the tray is created after the windows, with Abrir / mic / modo / Sair, and goes away on quit with the shortcut', () => {
    const m = indexSrc.slice(indexSrc.indexOf('async function main('));
    expect(m.indexOf('await ws.start(appearance.mode);')).toBeLessThan(m.indexOf('tray = createTray(repoRoot);'));
    expect(m).toContain('tray.start();');
    expect(indexSrc).toContain('quit: () => app.quit(),');
    expect(indexSrc).toContain('toggleMute: (muted) => void voice?.setVoice({ muted }),');
    expect(indexSrc).toContain('setMode: (mode) => void modes?.request(mode),');
    expect(indexSrc).toContain("t.on('double-click', cb)");
    expect(indexSrc).toContain('appIconPath(repoRoot)');
    const quit = indexSrc.slice(indexSrc.indexOf("app.on('before-quit'"), indexSrc.indexOf("app.on('will-quit'"));
    expect(quit.indexOf('tray?.destroy();')).toBeLessThan(quit.indexOf('routines?.close();'));
    expect(quit).toContain('globalShortcut.unregister(MENU_SHORTCUT);');
  });

  it('the Menu shortcut is registered by main itself (not the manager\'s facade, whose unregisterAll runs on a mode switch) and opens the main window and the Menu', () => {
    expect(indexSrc).toContain('globalShortcut.register(MENU_SHORTCUT, openMenuFromShortcut)');
    expect(indexSrc).toMatch(/function openMenuFromShortcut\(\): void \{\s*windows\?\.restore\(\{ open: true \}\);\s*windows\?\.emit\(\{ type: 'open_menu' \}\);\s*\}/);
    expect(factorySrc).toMatch(/unregisterAll: \(\) => \{\s*for \(const a of mine\) \{/);
    expect(factorySrc).not.toContain('globalShortcut.unregisterAll()');
  });

  it('a console / termination signal runs the same graceful quit as "Sair do Jarbas"', () => {
    expect(indexSrc).toContain("for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) process.on(sig, () => app.quit());");
  });
});
