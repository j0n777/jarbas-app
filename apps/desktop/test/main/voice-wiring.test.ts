import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { IpcMainEvent } from 'electron';
import { describe, expect, it } from 'vitest';
import { AUTOPLAY_POLICY_SWITCH, installVoiceTestHook, isAllowedFrameUrl, routeAudioMessage, settleWithin } from '../../src/main/voice/wiring';
import type { AudioToMain } from '../../src/shared/audio-ipc';

const here = path.dirname(fileURLToPath(import.meta.url));
const indexSrc = fs.readFileSync(path.join(here, '../../src/main/index.ts'), 'utf8');

describe('audio IPC routing (only the hidden window, strict schema)', () => {
  const ev = (tag: string) => ({ tag }) as unknown as IpcMainEvent;
  const route = (raw: unknown, sender = 'audio') => {
    const got: AudioToMain[] = [];
    const logs: string[] = [];
    const ok = routeAudioMessage(ev(sender), raw, { isAudioSender: (e) => (e as unknown as { tag: string }).tag === 'audio', onAudio: (m) => got.push(m), log: (m) => logs.push(m) });
    return { ok, got, logs };
  };

  it('delivers a valid message from the audio window', () => {
    expect(route({ type: 'wake', by: 'clap', peakDb: -8, outputDb: -120 })).toMatchObject({ ok: true, got: [{ type: 'wake', by: 'clap', peakDb: -8, outputDb: -120 }] });
    expect(route({ type: 'pcm', samples: new Int16Array(512), prob: 0.5 }).ok).toBe(true);
  });

  it('ignores any other sender (the main renderer included), even with a valid message', () => {
    const r = route({ type: 'wake', by: 'clap', peakDb: -8, outputDb: -120 }, 'main');
    expect(r).toMatchObject({ ok: false, got: [] });
    expect(r.logs).toEqual(['ipc: audio message from an unexpected sender ignored']);
  });

  it('ignores malformed messages: PCM of the wrong size, extra keys, main-only types', () => {
    expect(route({ type: 'pcm', samples: new Int16Array(16_000), prob: 0.5 }).ok).toBe(false);
    expect(route({ type: 'pcm', samples: [1, 2, 3], prob: 0.5 }).ok).toBe(false);
    expect(route({ type: 'wake', by: 'clap', peakDb: -8, outputDb: -120, text: 'x' }).ok).toBe(false);
    expect(route({ type: 'inject', samples: new Float32Array(10) }).ok).toBe(false);
    expect(route({ type: 'config', capture: true }).ok).toBe(false);
  });
});

describe('frame navigation allowlist', () => {
  it('our three pages only', () => {
    const page = (p: string) => pathToFileURL(path.resolve('/app/out/renderer', p)).href;
    const pages = [page('index.html'), page('crash.html'), page('audio.html')];
    expect(isAllowedFrameUrl(page('audio.html'), pages)).toBe(true);
    expect(isAllowedFrameUrl(page('index.html'), pages)).toBe(true);
    expect(isAllowedFrameUrl(page('other.html'), pages)).toBe(false);
    expect(isAllowedFrameUrl('https://evil.example/audio.html', pages)).toBe(false);
  });
});

describe('settleWithin (quit path)', () => {
  it('resolves when the promise settles, or at the deadline, never rejects', async () => {
    await settleWithin(Promise.reject(new Error('x')), 5000);
    const started = Date.now();
    await settleWithin(new Promise(() => {}), 50);
    expect(Date.now() - started).toBeLessThan(2000);
    await settleWithin(undefined, 5000);
  });
});

describe('the e2e test hook', () => {
  it('only under the fake-voice gate', () => {
    const target: Record<string, unknown> = {};
    const hook = { inject: () => {}, state: () => undefined };
    expect(installVoiceTestHook(false, hook, target)).toBe(false);
    expect('__jarbasVoiceTest' in target).toBe(false);
    expect(installVoiceTestHook(true, hook, target)).toBe(true);
    expect(target.__jarbasVoiceTest).toBe(hook);
  });
});

describe('index.ts wiring (source mirror: main cannot be loaded outside Electron)', () => {
  it('the autoplay switch is set app-wide', () => {
    expect(AUTOPLAY_POLICY_SWITCH).toEqual(['autoplay-policy', 'no-user-gesture-required']);
    expect(indexSrc).toContain('app.commandLine.appendSwitch(...AUTOPLAY_POLICY_SWITCH);');
  });

  it('the audio page is an allowed frame URL; audio IPC goes through routeAudioMessage with isAudioSender', () => {
    expect(indexSrc).toContain("const pages = contents.id === audioWin?.webContentsId ? [audioUrl] : contents.id === visionWin?.webContentsId ? [visionUrl] : (windows?.pagesFor(contents.id) ?? []);");
    expect(indexSrc).toContain('if (!isAllowedFrameUrl(e.url, pages)) e.preventDefault();');
    expect(indexSrc).toMatch(/ipcMain\.on\(IPC_AUDIO_TO_MAIN, \(event, raw\) =>\s*routeAudioMessage\(event, raw, \{ isAudioSender: \(e\) => aw\.isAudioSender\(e\)/);
  });

  it('fake engines and the inject hook only under the gate; children killed on will-quit and exit', () => {
    expect(indexSrc).toContain('isFakeVoiceAllowed(process.env, runtimeDir)');
    expect(indexSrc).toMatch(/fakeVoice \? \{ fakeEngines: fakeEngineSet\(/);
    expect(indexSrc).toContain('installVoiceTestHook(fakeVoice,');
    expect(indexSrc).toMatch(/app\.on\('will-quit', \(\) => \{[^}]*killAllChildren\(\)/);
    expect(indexSrc).toMatch(/process\.on\('exit', \(\) => \{[^}]*killAllChildren\(\)/);
  });

  it('quit guard: a quit or a window close while the wake word retrains asks first (default: keep training)', () => {
    const quit = indexSrc.slice(indexSrc.indexOf("app.on('before-quit'"), indexSrc.indexOf("app.on('will-quit'"));
    // held before anything closes (routines, backup, voice, daemon)
    expect(quit.indexOf('if (guardTrainingQuit(e)) return;')).toBeGreaterThan(-1);
    expect(quit.indexOf('if (guardTrainingQuit(e)) return;')).toBeLessThan(quit.indexOf('quitting = true;'));
    expect(indexSrc).toContain('onCanvasClose: (e) => void guardTrainingQuit(e)');
    const guard = indexSrc.slice(indexSrc.indexOf('function guardTrainingQuit('), indexSrc.indexOf('function onLoaded('));
    expect(guard).toContain('if (quitting || trainingQuitConfirmed || !voice?.training) return false;');
    expect(guard).toContain("buttons: ['Continuar treinando', 'Fechar mesmo assim'],");
    expect(guard).toContain('defaultId: 0,');
    expect(guard).toContain('cancelId: 0,');
    expect(guard).toMatch(/if \(r\.response !== 1\) return;\s*trainingQuitConfirmed = true;\s*app\.quit\(\);/);
    expect(indexSrc).toContain(
      "'O retreino da palavra está em andamento. Fechar agora perde o treino (as gravações ficam salvas). Fechar mesmo assim?'",
    );
  });

  it('quit: the voice closes in parallel with the daemon stop; children killed and the window closed before app.exit', () => {
    const quit = indexSrc.slice(indexSrc.indexOf("app.on('before-quit'"), indexSrc.indexOf("app.on('will-quit'"));
    expect(quit.indexOf('settleWithin(voice?.close()')).toBeGreaterThan(-1);
    expect(quit.indexOf('settleWithin(voice?.close()')).toBeLessThan(quit.indexOf('supervisor.stop()'));
    const done = quit.slice(quit.indexOf('const done'));
    expect(done.indexOf('killAllChildren();')).toBeLessThan(done.indexOf('app.exit(0)'));
    expect(done.indexOf('audioWin?.close();')).toBeLessThan(done.indexOf('app.exit(0)'));
  });

  it('the bridge hands voice messages and the control-open edge to the service', () => {
    expect(indexSrc).toContain('onVoice: (m) => voice?.onRenderer(m)');
    expect(indexSrc).toMatch(/onControlOpen: \(\) => \{\s*voice\?\.onDaemonConnected\(\);\s*vision\?\.onDaemonConnected\(\);\s*routines\?\.onDaemonConnected\(\);\s*backup\?\.onDaemonConnected\(\);\s*remote\?\.onDaemonConnected\(\);\s*chatExport\?\.onDaemonConnected\(\);/);
    expect(indexSrc).toMatch(/onControlClosed: \(\) => \{\s*voice\?\.onDaemonDisconnected\(\);\s*routines\?\.onDaemonDisconnected\(\);\s*vision\?\.onDaemonDisconnected\(\);\s*backup\?\.onDaemonDisconnected\(\);\s*remote\?\.onDaemonDisconnected\(\);\s*\}/);
    expect(indexSrc).toContain('voice?.onPush(m)');
  });

  it('Plan 3R: routines wired through the bridge (main frame filter) and the voice; resent on reload; closed first on quit', () => {
    expect(indexSrc).toContain('onRoutines: (m) => routines?.onRenderer(m)');
    // the only path renderer → main: the main window's own main frame, then Bridge.handleRenderer (strict schemas)
    expect(indexSrc).toMatch(/windows\.identify\(event\.sender\.id, frame\.url, frame === event\.sender\.mainFrame\)[\s\S]*?b\.handleRenderer\(tagRequest\(parsed\.data, event\.sender\.id, windows\.generation\(event\.sender\.id\)\)\);/);
    expect(indexSrc).toMatch(/function onLoaded\([\s\S]*?routines\?\.resend\(\);/);
    expect(indexSrc).toMatch(/routines: \{\s*phrase: \(text\) => routines\?\.phrase\(text\) \?\? false,\s*claps3: \(\) => routines\?\.claps3\(\) \?\? false,\s*stop: \(\) => routines\?\.stopFromVoice\(\),\s*musicOn: \(\) => music\.playing,\s*\}/);
    expect(indexSrc).toMatch(/onStateEmitted: \(\) => \{\s*routines\?\.onVoiceEmitted\(\);\s*tray\?\.refresh\(\);\s*\},/);
    expect(indexSrc).toContain('setAutonomy: (level) => b.setAutonomyLevel(level)');
    expect(indexSrc).toContain('speak: (text) => vs.speakRoutine(text)');
    expect(indexSrc).toContain('setClaps3: (on) => vs.setClaps3(on)');
    expect(indexSrc).not.toMatch(/acknowledgeRisk/);
    const quit = indexSrc.slice(indexSrc.indexOf("app.on('before-quit'"), indexSrc.indexOf("app.on('will-quit'"));
    expect(quit.indexOf('routines?.close();')).toBeGreaterThan(-1);
    expect(quit.indexOf('routines?.close();')).toBeLessThan(quit.indexOf('settleWithin(voice?.close()'));
  });

  it('Plan 3S-2: the chat export wired through the bridge, resent on reload; the file from main\'s native picker only', () => {
    expect(indexSrc).toContain("onExternal: (m) => (m.type === 'chat_export_pick' ? chatExport?.onRenderer(m) : externalLinks?.onRenderer(m))");
    // copy / open: Electron's clipboard and shell, the open limited to the imported export's conversations
    expect(indexSrc).toMatch(/externalLinks = new ExternalLinks\(\{[\s\S]*?writeClipboard: \(text\) => clipboard\.writeText\(text\),[\s\S]*?openExternal: \(url\) => shell\.openExternal\(url\),[\s\S]*?knownChat: \(id\) => ce\.hasConversation\(id\)/);
    // the only other one: a routine's site (Modo Jarvis), https only, checked again right before it opens
    expect(indexSrc).toContain("openSite: (url) => (isRoutineSite(url) ? shell.openExternal(url) : Promise.reject(new Error('refused')))");
    expect(indexSrc.match(/shell\.openExternal\(/g)).toHaveLength(2);
    expect(indexSrc).toMatch(/function onLoaded\([\s\S]*?chatExport\?\.resend\(\);/);
    expect(indexSrc).toContain('registerChatExport: (replace, conversations) => b.registerChatExport(replace, conversations)');
    expect(indexSrc).toMatch(/chatExport = new ChatExportService\(\{[\s\S]*?pickFile: async \(\) => \{[\s\S]*?dialog\.showOpenDialog/);
  });

  it('Plan 3S-1: backup wired through the bridge (main frame filter only), resent on reload, closed on quit; restore only with our daemon', () => {
    expect(indexSrc).toContain('onBackup: (m) => backup?.onRenderer(m)');
    expect(indexSrc).toMatch(/function onLoaded\([\s\S]*?backup\?\.resend\(\);/);
    // the daemon calls go through main's own control client only
    expect(indexSrc).toContain('snapshotDb: () => b.snapshotDb()');
    expect(indexSrc).toContain('auditEvent: (event, detail) => b.auditEvent(event, detail)');
    expect(indexSrc).toContain("detach: (detail) => b.detach('reconnecting', detail)");
    expect(indexSrc).toContain('isOwn: () => daemonInfo?.external === false');
    expect(indexSrc).toMatch(/case 'ready':\s*daemonInfo = e\.info;\s*void b\.attach\(e\.info\);/);
    // folders from the native dialog only; the repo, the data dir and the profile refused
    expect(indexSrc).toContain('forbidden: [repoRoot, runtimeDir, app.getPath(\'userData\')]');
    expect(indexSrc).toMatch(/pickFolder: async \(\{ title, defaultPath \}\) => \{[\s\S]*?dialog\.showOpenDialog/);
    // voice and routines let go before the swap and come back after it (or after a failure)
    expect(indexSrc).toMatch(/pause: async \(\) => \{\s*if \(!\(await vs\.suspendForRestore\(\)\)\) return false;[\s\S]*?b\.holdLayoutSaves\(true\);\s*await rs\.suspend\(\);/);
    expect(indexSrc).toContain('await vs.reloadPrefs()');
    expect(indexSrc).toContain('await rs.reload()');
    expect(indexSrc).toContain('windows?.reloadPages()');
    // the clips' home is shared by the voice and the backup (the test gate applies to both)
    expect(indexSrc).toContain('const homeDir = fakeVoice ? testHomeIfAllowed(process.env, runtimeDir) : os.homedir();');
    expect(indexSrc).toContain('const recordingsDir = homeDir !== undefined ? recordingsRoot(homeDir) : undefined;');
    expect(indexSrc).toContain('...(recordingsDir !== undefined ? { recordingsDir } : {}),');
    // the recordings root is never a backup destination/source either
    expect(indexSrc).toContain("forbidden: [repoRoot, runtimeDir, app.getPath('userData'), ...(recordingsDir !== undefined ? [recordingsDir] : [])],");
    expect(indexSrc).toContain('listSessions: () => b.listSessions(),');
    // an interrupted restore is recovered BEFORE routines, voice and the daemon start; never a daemon over a missing db
    const awaitStart = indexSrc.indexOf('await bs.start()');
    expect(awaitStart).toBeGreaterThan(0);
    expect(awaitStart).toBeLessThan(indexSrc.indexOf('void rs.start()'));
    expect(awaitStart).toBeLessThan(indexSrc.indexOf('void vs.start()'));
    expect(awaitStart).toBeLessThan(indexSrc.lastIndexOf('startDaemon();'));
    // …but after the window exists (a recovery held by a locked file never looks like a dead app)
    expect(indexSrc.indexOf('await ws.start(appearance.mode);')).toBeLessThan(awaitStart);
    expect(indexSrc).toContain("fail: (detail) => b.detach('error', detail),");
    expect(indexSrc).toMatch(/function startDaemon\(\): void \{\s*if \(!supervisor \|\| !bridge \|\| quitting\) return;[\s\S]*?if \(backup && !backup\.mayStartDaemon\(\)\) \{\s*bridge\.detach\('error', backup\.heldDetail\);\s*return;\s*\}\s*bridge\.setConn\('starting'\);/);
    const quit = indexSrc.slice(indexSrc.indexOf("app.on('before-quit'"), indexSrc.indexOf("app.on('will-quit'"));
    // a restore in flight finishes before the daemon is stopped and the app exits; a second quit is held, not let through
    expect(quit).toContain('if (quitting) return void e.preventDefault();');
    expect(quit).toContain('const restoreDone = settleWithin(backup?.close(), RESTORE_QUIT_WAIT_MS);');
    expect(quit.indexOf('settleWithin(backup?.close()')).toBeLessThan(quit.indexOf('supervisor.stop()'));
    expect(quit).toMatch(/void restoreDone\.then\(\(\) =>\s*\(supervisor \? supervisor\.stop\(\)/);
    expect(indexSrc).toContain('const RESTORE_QUIT_WAIT_MS = 120_000;');
    // the supervisor's stop is verified (a live daemon → stop_failed before any file moves)
    expect(indexSrc).toContain('stop: () => verifiedStop(supervisor, () => daemonInfo)()');
    // the page's layout saves are held around the swap and released by the reloaded page (or by resume)
    expect(indexSrc).toMatch(/pause: async \(\) => \{[\s\S]*?b\.holdLayoutSaves\(true\);[\s\S]*?\}/);
    expect(indexSrc).toMatch(/resume: async \(\) => \{\s*b\.holdLayoutSaves\(false\);/);
    expect(indexSrc).toMatch(/function onLoaded\([\s\S]*?releaseLayoutAfterRestore\(\);/);
    expect(indexSrc).toMatch(/function releaseLayoutAfterRestore\(\): void \{\s*if \(!releaseLayoutOnLoad\) return;\s*releaseLayoutOnLoad = false;\s*bridge\?\.holdLayoutSaves\(false\);/);
  });
});
