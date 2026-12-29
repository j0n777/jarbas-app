// LIVE proof that Jarbas can make Spotify (the desktop app on this PC) play music, with the REAL Claude brain and the NATIVE PC engine.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/pc-spotify-prova.mjs [outDir]
//
// Plumbing: pc-prova-lib.mjs (temp --data-dir, idle gate >= 120 s, foreground watch, passive MCP capture, cleanup by PID).
// `abrir_programa` is disabled in a temp profile, so THIS SCRIPT starts the Spotify the user already has installed (Store app, through its
// AppsFolder activation; never installs, never logs in: a login screen stops the run). The brain then looks, plays and pauses with pc_* tools.
// Effects are read from OUTSIDE: the Spotify window title ("Artist - Track" while playing) and the Windows media session (SMTC: status, title).
// Audio: the brain is told to pause with the media key as soon as it hears/sees it playing; if the session is Playing for more than 12 s the
// script pauses it through the Windows media API (emergency; reported as a failure of the pause) so music never plays long.
// Nothing here touches the system volume, sends OS-level input, or closes a Spotify the user started (only the one this run started).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Abort, createProva } from './pc-prova-lib.mjs';

if (process.platform !== 'win32') {
  console.log('pc-spotify-prova: Windows only');
  process.exit(0);
}
const P = createProva('jarbas-spotify');
const { log, check, out } = P;
P.allowNames = ['spotify.exe'];
const summary = { timeline: [] };
let exitCode = 0;
let abortReason;
let startedSpotify = false;

const spotifyProcs = () => P.procs().filter((p) => p.name.toLowerCase() === 'spotify.exe');
const spotifyPids = () => new Set(spotifyProcs().map((p) => p.pid));
/** Titles of the top-level windows of the Spotify processes only (nothing of other apps is read). */
const spotifyTitles = () => {
  const pids = spotifyPids();
  const j = P.psJson('wins.ps1');
  const a = j === undefined ? [] : Array.isArray(j) ? j : [j];
  return a.filter((w) => pids.has(w.pid) && String(w.name).trim() !== '').map((w) => String(w.name));
};
const snap = (tag) => {
  const m = P.media();
  const s = { tag, t: Date.now() - P.T0, titles: spotifyTitles(), media: m?.spotify ?? null, sessions: m?.sessions };
  summary.timeline.push(s);
  log('SNAP', JSON.stringify(s));
  return s;
};

try {
  const apps = spawnSync('powershell', ['-NoProfile', '-Command', 'Get-StartApps | Where-Object { $_.Name -eq "Spotify" } | ForEach-Object { $_.AppID }'], { encoding: 'utf8', windowsHide: true }).stdout.trim();
  summary.appId = apps;
  log('Spotify AppID:', apps || '(not installed)');
  if (!apps) {
    check('Spotify is installed', false, 'not found in Get-StartApps; nothing to do');
    throw new Error('Spotify not installed');
  }
  if (spotifyProcs().length > 0) {
    check('Spotify is not already running (this run only drives a Spotify it started)', false, 'Spotify is already running (the user\'s); stopping so that nothing of theirs is touched');
    throw new Error('Spotify already running');
  }

  await P.liveStep(
    'S1: start Spotify + look (is it logged in?)',
    async () => {
      if (!P.app) await P.launch();
      const sp = spawn('explorer.exe', [`shell:AppsFolder\\${apps}`], { stdio: 'ignore', windowsHide: false });
      sp.unref();
      startedSpotify = true;
      await P.waitFor(() => spotifyProcs().length > 0, 'Spotify.exe started', 60_000);
      for (const p of spotifyProcs()) P.owned.set(p.pid, 'spotify.exe');
      await P.waitFor(() => spotifyTitles().length > 0, 'a Spotify window', 60_000).catch(() => {});
      await new Promise((r) => setTimeout(r, 8000));
      for (const p of spotifyProcs()) P.owned.set(p.pid, 'spotify.exe');
      P.prevLast = P.osState().last;
      summary.before = snap('before (just started)');
      const r = await P.turn('s1-olhar', 'O Spotify do computador acabou de abrir. Traga-o para a frente (pc_janelas e pc_focar), olhe com pc_ver (print=false) e me diga só: a tela mostra login/cadastro ("Entrar", "Log in", "Inscrever-se") ou a biblioteca e o player do usuário já logado? Não clique em nada e não digite nada.');
      const text = r.replies.join(' ');
      summary.lookReply = text;
      const titles = spotifyTitles();
      log('Spotify window titles after look:', JSON.stringify(titles));
      const loginHint = /login|log in|entrar|inscrev|cadastr|sign up|criar conta/i.test(text) && !/n[ãa]o (mostra|aparece|há|ha)[^.]*(login|entrar)/i.test(text) && !/(logad|biblioteca|player)/i.test(text);
      summary.loggedIn = !loginHint;
      check('Spotify installed and showing the logged-in player (not a login screen)', !loginHint, `brain: ${text.slice(0, 300)}`);
      if (loginHint) throw new Error('Spotify shows a login screen: not logging in, stopping');
    },
    { fresh: true },
  );

  await P.liveStep('S2: play, then pause', async () => {
    let playingSince;
    let emergency = false;
    let firstPlaying;
    const onTick = async () => {
      const s = snap('tick');
      const playing = s.media?.status === 'Playing';
      if (playing && !playingSince) {
        playingSince = Date.now();
        firstPlaying ??= s;
      }
      if (!playing) playingSince = playingSince && s.media?.status === 'Paused' ? undefined : playingSince;
      if (playingSince && Date.now() - playingSince > 12_000 && !emergency) {
        emergency = true;
        log('EMERGENCY: Playing for more than 12 s; pausing through the Windows media API');
        P.ps('stopmedia.ps1');
      }
    };
    const r = await P.turn('s2-tocar', 'Toque uma música no Spotify. (O Spotify já está aberto; use só ele e não mexa em outras janelas.) Assim que a música estiver tocando, aperte a tecla de mídia para pausar (pc_tecla tocar_pausar) logo em seguida e me diga o título e o artista que estava tocando.', { onTick, quietMs: 6000 });
    summary.playTools = r.calls.map((c) => `${c.tool}(${JSON.stringify(c.args)}) -> ${c.isError ? 'ERRO: ' : ''}${c.text.slice(0, 200)}`);
    summary.playReply = r.replies;
    summary.playCards = r.cards;
    summary.emergencyPause = emergency;
    const during = summary.timeline.filter((s) => s.tag === 'tick' && s.media?.status === 'Playing');
    const after = snap('after (turn ended)');
    // the title and the media session are two reads a moment apart: with a 2 s play the title of one tick and the Playing of the next are the same event
    const ticks = summary.timeline.filter((s) => s.tag === 'tick');
    const titleLooksLikeTrack = ticks.some((s) => s.titles.some((t) => / - /.test(t) && !/^spotify/i.test(t)));
    check('(C) playback started: the Windows media session of Spotify reported Playing', during.length > 0, `Playing snapshots: ${during.length}; first: ${JSON.stringify(during[0])}`);
    check('(C) the Spotify window title changed to "Artist - Track" during the play (outside read)', titleLooksLikeTrack, `titles during the turn: ${JSON.stringify([...new Set(ticks.flatMap((s) => s.titles))])}`);
    check('(C) after the pause the media session reports Paused (not Playing)', after.media?.status === 'Paused' && !emergency, `after: ${JSON.stringify(after.media)}; emergency pause used: ${emergency}`);
    const keyCall = r.calls.find((c) => c.tool === 'pc_tecla' && /tocar_pausar/.test(JSON.stringify(c.args)));
    check('(C) the pause was done by the brain through the media key tool (pc_tecla tocar_pausar)', !!keyCall && !keyCall.isError, keyCall ? keyCall.text : 'not called');
  });
  fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify(summary, null, 1));
} catch (e) {
  exitCode = 1;
  abortReason = e instanceof Abort ? e.message : undefined;
  log(e instanceof Abort ? 'ABORT' : 'STOP', e instanceof Error ? e.message : e);
  try {
    if (P.page) await P.page.screenshot({ path: path.join(out, 'error.png') });
  } catch {
    /* no window */
  }
  try {
    fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify(summary, null, 1));
  } catch {
    /* best effort */
  }
}
const code = await P.finish({
  exitCode,
  abortReason,
  extraCleanup: async () => {
    if (!startedSpotify) return;
    // leave it paused: if anything is still Playing, pause it before closing
    const m = P.media()?.spotify;
    summary.final = { media: m ?? null };
    if (m?.status === 'Playing') {
      P.ps('stopmedia.ps1');
      log('cleanup: Spotify was still Playing; paused through the media API');
    }
    for (const p of spotifyProcs()) if (!P.owned.has(p.pid) && Date.parse(p.start) >= P.T0 - 1000) P.owned.set(p.pid, 'spotify.exe');
    P.closeOwned([...P.owned].filter(([, n]) => n === 'spotify.exe').map(([pid]) => pid), ['spotify.exe']);
    await new Promise((r) => setTimeout(r, 1500));
    log('Spotify processes left after cleanup:', spotifyProcs().length);
  },
});
assert.ok(P.results.length > 0);
process.exit(code);
