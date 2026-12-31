import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRotatingLog, getPlatform } from '@jarbas/platform';
import { itemsFor } from '@jarbas/voice';
import { BrowserWindow, Menu, Notification, Tray, app, clipboard, dialog, globalShortcut, ipcMain, nativeImage, safeStorage, session, shell } from 'electron';
import { IPC_AUDIO_TO_MAIN } from '../shared/audio-ipc';
import { IPC_VISION_TO_MAIN } from '../shared/vision-ipc';
import { type FirstRunState, isRoutineSite } from '@jarbas/protocol';

/** Version and commit of this build ("0.7.0 · d8d7882"), set by electron.vite.config.ts. */
declare const __JARBAS_BUILD__: string;
console.log(`Jarbas ${typeof __JARBAS_BUILD__ === 'string' ? __JARBAS_BUILD__ : app.getVersion()}`);
import { type AppearanceRendererMessage, type FirstRunRendererMessage, IPC_RENDERER_TO_MAIN, type MainToRenderer, RendererToMain } from '../shared/ipc';
import { type AppearancePrefs, AppearanceStore, DEFAULT_APPEARANCE } from './appearance';
import { BackupService, verifiedStop } from './backup/backup-service';
import { AUTONOMY_RISK_DETAIL, Bridge } from './bridge';
import { BrowserController } from './browser/controller';
import { BrowserMcpServer } from './browser/mcp-server';
import { WEB_PARTITION, hardenWebview, popupTarget } from './browser/webview-guard';
import { PcBarWindow } from './pc/bar-window';
import { PcController } from './pc/controller';
import { DEFAULT_PC_ENGINE, type PcEngine, PcEngineStore } from './pc/engine-setting';
import { PcHelper } from './pc/helper';
import { KEYBOARD_BLOCKED_PROCS, POINTER_BLOCKED_PROCS } from './pc/logic';
import { WindowsMcp } from './pc/windows-mcp';
import { ChatExportService } from './external/chat-export-service';
import { ExternalLinks } from './external/external-links';
import { FirstRunStore } from './first-run';
import { DockPlacementStore } from './dock-placement';
import { CanvasWindowStore } from './window-state';
import { CSP, appIconPath, daemonReadyTimeoutMs, daemonSpawnSpec, findRepoRoot, isAllowedRequest, parseAppArgs } from './config';
import { LayoutStore, type Log } from './layout-store';
import { JarbasClient } from '@jarbas/client';
import { McpSecretVault } from './mcp-vault';
import { fakeTailscale, isFakeTailscaleAllowed } from './remote/fake-gate';
import { RemoteGateway } from './remote/gateway';
import { exec as remoteExec, generateVapid, qr, sendPush, tailscaleExe } from './remote/system';
import { createNotifier } from './notifier';
import { IslandStore } from './island-store';
import { AppTray, HUD_SHORTCUT, ISLAND_SHORTCUT, MENU_SHORTCUT, TRAY_NOTICE, closeToTray } from './tray';
import { HudPrefsStore } from './hud/store';
import { LocalModelController } from './local-model/controller';
import { isFakeLocalModelAllowed, loadFakeLocalModel } from './local-model/fake-gate';
import { realLocalModelDeps, runWithTimeout } from './local-model/real-deps';
import { LocalModelService } from './local-model/service';
import { HudStatsService, nvidiaGpuUtil } from './hud/stats';
import { readWorldFeed } from './world/feed';
import { WorldFeedService, feedDemand } from './world/service';
import { readNews } from './routines/news';
import { RoutineService } from './routines/routine-service';
import { SpotifyPlayer, fakeRoutineWorld, fakeSpotifySearch } from './routines/spotify';
import { type DaemonInfo, DaemonSupervisor } from './supervisor';
import { cameraConfirmDetail, lookConfirmDetail } from './vision/texts';
import { VisionService } from './vision/vision-service';
import { VisionWindow } from './vision/vision-window';
import { routeVisionMessage } from './vision/wiring';
import { AudioWindow } from './voice/audio-window';
import { fakeEngineSet, fakeTrainCommands, isFakeVoiceAllowed, testHomeIfAllowed } from './voice/fake-gate';
import { VOICE_MODEL_PINS, loadAudioModels, ortWasmPath, voiceResourcesDir } from './voice/models';
import { createNodeFetch, nodeFetch } from './voice/node-fetch';
import { TinyAsrEngine } from './voice/tinyasr';
import { spawnTinyAsr } from './voice/tinyasr-process';
import { killAllChildren } from './voice/runner';
import { recordingsRoot } from './voice/setup/recordings';
import { realTrainCommands } from './voice/setup/train-runner';
import { VoiceService } from './voice/voice-service';
import { AUTOPLAY_POLICY_SWITCH, installVoiceTestHook, isAllowedFrameUrl, routeAudioMessage, settleWithin } from './voice/wiring';
import { askCloseSession, createElectronFactory, electronScreen, electronShortcuts, nativeOf } from './windows/electron-factory';
import { ModeAudit } from './windows/mode-audit';
import { ModeSwitcher } from './windows/mode-switch';
import { queuedBox } from './windows/native-queue';
import { type WindowKind, tagRequest } from './windows/routing';
import { type WindowLike, WindowManager } from './windows/window-manager';

const here = path.dirname(fileURLToPath(import.meta.url));
const preloadPath = path.join(here, '../preload/index.cjs');
const rendererDir = path.join(here, '../renderer');
const crashHtml = path.join(rendererDir, 'crash.html');
const pageUrl = (name: string): string => pathToFileURL(path.join(rendererDir, name)).href;
// Plan 3E: one page per window kind. The session page carries its id only to make the URL readable (e2e, logs): main
// answers session:whoami from its own registry, never from the query.
const PAGE_URLS = {
  canvas: pageUrl('index.html'),
  crash: pageUrl('crash.html'),
  dock: pageUrl('dock.html'),
  aura: pageUrl('aura.html'),
  dialogs: pageUrl('dialogs.html'),
  hud: pageUrl('hud.html'),
  island: pageUrl('island.html'),
  session: (id: string) => `${pageUrl('session.html')}?id=${encodeURIComponent(id)}`,
};
/** The aura's read-only preload (Plan 3E). */
const auraPreloadPath = path.join(here, '../preload/aura.cjs');
const pcbarPreloadPath = path.join(here, '../preload/pcbar.cjs');
// The hidden audio window (Plan 3B): its own minimal preload and page.
const audioPreloadPath = path.join(here, '../preload/audio.cjs');
const audioHtml = path.join(rendererDir, 'audio.html');
const audioUrl = pathToFileURL(audioHtml).href;
// The hidden vision window (camera, opt-in): its own minimal preload and page.
const visionPreloadPath = path.join(here, '../preload/vision.cjs');
const visionHtml = path.join(rendererDir, 'vision.html');
const visionUrl = pathToFileURL(visionHtml).href;

/** The rotating file copy of `log` (`<userData>/logs/desktop.log`, redacted), set once userData is known. */
let fileLog: Log | undefined;
/** JSON lines on stderr (and in the rotating `desktop.log`). Never pass credentials here. */
const log: Log = (msg, extra) => {
  try {
    process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), msg, ...extra })}\n`);
  } catch {
    /* stderr gone */
  }
  fileLog?.(msg, extra);
};

const args = parseAppArgs(process.argv);
/** Plan 3E: the owner of every Jarbas window (the canvas, or the dock, auras, session and dialogs windows). */
let windows: WindowManager | undefined;
let supervisor: DaemonSupervisor | undefined;
let bridge: Bridge | undefined;
let quitting = false;
/** Windows is ending the session (shutdown, logoff): no before-quit comes, and no close may be held from here on. */
let sessionEnding = false;
let voice: VoiceService | undefined;
let audioWin: AudioWindow | undefined;
let visionWin: VisionWindow | undefined;
let vision: VisionService | undefined;
let routines: RoutineService | undefined;
let backup: BackupService | undefined;
/** "Modelo local": the managed llama.cpp server and the Cérebro dialog's section (main only; never the daemon). */
let localModel: LocalModelController | undefined;
let chatExport: ChatExportService | undefined;
let externalLinks: ExternalLinks | undefined;
/** The Navegador (embedded browser the brain drives): its CDP controller and the MCP server the daemon's brain connects to. */
let browser: BrowserController | undefined;
let browserMcp: BrowserMcpServer | undefined;
/** Computador (the brain's eyes and hands on the whole desktop): the native helper and its controller, served by the same MCP server. */
let pcHelper: PcHelper | undefined;
let pc: PcController | undefined;
let pcBar: PcBarWindow | undefined;
/** "Motor do computador" (pc-engine.json): `jarbas` by default; `windows-mcp` is the experimental server behind the same guards. */
let pcEngine: PcEngine = DEFAULT_PC_ENGINE;
let pcEngineStore: PcEngineStore | undefined;
let pcWinMcp: WindowsMcp | undefined;
/** The daemon the Bridge is attached to (a restore needs our own, not an external one). */
let daemonInfo: DaemonInfo | undefined;
/** Set by a successful restore: the reloaded page's did-finish-load releases the held layout saves. */
let releaseLayoutOnLoad = false;
/** A quit waits this long at most for a restore in flight (its own retries and rollback budget bound it far below). */
const RESTORE_QUIT_WAIT_MS = 120_000;
/** The web contents whose renderer message is being handled (the Bridge's callbacks run synchronously inside handleRenderer). */
let currentSender = 0;

app.enableSandbox();
// The hidden audio window never gets a user gesture: without this its AudioContexts stay suspended (ledger R5).
app.commandLine.appendSwitch(...AUTOPLAY_POLICY_SWITCH);
app.setAppUserModelId('dev.jarbas.desktop');
// Electron's own profile (layout.json, Chromium caches) lives apart from the daemon's data dir: next to it when a
// --data-dir is given (tests never touch the real profile), else in "<appData>/Jarbas Desktop".
app.setPath('userData', args.dataDir ? path.join(args.dataDir, 'desktop') : path.join(app.getPath('appData'), 'Jarbas Desktop'));
fileLog = createRotatingLog({ file: path.join(app.getPath('userData'), 'logs', 'desktop.log') });
// One app per profile: a second launch focuses the first window instead.
const primary = app.requestSingleInstanceLock();
if (!primary) app.exit(0);
// a failed mode switch may have left no window: the saved mode's windows are opened again instead
app.on('second-instance', () => {
  if (!modes?.ensureWindows()) windows?.restore({ open: true });
});

// Every web contents (including any the page might try to create) is locked down.
app.on('web-contents-created', (_e, contents) => {
  // The Navegador pane's guest page is the one place that loads the open web: it has its own rules (guardGuest)
  if (contents.getType() === 'webview') return guardGuest(contents);
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (e) => e.preventDefault());
  contents.on('will-redirect', (e) => e.preventDefault());
  // only the canvas window may attach a <webview> (its webviewTag is on; every other window's is off), and only a hardened one
  contents.on('will-attach-webview', (e, webPreferences, params) => {
    const canvas = windows?.identify(contents.id, contents.getURL(), true)?.kind === 'canvas';
    if (!canvas || !hardenWebview(webPreferences, params)) e.preventDefault();
  });
  contents.on('did-attach-webview', (_ev, guest) => browser?.attach(guest));
  contents.on('will-frame-navigate', (e) => {
    // per web contents: the audio window only audio.html; every Jarbas window only its own page (and the crash page)
    const pages = contents.id === audioWin?.webContentsId ? [audioUrl] : contents.id === visionWin?.webContentsId ? [visionUrl] : (windows?.pagesFor(contents.id) ?? []);
    if (!isAllowedFrameUrl(e.url, pages)) e.preventDefault();
  });
});

/** The guest page of the Navegador pane: web addresses only, popups open in the same webview, no permissions, no downloads. */
function guardGuest(guest: Electron.WebContents): void {
  guest.setWindowOpenHandler(({ url }) => {
    const target = popupTarget(url);
    if (target) void guest.loadURL(target).catch(() => {});
    return { action: 'deny' };
  });
  const onlyWeb = (e: { preventDefault: () => void }, url: string): void => {
    if (!popupTarget(url)) e.preventDefault();
  };
  guest.on('will-navigate', (e) => onlyWeb(e, e.url));
  guest.on('will-redirect', (e) => onlyWeb(e, e.url));
  guest.on('will-frame-navigate', (e) => onlyWeb(e, e.url));
}

/** The pane's persistent session: no permission prompts (camera, microphone, location, notifications are all refused), no downloads, no "Electron" in the user agent. */
function hardenWebSession(): void {
  const s = session.fromPartition(WEB_PARTITION);
  s.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  s.setPermissionCheckHandler(() => false);
  s.setDevicePermissionHandler(() => false);
  s.on('will-download', (e) => e.preventDefault());
  s.setUserAgent(s.getUserAgent().replace(/ Electron\/\S+/, '').replace(/ \S*jarbas\S*/i, ''));
}

function hardenSession(): void {
  const s = session.defaultSession;
  s.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  s.setPermissionCheckHandler(() => false);
  s.setDevicePermissionHandler(() => false);
  s.webRequest.onHeadersReceived((details, callback) => {
    callback({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [CSP] } });
  });
  // The renderer never talks to the network; only our own files load.
  s.webRequest.onBeforeRequest((details, callback) => {
    const ok = isAllowedRequest(details.url, rendererDir, app.isPackaged);
    if (!ok) log('blocked request', { url: details.url.slice(0, 200) });
    callback({ cancel: !ok });
  });
}

/** Main → renderer: the manager fans out by window kind and routes each response to the window that asked. */
function emit(msg: MainToRenderer): void {
  windows?.emit(msg);
}

/**
 * A native dialog's parent: the window whose message is being handled (the dialogs window for a picker it asked for,
 * the canvas for its own), else the focused window; none when neither exists.
 */
function dialogParent(): BrowserWindow | undefined {
  return nativeOf(windows?.windowFor(currentSender)) ?? BrowserWindow.getFocusedWindow() ?? undefined;
}

/**
 * Every native message box in main: one at a time app-wide (with the session close question), modal to `parent` (the
 * window asking, picked now) only if it is still alive when the box opens — else parentless.
 */
function nativeBox(parent: BrowserWindow | undefined, opts: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue> {
  return queuedBox((p, o) => (p ? dialog.showMessageBox(p, o) : dialog.showMessageBox(o)), parent, opts);
}

/** Windows is ending the session: every window close goes through (none is held for a question). */
function markSessionEnding(): void {
  sessionEnding = true;
  // the session is going away: try the graceful path (voice, daemon) as far as Windows lets it run
  app.quit();
}

/** Plan 3S-1: the first page load after a successful restore releases the layout saves held during the swap. */
function releaseLayoutAfterRestore(): void {
  if (!releaseLayoutOnLoad) return;
  releaseLayoutOnLoad = false;
  bridge?.holdLayoutSaves(false);
}

/** The user chose "Fechar mesmo assim" while the wake word was retraining: the quit goes on. */
let trainingQuitConfirmed = false;
let askingTrainingQuit = false;
const TRAINING_QUIT_MESSAGE = 'O retreino da palavra está em andamento. Fechar agora perde o treino (as gravações ficam salvas). Fechar mesmo assim?';

/**
 * A quit or a window close while the voice assistant retrains (or verifies) the wake word asks first: "Continuar
 * treinando" (default) cancels it; "Fechar mesmo assim" quits. True when the event was held.
 */
function guardTrainingQuit(e: { preventDefault: () => void }): boolean {
  // Windows is shutting down: nothing may hold it
  if (sessionEnding) return false;
  if (quitting || trainingQuitConfirmed || !voice?.training) return false;
  e.preventDefault();
  if (askingTrainingQuit) return true;
  askingTrainingQuit = true;
  const opts = {
    type: 'warning' as const,
    buttons: ['Continuar treinando', 'Fechar mesmo assim'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: 'Jarbas — retreino em andamento',
    message: TRAINING_QUIT_MESSAGE,
  };
  void nativeBox(dialogParent(), opts).then(
    (r) => {
      askingTrainingQuit = false;
      if (r.response !== 1) return;
      trainingQuitConfirmed = true;
      app.quit();
    },
    () => {
      askingTrainingQuit = false;
    },
  );
  return true;
}

/** A Jarbas window's page finished loading (first load, reload, crash reload): every state goes again, to that window only. */
function onLoaded(kind: WindowKind, _w: WindowLike): void {
  if (kind === 'aura') return;
  // Plan 3S-1: the page reloaded after a restore: its layout saves go again
  releaseLayoutAfterRestore();
  bridge?.resendState();
  voice?.resend();
  vision?.resend();
  routines?.resend();
  backup?.resend();
  emitRemote();
  chatExport?.resend();
  localModel?.resend();
  emitAppearance();
  emitFirstRun();
  windows?.emitHudState();
  hudWorld?.resend();
}

let hudWorld: WorldFeedService | undefined;
let remote: RemoteGateway | undefined;

function emitRemote(): void {
  if (remote) emit({ type: 'remote_state', state: remote.view() });
}

/**
 * The guided first run (Item 0): `first-run.json` is main's. The renderer opens the dialog by itself while the state is
 * pending; "Concluir" / "Pular" come back as `first_run_set`, which is saved, audited (the action only) and pushed back.
 */
let firstRunStore: FirstRunStore | undefined;
let firstRun: FirstRunState = { status: 'pending' };

function emitFirstRun(): void {
  emit({ type: 'first_run_state', state: firstRun });
}

function onFirstRun(m: FirstRunRendererMessage): void {
  const store = firstRunStore;
  if (!store) return;
  void store.save(m.action === 'complete' ? 'done' : 'skipped').then(
    (state) => {
      firstRun = state;
      emitFirstRun();
      // best effort: with the daemon down the audit is simply not written (a code only reaches the log)
      void bridge?.auditEvent('first_run', { action: m.action }).catch((err) => log('first run: audit failed', { error: err instanceof Error ? err.name : 'unknown' }));
    },
    (err) => log('first run: save failed', { error: err instanceof Error ? err.name : 'unknown' }),
  );
}

/**
 * "Modo canvas" / "Modo sistema" (Plan 3E, mode-switch.ts): saved (appearance.json), audited (`appearance_mode {mode}`,
 * codes only; queued while the daemon is down) right after the save, applied at runtime by the WindowManager (no
 * relaunch), one switch at a time (a burst coalesces), never while the wake word retrains; a failed open falls back to
 * the canvas mode, or quits when nothing can open. The radios always get the saved value back.
 */
let modes: ModeSwitcher | undefined;
/** The saved appearance prefs (mode, close-to-tray) as main holds them; the mode is `modes.mode` once `modes` exists. */
let appearance: AppearancePrefs = { ...DEFAULT_APPEARANCE };
let appearanceStore: AppearanceStore | undefined;
/** The notification-area icon (Abrir, mic, modo, Sair): where the Jarbas stays when the canvas window is closed. */
let tray: AppTray | undefined;
/** The appearance_mode audit, queued while the daemon is not connected (replayed on the control open). */
let modeAudit: ModeAudit | undefined;

function emitAppearance(): void {
  emit({ type: 'appearance', mode: modes?.mode ?? appearance.mode, closeToTray: appearance.closeToTray, pcEngine, effects3d: appearance.effects3d, islandOnMinimize: appearance.islandOnMinimize });
  tray?.refresh();
}

/** Saves a change of appearance.json (the mode or close-to-tray) on top of what main holds. */
function saveAppearance(patch: Partial<AppearancePrefs>): Promise<void> {
  const next = { ...appearance, ...patch };
  const store = appearanceStore;
  if (!store) return Promise.reject(new Error('aparência indisponível'));
  return store.save(next).then(() => {
    appearance = next;
  });
}

function messageBox(opts: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue> {
  return nativeBox(dialogParent(), opts);
}

/** mode_set from the renderer. */
function onAppearance(m: AppearanceRendererMessage): void {
  if (m.type === 'pc_engine_set') {
    const store = pcEngineStore;
    const done = store ? store.save(m.engine).then(() => void (pcEngine = m.engine)) : Promise.reject(new Error('motor indisponível'));
    // the audit of the switch is the one log line: the engine's name only
    void done.then(
      () => {
        log('pc engine: changed', { engine: pcEngine });
        emitAppearance();
      },
      (err) => {
        log('pc engine: save failed', { error: err instanceof Error ? err.name : 'unknown' });
        emitAppearance();
      },
    );
    return;
  }
  if (m.type === 'effects3d_set') {
    void saveAppearance({ effects3d: m.mode }).then(emitAppearance, (err) => {
      log('appearance: effects3d save failed', { error: err instanceof Error ? err.name : 'unknown' });
      emitAppearance();
    });
    return;
  }
  if (m.type === 'island_on_minimize_set') {
    void saveAppearance({ islandOnMinimize: m.on }).then(emitAppearance, (err) => {
      log('appearance: island-on-minimize save failed', { error: err instanceof Error ? err.name : 'unknown' });
      emitAppearance();
    });
    return;
  }
  if (m.type === 'close_to_tray_set') {
    void saveAppearance({ closeToTray: m.on }).then(emitAppearance, (err) => {
      log('appearance: close-to-tray save failed', { error: err instanceof Error ? err.name : 'unknown' });
      emitAppearance();
    });
    return;
  }
  if (!modes) return emitAppearance();
  void modes.request(m.mode);
}

/** The Menu's global shortcut: brings the main window up and asks its island/dock to open the Menu. */
function openMenuFromShortcut(): void {
  windows?.restore({ open: true });
  windows?.emit({ type: 'open_menu' });
}

/** The canvas X: hides the window to the tray (setting on, tray alive); the first time a notification says where the Jarbas went. */
function hideCanvasToTray(w: WindowLike): boolean {
  return closeToTray({
    enabled: () => appearance.closeToTray,
    trayAlive: () => tray?.alive ?? false,
    quitting: () => quitting || sessionEnding,
    noticed: () => appearance.trayNoticed,
    hide: () => w.hide(),
    notifyOnce: () => {
      if (Notification.isSupported()) new Notification({ title: TRAY_NOTICE.title, body: TRAY_NOTICE.body, silent: true }).show();
      void saveAppearance({ trayNoticed: true }).catch((err) => log('appearance: tray notice save failed', { error: err instanceof Error ? err.name : 'unknown' }));
    },
  });
}

/** The tray icon, its menu and its double-click (Abrir Jarbas). A missing icon file just means no tray: windows then quit as before. */
function createTray(repoRoot: string): AppTray {
  return new AppTray({
    create: () => {
      const img = nativeImage.createFromPath(appIconPath(repoRoot));
      if (img.isEmpty()) return undefined;
      const t = new Tray(img);
      return {
        setToolTip: (text) => t.setToolTip(text),
        setMenu: (items) => t.setContextMenu(Menu.buildFromTemplate(items.map((i) => ({ ...i })))),
        onDoubleClick: (cb) => t.on('double-click', cb),
        destroy: () => t.destroy(),
      };
    },
    state: () => ({ mode: modes?.mode ?? appearance.mode, voiceOn: voice?.state.enabled ?? false, muted: voice?.state.muted ?? false, cameraOn: vision?.optIn ?? false, collapsed: windows?.collapsed ?? false }),
    actions: {
      open: () => {
        if (!modes?.ensureWindows()) windows?.restore({ open: true });
      },
      collapse: () => windows?.collapse(),
      toggleMute: (muted) => void voice?.setVoice({ muted }),
      setMode: (mode) => void modes?.request(mode),
      quit: () => app.quit(),
      stopCamera: () => vision?.turnOff(),
      toggleHud: () => windows?.toggleHud(),
    },
    log,
  });
}

async function main(): Promise<void> {
  await app.whenReady();
  hardenSession();
  hardenWebSession();
  // the Navegador: the controller drives the pane's guest; the MCP server (loopback, Bearer) is what the brain connects to
  const bc = new BrowserController({
    ui: {
      open: (url) => windows?.emit({ type: 'browser_open', ...(url !== undefined ? { url } : {}) }) ?? false,
      state: (s) => void windows?.emit({ type: 'browser_state', ...s }),
    },
    log,
  });
  browser = bc;
  // Computador: the helper starts on the first pc_* call; the Jarbas's own windows (this process) are never a target
  const ph = new PcHelper({ dir: path.join(app.getPath('userData'), 'pc'), log, forbidPids: [process.pid], blockTypeProcs: KEYBOARD_BLOCKED_PROCS, blockPointerProcs: POINTER_BLOCKED_PROCS });
  pcHelper = ph;
  // its bar: the dock shows it in system mode; in canvas mode a small always-on-top window does (never focused)
  pcBar = new PcBarWindow({ url: pageUrl('pcbar.html'), preload: pcbarPreloadPath, devTools: !app.isPackaged, log, onDecide: (id, click) => pc?.decide(id, click), onStop: () => pc?.parar() });
  let pcState: Parameters<PcBarWindow['update']>[0] = { busy: false };
  const showPcState = (): void => {
    // the dock shows it in system mode; while the dock is away (canvas mode, island mode) the small bar window does
    if (windows?.mode === 'system' && !windows.collapsed) {
      pcBar?.update({ busy: false });
      void windows.emit({ type: 'pc_state', ...pcState });
    } else {
      pcBar?.update(pcState);
      if (windows?.mode === 'system') void windows.emit({ type: 'pc_state', busy: false });
    }
  };
  const pcc = new PcController({
    helper: ph,
    ui: {
      state: (s) => {
        pcState = s;
        showPcState();
      },
    },
    log,
    forbidPids: [process.pid],
    winmcp: { port: (pcWinMcp = new WindowsMcp({ log })), enabled: () => pcEngine === 'windows-mcp' },
  });
  pc = pcc;
  // `camera_olhar` reaches ONLY VisionService.look (it checks the camera opt-in, the user's "olhar" switch and the brain itself)
  const bm = new BrowserMcpServer(bc, log, process.platform === 'win32' ? pcc : undefined, {
    olhar: async (motivo) => (vision ? vision.look(motivo) : { ok: false, text: 'A câmera não está disponível agora.' }),
  });
  browserMcp = bm;
  await bm.start().catch((err) => log('browser mcp: start failed', { error: err instanceof Error ? err.message : String(err) }));
  const repoRoot = findRepoRoot(here);
  // The daemon's own default when no --data-dir is given: run/daemon.json of a running daemon, and the voice's
  // <dataDir>/voice/.
  const runtimeDir = args.dataDir ?? getPlatform().dataDir();

  const layout = new LayoutStore(path.join(app.getPath('userData'), 'layout.json'), log);
  const notify = createNotifier({
    isFocused: () => windows?.isFocused() ?? false,
    show: (title, body) => {
      if (Notification.isSupported()) new Notification({ title, body, silent: false }).show();
    },
  });
  // the MCP connections' secrets: ciphertext under userData (DPAPI through safeStorage), never plaintext on disk
  const mcpVault = new McpSecretVault(
    path.join(app.getPath('userData'), 'mcp-secrets.json'),
    { isAvailable: () => safeStorage.isEncryptionAvailable(), encrypt: (t) => safeStorage.encryptString(t), decrypt: (b) => safeStorage.decryptString(b) },
    log,
  );
  // the API brain's keys: the same vault class in a file of their own (a removed connection can never delete a key)
  const brainVault = new McpSecretVault(
    path.join(app.getPath('userData'), 'brain-secrets.json'),
    { isAvailable: () => safeStorage.isEncryptionAvailable(), encrypt: (t) => safeStorage.encryptString(t), decrypt: (b) => safeStorage.decryptString(b) },
    log,
  );
  // the Grok Bot webhook's key: same class, same reason for a file of its own
  const bridgeVault = new McpSecretVault(
    path.join(app.getPath('userData'), 'bridge-secrets.json'),
    { isAvailable: () => safeStorage.isEncryptionAvailable(), encrypt: (t) => safeStorage.encryptString(t), decrypt: (b) => safeStorage.decryptString(b) },
    log,
  );
  let searchSpotify: (m: { id: string; query: string }) => Promise<void> = async () => {};
  bridge = new Bridge({
    emit,
    layout,
    mcpVault,
    brainVault,
    bridgeVault,
    // the parent is read before any await: the Bridge calls this synchronously while handling the window's message
    pickFolder: async () => {
      const opts = { properties: ['openDirectory' as const] };
      const parent = dialogParent();
      const r = await queuedBox((p, o) => (p ? dialog.showOpenDialog(p, o) : dialog.showOpenDialog(o)), parent, opts);
      return r.canceled ? undefined : r.filePaths[0];
    },
    // Second barrier before "Autônomo total" (after the renderer's own warning): modal to the asking window when there is
    // one; any failure is refused by the Bridge.
    confirmAutonomy: async (scope) => {
      const opts = {
        type: 'warning' as const,
        buttons: ['Cancelar', 'Liberar mesmo assim'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        title: 'Jarbas — Autônomo total',
        message: 'Liberar o nível “Autônomo total”?',
        detail: `${scope}\n\n${AUTONOMY_RISK_DETAIL}`,
      };
      const r = await nativeBox(dialogParent(), opts);
      return r.response === 1;
    },
    // Front 4: the second barrier for a skill or a source that comes from outside (after the renderer's real click); never a default button
    confirmSkill: async (ask) => {
      const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`;
      const r = await nativeBox(dialogParent(), {
        type: 'warning' as const,
        buttons:
          ask.kind === 'install' || ask.kind === 'proposal'
            ? ['Cancelar', ask.verb === 'atualizar' ? 'Atualizar' : 'Instalar']
            : ask.kind === 'automatic'
              ? ['Cancelar', 'Permitir uso automático']
              : ['Cancelar', 'Adicionar fonte'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        title: 'Jarbas — Skills',
        message:
          ask.kind === 'install'
            ? `${ask.verb === 'atualizar' ? 'Atualizar' : 'Instalar'} uma skill de fora?`
            : ask.kind === 'proposal'
              ? `${ask.verb === 'atualizar' ? 'Atualizar' : 'Instalar'} uma skill escrita pelo modelo?`
              : ask.kind === 'automatic'
                ? 'Deixar o agente usar esta skill sozinho?'
                : 'Adicionar uma fonte de skills?',
        detail:
          ask.kind === 'automatic'
            ? `Skill: ${ask.name}

Com isto ligado, o agente pode carregar a skill por conta própria durante uma sessão, sem você pedir. Ela nunca muda a autonomia, mas o agente a obedece.`
            : ask.kind === 'proposal'
              ? `Origem: texto escrito pelo modelo numa reflexão (nenhuma pessoa o escreveu)
Arquivos: ${ask.files} (${kb(ask.bytes)})
Hash: ${ask.sha12}

Uma skill é instrução para o agente: você leu o texto inteiro na tela? Ela nunca muda a autonomia, mas o agente vai obedecê-la.`
              : ask.kind === 'install'
            ? `Origem: ${ask.origin}
Arquivos: ${ask.files} (${kb(ask.bytes)})
Hash: ${ask.sha12}

Uma skill é instrução para o agente: você viu o texto inteiro na tela? Ela nunca muda a autonomia, mas o agente vai obedecê-la.`
            : ask.text,
      });
      return r.response === 1;
    },
    onPush: (m) => {
      notify(m);
      voice?.onPush(m);
      vision?.onPush(m);
    },
    // Plan 3B: the renderer's voice settings go to main's VoiceService (never to the daemon); events queued while
    // disconnected go once the control connection opens.
    onVoice: (m) => voice?.onRenderer(m),
    // camera vision: the Voz dialog's switch goes to main's VisionService (never to the daemon)
    onVision: (m) => vision?.onRenderer(m),
    // the second switch ("Deixar o Jarbas olhar pela câmera"): only the renderer's click reaches it (routing allows canvas and dialogs)
    onVisionLook: (m) => vision?.onRendererLook(m),
    // Plan 3R: the "Rotinas" dialog's messages go to main's RoutineService (never to the daemon)
    onRoutines: (m) => routines?.onRenderer(m),
    onSpotifySearch: (m) => void searchSpotify(m),
    routineCatalog: () => routines?.catalog() ?? [],
    fireRoutine: (id) => routines?.fireByRouter(id) ?? false,
    // Plan 3S-1: the "Backup" dialog's messages go to main's BackupService (never to the daemon)
    onBackup: (m) => backup?.onRenderer(m),
    // "Celular": main's RemoteGateway (never to the daemon)
    onRemote: (m) => void remote?.handle(m),
    // Plan 3S-2: "Importar exportação do claude.ai…" goes to main's ChatExportService (never to the daemon)
    // ("Copiar comando" / "Copiar link" / "Abrir no navegador": main builds the text and the link from a UUID)
    onExternal: (m) => (m.type === 'chat_export_pick' ? chatExport?.onRenderer(m) : externalLinks?.onRenderer(m)),
    // Item 0: the first run's choice (Concluir / Pular): main itself (never the daemon)
    onFirstRun: (m) => onFirstRun(m),
    // "Modelo local" (Cérebro dialog): main's LocalModelController; another brain made active stops the managed server
    onLocalModel: (m) => localModel?.onMessage(m),
    onBrainChange: (req, settings) => localModel?.onBrainChange(req, settings),
    // Plan 3E: the mode switch: main itself (never the daemon)
    onAppearance: (m) => onAppearance(m),
    // Plan 3E: the window messages (dialogs, dock size, session focus, whoami) go to the WindowManager, with their sender
    onWindows: (m) => windows?.onWindows(m, currentSender),
    // the Navegador pane's [Clicar] / [Cancelar] on a held final click (canvas window only: routing.ts)
    onBrowser: (m) => browser?.decide(m.id, m.click),
    // the dock's Computador bar: [Clicar] / [Cancelar] on a held desktop action, and [Parar] (dock window only: routing.ts)
    onPc: (m) => (m.type === 'pc_stop' ? pc?.parar() : pc?.decide(m.id, m.click)),
    browserEndpoint: () => browserMcp?.endpoint(),
    onControlOpen: () => {
      voice?.onDaemonConnected();
      vision?.onDaemonConnected();
      routines?.onDaemonConnected();
      backup?.onDaemonConnected();
      remote?.onDaemonConnected();
      chatExport?.onDaemonConnected();
      // the local model, when it is the active brain, starts again in the background (once per run)
      void localModel?.onControlOpen();
      // Plan 3E: a mode switch audited while the daemon was down goes now
      void modeAudit?.flush();
      // Plan 3E: the session windows follow the daemon's list (a window per live worker; none for what is gone); a
      // failed or malformed list changes nothing
      void b.listSessionsStrict().then(
        (list) => windows?.onSessionsListed(list),
        (err) => log('windows: list_sessions failed', { error: err instanceof Error ? err.name : 'unknown' }),
      );
    },
    // Plan 3R: no daily dispatch while closed (the 10 min tolerance covers the reconnect); 3S-1: nor a daily backup
    onControlClosed: () => {
      voice?.onDaemonDisconnected();
      routines?.onDaemonDisconnected();
      vision?.onDaemonDisconnected();
      backup?.onDaemonDisconnected();
      remote?.onDaemonDisconnected();
    },
    log,
    isDaemonAlive: (info) => supervisor?.isAlive(info) ?? false,
    onDaemonGone: () => startDaemon(),
    // Only called by the bridge for a retry after `conn: error` when there is no live daemon to re-attach to.
    onRetry: () => startDaemon(),
  });
  const b = bridge;

  // The phone (off by default): a loopback server published by Tailscale Serve; it only ever holds the `remote` credential
  // TEST ONLY (the remote e2e): a fake tailscale in place of the real program, never in a packaged app
  const fakeTs = !app.isPackaged && isFakeTailscaleAllowed(process.env, runtimeDir) ? fakeTailscale(runtimeDir) : undefined;
  if (fakeTs) log('TEST ONLY: fake tailscale enabled (JARBAS_TEST_TAILSCALE=fake with a temporary data dir)');
  remote = new RemoteGateway({
    dataFile: path.join(app.getPath('userData'), 'remote.json'),
    staticDir: path.join(here, '../mobile'),
    crypto: { isAvailable: () => safeStorage.isEncryptionAvailable(), encrypt: (t) => safeStorage.encryptString(t), decrypt: (c) => safeStorage.decryptString(c) },
    access: { open: () => b.openRemoteAccess(), close: () => b.closeRemoteAccess(), risk: () => b.getRemoteRisk(), setRisk: (on) => b.setRemoteRisk(on) },
    createClient: (o) => new JarbasClient(o),
    tailscaleExe,
    exec: remoteExec,
    sendPush,
    generateVapid,
    qr,
    now: () => Date.now(),
    random: (n) => randomBytes(n),
    pcName: os.hostname(),
    log,
    onChange: () => emitRemote(),
    ...fakeTs,
  });
  void remote.init().catch((err) => log('remote: could not start', { error: err instanceof Error ? err.name : 'unknown' }));

  const music = new SpotifyPlayer({ log });

  // Voice (Plan 3B). Fake engines and injected audio only under JARBAS_TEST_VOICE=fake with a temporary data dir.
  const fakeVoice = isFakeVoiceAllowed(process.env, runtimeDir);
  if (fakeVoice) log('TEST ONLY: fake voice engines enabled (JARBAS_TEST_VOICE=fake with a temporary data dir)');
  audioWin = new AudioWindow({ preload: audioPreloadPath, html: audioHtml, rendererDir, packaged: app.isPackaged, log, onGone: () => voice?.onAudioGone() });
  const aw = audioWin;
  const voiceFixtures = path.join(repoRoot, 'apps', 'desktop', 'test', 'fixtures', 'voice');
  // The user's home (the wake-word clips, the backups' recordings): under the test gate JARBAS_TEST_HOME (or none at all).
  const homeDir = fakeVoice ? testHomeIfAllowed(process.env, runtimeDir) : os.homedir();
  voice = new VoiceService({
    dataDir: runtimeDir,
    userDataDir: app.getPath('userData'),
    bridge: b,
    audio: aw,
    specs: itemsFor(process.platform, process.arch),
    // Kokoro (optional second voice engine): the worker script that ships with the app, run as Node by this very binary
    kokoroWorker: path.join(voiceResourcesDir(repoRoot), 'kokoro-worker.mjs'),
    ...(fakeVoice ? { fakeEngines: fakeEngineSet(voiceFixtures) } : {}),
    // the fast recognition engine ("Rápido"): kept loaded in its own process
    tinyAsr: new TinyAsrEngine({
      spawn: () => spawnTinyAsr(path.join(voiceResourcesDir(repoRoot), 'tinyasr-worker.mjs')),
      onStart: () => voice?.fastEngineEvent('start'),
      onCrash: () => voice?.fastEngineEvent('crash'),
      onGaveUp: () => voice?.fastEngineEvent('gave_up'),
      log,
    }),
    // Plan 3B.1: the pinned user model (when there is one) replaces jarbas.onnx after main checks its SHA-256
    loadModels: (user) => loadAudioModels(voiceResourcesDir(repoRoot), ortWasmPath(), VOICE_MODEL_PINS, user),
    // Plan 3B.1: clips under <home>/jarbas-wakeword-recordings (never the repo, the data dir or the profile); the
    // trainer is tools/wakeword. Under the test gate: JARBAS_TEST_HOME (or no recordings at all) and the fake pipeline
    // in its own temporary folder.
    setup: {
      homeDir,
      forbidden: [repoRoot, runtimeDir, app.getPath('userData')],
      commands: fakeVoice
        ? fakeTrainCommands(voiceFixtures, path.join(voiceResourcesDir(repoRoot), 'jarbas.onnx'), path.join(runtimeDir, 'fake-wakeword'))
        : realTrainCommands(path.join(repoRoot, 'tools', 'wakeword')),
    },
    // Node https, not Electron's net.fetch: the default session's onBeforeRequest cancels it ("blocked request") and
    // Electron rejects redirect:'manual' ("Redirect was cancelled"); only {redirect:'manual', signal} ever reaches it
    // and the downloader checks every hop itself (3B.2)
    fetch: nodeFetch,
    focusMain: () => windows?.focusMain(),
    // the spoken "recolhe" / "abre o Jarbas"
    island: (collapse) => (collapse ? windows?.collapse() : windows?.restore({ open: true })),
    // Plan 3R: a final transcript as a routine phrase; three claps as a routine; the start trigger waits for the state
    routines: {
      phrase: (text) => routines?.phrase(text) ?? false,
      claps3: () => routines?.claps3() ?? false,
      stop: () => routines?.stopFromVoice(),
      musicOn: () => music.playing,
    },
    onStateEmitted: () => {
      routines?.onVoiceEmitted();
      tray?.refresh();
    },
    log,
  });
  const vs = voice;
  // "Modelo local" (Menu → Capacidades → Cérebro): the managed llama.cpp. Files under <dataDir>/local-model/. The e2e fixture (fake hardware, catalog and
  // runtime on 127.0.0.1) only under JARBAS_TEST_LOCAL_MODEL=fake with a temporary data dir (local-model/fake-gate.ts).
  const fakeLocal = isFakeLocalModelAllowed(process.env, runtimeDir) ? loadFakeLocalModel(process.env) : undefined;
  if (fakeLocal) log('TEST ONLY: fake local model enabled (JARBAS_TEST_LOCAL_MODEL=fake with a temporary data dir)');
  localModel = new LocalModelController({
    service: new LocalModelService(
      realLocalModelDeps({
        dir: path.join(runtimeDir, 'local-model'),
        // the e2e fixture is served over http on 127.0.0.1 (downloader.ts allowHttpLoopback, set by realLocalModelDeps under the same gate)
        fetch: fakeLocal ? createNodeFetch({ allowHttp: true }) : nodeFetch,
        // the GPU build of whisper keeps about 2.5 GB of the card while the voice is on: the recommendation leaves room for it (0 when the voice runs on the CPU)
        voiceOnGpuMb: () => (vs.state.items.some((i) => i.id === 'whisper-cuda' && i.state === 'ready') ? 2500 : 0),
        // the choice is logged (no protocol event for it yet: a new desktop event name would change the daemon's protocol)
        audit: (d) => log('local model: unfiltered models choice', { includeUnfiltered: d.includeUnfiltered }),
        log,
        ...(fakeLocal ? { fake: fakeLocal } : {}),
      }),
    ),
    brain: {
      settings: () => b.brainSettings(),
      set: (patch) => b.setBrainSettings(patch),
    },
    push: (view) => void emit({ type: 'local_model_state', state: view }),
    log,
  });
  // Plan 3R: routines (routines.json in the profile; triggers from the voice, the clock and the start; the daemon only
  // through the Bridge's control client: brain_say {origin:'routine'}, the listings, spawn_session, set_autonomy to lower,
  // new_conversation, voice_event for the audit)
  routines = new RoutineService({
    userDataDir: app.getPath('userData'),
    bridge: {
      sayRoutine: (text) => b.sayRoutine(text),
      listProjects: () => b.listProjects(),
      listTasks: () => b.listTasks(),
      listBrainRequests: () => b.listBrainRequests(),
      listSessions: () => b.listSessions(),
      getAutonomy: () => b.getAutonomy(),
      setAutonomy: (level) => b.setAutonomyLevel(level),
      spawnSession: (spec) => b.spawnSession(spec),
      newConversation: () => b.newConversation(),
      runSkill: (q) => b.runSkill(q),
      voiceEvent: (event, detail) => b.voiceEvent(event, detail),
      send: (m) => b.send(m),
    },
    voice: {
      isAvailable: () => vs.voiceAvailable(),
      speak: (text) => vs.speakRoutine(text),
      setEnabled: (on) => vs.setVoice({ enabled: on }),
      setMuted: (on) => vs.setVoice({ muted: on }),
      setClaps3: (on) => vs.setClaps3(on),
      stopSpeaking: () => vs.stopSpeaking(),
    },
    // Modo Jarvis: the music, the sites and the headlines (no daemon, no brain)
    world: {
      playMusic: (a, signal) => music.play(a, signal),
      openSite: (url) => (isRoutineSite(url) ? shell.openExternal(url) : Promise.reject(new Error('refused'))),
      news: (a, signal) => readNews(a, signal, (url, init) => fetch(url, init)),
      ...(fakeVoice ? fakeRoutineWorld(log) : {}),
      userName: () => b.userName(),
    },
    log,
  });
  const rs = routines;
  // "Buscar pelo nome": one search at a time; the text is never logged or audited
  let searching = false;
  searchSpotify = async ({ id, query }) => {
    if (searching) return void b.send({ type: 'spotify_results', id, result: { status: 'failed', tracks: [] } });
    searching = true;
    try {
      const result = await (fakeVoice ? fakeSpotifySearch() : music.search(query));
      b.send({ type: 'spotify_results', id, result });
    } finally {
      searching = false;
    }
  };
  // Camera vision (opt-in, off by default; local only): the hidden window, the models downloaded after the user's click, and the
  // gestures mapped onto the voice (calar / ouvir) and the spoken `confirmo N`; presence feeds the `chegada` routine trigger.
  visionWin = new VisionWindow({ preload: visionPreloadPath, html: visionHtml, rendererDir, packaged: app.isPackaged, optIn: () => vision?.optIn ?? false, log, onGone: () => vision?.onWindowGone() });
  const vw = visionWin;
  vision = new VisionService({
    userDataDir: app.getPath('userData'),
    window: vw,
    fetch: nodeFetch,
    send: (m) => b.send(m),
    hush: () => vs.gestureHush(),
    listen: () => vs.gestureWake(),
    confirm: (n) => b.sayVoice(`confirmo ${n}`),
    // each turn-on that comes from the renderer needs this native yes; the restore at boot never asks
    confirmEnable: async (opts) =>
      (
        await nativeBox(dialogParent(), {
          type: 'question',
          buttons: ['Ligar câmera', 'Cancelar'],
          defaultId: 1,
          cancelId: 1,
          title: 'Jarbas — câmera',
          message: 'Ligar a câmera do Jarbas?',
          detail: cameraConfirmDetail(opts?.look === true),
        })
      ).response === 0,
    // turning "olhar pela câmera" ON from the renderer needs this native yes (turning it off never asks)
    confirmLook: async () =>
      (
        await nativeBox(dialogParent(), {
          type: 'question',
          buttons: ['Deixar olhar', 'Cancelar'],
          defaultId: 1,
          cancelId: 1,
          title: 'Jarbas — olhar pela câmera',
          message: 'Deixar o Jarbas olhar pela câmera?',
          detail: lookConfirmDetail(),
        })
      ).response === 0,
    canSeeImages: () => b.brainSeesImages(),
    onChange: () => tray?.refresh(),
    arrival: (awayMs) => rs.arrival(awayMs),
    pendingCards: () => b.listPendingCards(),
    audit: (detail) => b.auditEvent('vision', detail),
    log,
  });
  const vis = vision;
  // Plan 3S-1: voice and routines start again from the files on disk (each step on its own: one failing never skips the other)
  const reloadVoiceAndRoutines = async (): Promise<void> => {
    await vs.reloadPrefs().catch((err) => log('backup: voice reload failed', { error: err instanceof Error ? err.name : 'unknown' }));
    await rs.reload().catch((err) => log('backup: routines reload failed', { error: err instanceof Error ? err.name : 'unknown' }));
  };
  // Plan 3S-1: backup/restore (backup.json in the profile; folders only from the native picker; the daemon only through
  // the Bridge's control client: snapshot_db, health, audit_event; a restore stops and starts OUR daemon)
  const recordingsDir = homeDir !== undefined ? recordingsRoot(homeDir) : undefined;
  backup = new BackupService({
    dataDir: runtimeDir,
    userDataDir: app.getPath('userData'),
    ...(recordingsDir !== undefined ? { recordingsDir } : {}),
    // the recordings root is never a destination/source either (dest_forbidden / source_forbidden)
    forbidden: [repoRoot, runtimeDir, app.getPath('userData'), ...(recordingsDir !== undefined ? [recordingsDir] : [])],
    appVersion: app.getVersion(),
    defaultDir: path.join(app.getPath('documents'), 'Jarbas Backups'),
    bridge: {
      snapshotDb: () => b.snapshotDb(),
      health: () => b.health(),
      listSessions: () => b.listSessions(),
      auditEvent: (event, detail) => b.auditEvent(event, detail),
      send: (m) => b.send(m),
      detach: (detail) => b.detach('reconnecting', detail),
    },
    daemon: {
      // the supervisor's stop may resolve with the child still alive: verifiedStop makes that a stop_failed before any
      // file moves (the service restarts it; nothing touched)
      stop: () => verifiedStop(supervisor, () => daemonInfo)(),
      start: () => startDaemon(),
      // a restore left no jarbas.db: the daemon is not started (startDaemon checks mayStartDaemon too)
      fail: (detail) => b.detach('error', detail),
      isOwn: () => daemonInfo?.external === false,
    },
    pickFolder: async ({ title, defaultPath }) => {
      const opts = { title, defaultPath, properties: ['openDirectory' as const, 'createDirectory' as const] };
      const parent = dialogParent();
      const r = await queuedBox((p, o) => (p ? dialog.showOpenDialog(p, o) : dialog.showOpenDialog(o)), parent, opts);
      return r.canceled ? undefined : r.filePaths[0];
    },
    // before the daemon stops: the voice lets go of jarbas-user.onnx and the recordings (refused while it trains), the
    // routines stop their scheduler and finish their pending save
    pause: async () => {
      if (!(await vs.suspendForRestore())) return false;
      // the page's layout saves wait too (layout.json is one of the swapped files)
      b.holdLayoutSaves(true);
      await rs.suspend();
      return true;
    },
    resume: async () => {
      b.holdLayoutSaves(false);
      await reloadVoiceAndRoutines();
    },
    afterRestore: async () => {
      await reloadVoiceAndRoutines();
      // layout.json and every renderer state come back the normal way: the page starts over; its layout saves are
      // released once the new page has loaded (the old one must not write its layout over the restored file)
      if (windows?.reloadPages()) releaseLayoutOnLoad = true;
      else b.holdLayoutSaves(false);
    },
    log,
  });
  const bs = backup;
  // Plan 3S-2: the claude.ai export: picked and read in main (bounded, strict, read-only); only parsed conversations
  // reach the daemon (register_chat_export through the Bridge's control client), never the path
  chatExport = new ChatExportService({
    bridge: { registerChatExport: (replace, conversations) => b.registerChatExport(replace, conversations), send: (m) => b.send(m) },
    pickFile: async () => {
      const opts = { title: 'Exportação do claude.ai (conversations.json)', filters: [{ name: 'JSON', extensions: ['json'] }], properties: ['openFile' as const] };
      const parent = dialogParent();
      const r = await queuedBox((p, o) => (p ? dialog.showOpenDialog(p, o) : dialog.showOpenDialog(o)), parent, opts);
      return r.canceled ? undefined : r.filePaths[0];
    },
    log,
  });
  const ce = chatExport;
  externalLinks = new ExternalLinks({
    writeClipboard: (text) => clipboard.writeText(text),
    openExternal: (url) => shell.openExternal(url),
    knownChat: (id) => ce.hasConversation(id),
    onOpenRefused: () => ce.linkRefused(),
    log,
  });
  // Only the hidden window's own main frame, with a message of the strict schema, reaches the voice.
  ipcMain.on(IPC_VISION_TO_MAIN, (event, raw) => routeVisionMessage(event, raw, { isVisionSender: (e) => vw.isVisionSender(e), onVision: (m) => vis.onWindow(m), log }));
  ipcMain.on(IPC_AUDIO_TO_MAIN, (event, raw) => routeAudioMessage(event, raw, { isAudioSender: (e) => aw.isAudioSender(e), onAudio: (m) => vs.onAudio(m), log }));
  // TEST ONLY (e2e): synthetic audio into the hidden window and the voice state, via Playwright's app.evaluate.
  installVoiceTestHook(fakeVoice, {
    inject: (samples) => aw.send({ type: 'inject', samples: Float32Array.from(samples) }),
    state: () => vs.state,
  });

  ipcMain.on(IPC_RENDERER_TO_MAIN, (event, raw) => {
    // Plan 3E: only a registered Jarbas window's main frame, showing its own page, may talk to main (never the aura);
    // the strict schema; each window kind only its own messages, a session window only for its own session, an id
    // that still fits its window tag (the manager answers what it refuses); then the request carries its window so
    // the answer goes back to it alone (routing.ts), and the Bridge parses it again
    const frame = event.senderFrame;
    const who = windows && frame ? windows.identify(event.sender.id, frame.url, frame === event.sender.mainFrame) : undefined;
    if (!windows || !who) {
      log('ipc: message from an unexpected sender ignored');
      return;
    }
    const parsed = RendererToMain.safeParse(raw);
    if (!parsed.success) {
      log('ipc: invalid message from renderer ignored', { kind: who.kind });
      windows.answerInvalid(raw, event.sender.id);
      return;
    }
    if (!windows.admits(who, parsed.data, event.sender.id)) return;
    currentSender = event.sender.id;
    try {
      b.handleRenderer(tagRequest(parsed.data, event.sender.id, windows.generation(event.sender.id)));
    } finally {
      currentSender = 0;
    }
  });

  // the saved mode is read before any window exists (Plan 3E: the windows of that mode are created from it)
  appearanceStore = new AppearanceStore(path.join(app.getPath('userData'), 'appearance.json'), log);
  appearance = await appearanceStore.load();
  pcEngineStore = new PcEngineStore(path.join(app.getPath('userData'), 'pc-engine.json'), log);
  pcEngine = await pcEngineStore.load();
  firstRunStore = new FirstRunStore(path.join(app.getPath('userData'), 'first-run.json'), log);
  firstRun = await firstRunStore.load();
  // where the user left the dock last run (a desktop preference: its own file in userData, never the daemon)
  const dockPlacementStore = new DockPlacementStore(path.join(app.getPath('userData'), 'dock-placement.json'), log);
  const dockPlacement = await dockPlacementStore.load();
  // Lote F: where the canvas window was left (bounds + maximized), fitted to the displays that exist now
  const canvasWindowStore = new CanvasWindowStore(path.join(app.getPath('userData'), 'canvas-window.json'), log);
  const canvasWindow = await canvasWindowStore.load();
  // "Painel (HUD)": hud.json (on/off and the display), and the CPU/memory service that runs only while the HUD is on screen
  const hudStore = new HudPrefsStore(path.join(app.getPath('userData'), 'hud.json'), log);
  const hudPrefs = await hudStore.load();
  // where the island was left on each display
  const islandStore = new IslandStore(path.join(app.getPath('userData'), 'island.json'), log);
  const islandCenters = await islandStore.load();
  const hudStats = new HudStatsService({ os, gpu: nvidiaGpuUtil(runWithTimeout), push: (stats) => void windows?.emit({ type: 'hud_stats', stats }) });
  // "Mundo agora": fetched from endtimes.live only while the HUD or the island is on screen, or a canvas/dock view of it is open
  const worldFeed = new WorldFeedService({ read: (signal) => readWorldFeed((url, init) => fetch(url, init), signal), push: (world) => void windows?.emit({ type: 'hud_world', world }) });
  hudWorld = worldFeed;
  const worldDemand = feedDemand(worldFeed);
  // e2e only (an explicit --data-dir): plan the HUD as if the primary display were the only one, whatever the monitors
  const hudSingle = process.env.JARBAS_TEST_HUD === 'single' && args.dataDir !== undefined;
  const hudScreen = electronScreen();
  modeAudit = new ModeAudit({ audit: (mode) => b.auditEvent('appearance_mode', { mode }), log });
  windows = new WindowManager({
    createWindow: createElectronFactory({ preload: preloadPath, auraPreload: auraPreloadPath, icon: appIconPath(repoRoot), devTools: !app.isPackaged, crashHtml, log, isQuitting: () => quitting || sessionEnding, onSessionEnd: () => markSessionEnding(), onDockCrashLoop: () => void modes?.fallBackToCanvas(), onCanvasClose: (e) => void guardTrainingQuit(e), onPageReset: () => voice?.rendererReset() }),
    screen: electronScreen(),
    shortcuts: electronShortcuts(),
    urls: PAGE_URLS,
    hud: {
      prefs: hudPrefs,
      save: (p) => void hudStore.save(p).catch((err) => log('hud: save failed', { error: err instanceof Error ? err.name : 'unknown' })),
      // the stats run only while the HUD is on screen; the world feed also while the island is (below)
      stats: {
        start: () => {
          hudStats.start();
          worldDemand('hud', true);
        },
        stop: () => {
          hudStats.stop();
          worldDemand('hud', false);
        },
      },
      ...(hudSingle ? { displays: () => [hudScreen.getPrimaryDisplay()] } : {}),
    },
    island: {
      centers: islandCenters,
      save: (c) => void islandStore.save(c).catch((err) => log('island: save failed', { error: err instanceof Error ? err.name : 'unknown' })),
      onMinimize: () => appearance.islandOnMinimize,
      onChange: (collapsed) => {
        worldDemand('island', collapsed);
        tray?.refresh();
        showPcState();
      },
    },
    onWorldWatch: (viewer, on) => {
      worldDemand(viewer, on);
      if (on) worldFeed.resend();
    },
    askClose: askCloseSession,
    stopSession: (id) => b.stopSession(id),
    listSessions: () => b.listSessionsStrict(),
    onQuitRequest: () => app.quit(),
    onCloseButton: hideCanvasToTray,
    ...(dockPlacement ? { dockPlacement } : {}),
    ...(canvasWindow ? { canvasWindow } : {}),
    saveCanvasWindow: (s) => void canvasWindowStore.save(s).catch((err) => log('canvas window: save failed', { error: err instanceof Error ? err.name : 'unknown' })),
    saveDockPlacement: (p) => void dockPlacementStore.save(p).catch((err) => log('dock placement: save failed', { error: err instanceof Error ? err.name : 'unknown' })),
    onLoaded,
    log,
  });
  const ws = windows;
  modes = new ModeSwitcher({
    initial: appearance.mode,
    save: (mode) => saveAppearance({ mode }),
    windows: ws,
    isTraining: () => voice?.training ?? false,
    isQuitting: () => quitting,
    refuseWhileTraining: async () => {
      await messageBox({ type: 'info', buttons: ['OK'], noLink: true, title: 'Jarbas — modo de uso', message: 'Espere o retreino da palavra terminar para mudar o modo de uso.' });
    },
    audit: (mode) => void modeAudit?.record(mode),
    emitAppearance,
    quit: () => app.quit(),
    log,
  });
  // the windows first (Plan 3S-1: a recovery held by a locked file is never a dead app); in system mode the session
  // list is not available yet (no daemon): the windows open as the control connection lists them
  await ws.start(appearance.mode);
  tray = createTray(repoRoot);
  tray.start();
  if (!globalShortcut.register(MENU_SHORTCUT, openMenuFromShortcut)) log('shortcut: the Menu shortcut is taken by another app');
  if (!globalShortcut.register(HUD_SHORTCUT, () => windows?.toggleHud())) log('shortcut: the HUD shortcut is taken by another app');
  if (!globalShortcut.register(ISLAND_SHORTCUT, () => windows?.toggleIsland())) log('shortcut: the island shortcut is taken by another app');

  // Plan 3S-1: the backup service after the windows (a recovery held by a locked file — up to its 30 s retry budget — is never a dead app),
  // then the backup service, awaited BEFORE routines, voice and the daemon start: an interrupted restore (its marker in
  // backup.json) puts the aside folders back first, so nothing reads or recreates the files mid-recovery
  await bs.start().catch((err) => log('backup: start failed', { error: err instanceof Error ? err.name : 'unknown' }));
  void rs.start().catch((err) => log('routines: start failed', { error: err instanceof Error ? err.message : String(err) }));
  void vs.start().catch((err) => log('voice: start failed', { error: err instanceof Error ? err.message : String(err) }));
  void vis.start().catch((err) => log('vision: start failed', { error: err instanceof Error ? err.message : String(err) }));

  supervisor = new DaemonSupervisor({
    spawn: daemonSpawnSpec({ repoRoot, dataDir: args.dataDir, env: process.env }),
    runtimeDir,
    readyTimeoutMs: daemonReadyTimeoutMs(),
    requestShutdown: () => b.requestShutdown(),
    log,
    onEvent: (e) => {
      switch (e.type) {
        case 'ready':
          daemonInfo = e.info;
          void b.attach(e.info);
          return;
        case 'exited':
          b.detach('reconnecting', `o Jarbas parou (código ${e.code}); reiniciando…`);
          return;
        case 'restarting':
          b.setConn('reconnecting', `nova tentativa em ${Math.round(e.delayMs / 1000)} s`);
          return;
        case 'failed':
          b.detach('error', `o Jarbas não consegue iniciar: ${e.detail}`);
          return;
      }
    },
  });
  startDaemon();
}

/** First start, a retry after the supervisor gave up, or taking over after an external daemon died. */
function startDaemon(): void {
  if (!supervisor || !bridge || quitting) return;
  // Plan 3S-1: never over a missing jarbas.db after an interrupted/undone restore (the daemon would create an empty
  // one): the connection stays in error until the file is back (a retry re-checks the disk)
  if (backup && !backup.mayStartDaemon()) {
    bridge.detach('error', backup.heldDetail);
    return;
  }
  bridge.setConn('starting');
  supervisor.start().catch((err) => log('daemon start gave up', { error: err instanceof Error ? err.message : String(err) }));
}

// Plan 3E: a mode switch destroys one mode's windows before the other's exist — never a quit in between
app.on('window-all-closed', () => {
  if (!modes?.switching) app.quit();
});

app.on('before-quit', (e) => {
  // already quitting (a restore may still be finishing its swap): never re-entered, never let through early
  if (quitting) return void e.preventDefault();
  // the wake word is retraining: the user decides first (held here, quit again on "Fechar mesmo assim")
  if (guardTrainingQuit(e)) return;
  quitting = true;
  e.preventDefault();
  tray?.destroy();
  try {
    globalShortcut.unregister(MENU_SHORTCUT);
    globalShortcut.unregister(HUD_SHORTCUT);
    globalShortcut.unregister(ISLAND_SHORTCUT);
  } catch {
    /* not registered */
  }
  // Plan 3R: no routine starts or goes on while quitting (the queue dropped, the one in flight aborted)
  routines?.close();
  // the camera goes off first of all: the vision window is destroyed (the camera released) before anything else shuts down
  vision?.close();
  // Plan 3S-1: no daily backup starts while quitting, and a restore in flight finishes (swapped or put back) before
  // the daemon is stopped and the app exits — never a half swap (bounded by its retries and rollback budget)
  const restoreDone = settleWithin(backup?.close(), RESTORE_QUIT_WAIT_MS);
  // the voice closes in parallel with the daemon's shutdown (the microphone and the children go first)
  const voiceClosed = settleWithin(voice?.close(), 3000);
  const done = () => {
    void voiceClosed.finally(() => {
      localModel?.stopNow();
      killAllChildren();
      audioWin?.close();
      visionWin?.close();
      browser?.close();
      pc?.close();
      pcBar?.close();
      pcHelper?.stop();
      void remote?.close();
      void pcWinMcp?.close();
      void browserMcp?.stop();
      windows?.close();
      bridge?.close();
      app.exit(0);
    });
  };
  void restoreDone.then(() =>
    (supervisor ? supervisor.stop() : Promise.resolve()).then(done, (err) => {
      log('daemon stop failed', { error: err instanceof Error ? err.message : String(err) });
      supervisor?.killSync();
      done();
    }),
  );
});

// The voice children (whisper, piper) never outlive the app: SIGKILL, and no spawn or restart afterwards.
app.on('will-quit', () => {
  localModel?.stopNow();
  killAllChildren();
  audioWin?.close();
  visionWin?.close();
});

// A console Ctrl+C / a plain termination request runs the same graceful quit as "Sair do Jarbas"
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) process.on(sig, () => app.quit());

process.on('exit', () => {
  supervisor?.killSync();
  killAllChildren();
});

if (primary) {
  main().catch((err) => {
    log('fatal', { error: err instanceof Error ? (err.stack ?? err.message) : String(err) });
    supervisor?.killSync();
    app.exit(1);
  });
}
