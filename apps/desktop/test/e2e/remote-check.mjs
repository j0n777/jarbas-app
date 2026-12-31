// End-to-end check of the phone access (Menu → Capacidades → Celular) with a FAKE tailscale (JARBAS_TEST_TAILSCALE=fake,
// accepted only with a temporary data dir), a real daemon, a fake Claude and a simulated phone over HTTP (remote-phone.mjs).
// The real tailscale is never run: main swaps its program and its exec for the fake, which writes every command to
// <dataDir>/fake-tailscale.log.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/remote-check.mjs [screenshotDir]
//
// Scenario: off and port 47615 closed → the certificate-name notice → "Ligar" → QR → the phone pairs → the same number on
// both sides → "Permitir" → /api/state and the event stream → permission cards of the fake Claude approved and refused
// from the phone (destructive and unsandboxed stay on the PC) → text to a busy session refused → "Remover" cuts the
// stream → "Desligar" closes the port → "Desfazer no Tailscale" → no key, code or message text in logs or plain on disk.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';
import { toDataURL } from 'qrcode';
import { Phone } from './remote-phone.mjs';
import { seedVoiceSetupDone } from './seed-voice.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../..');
const repoRoot = path.resolve(appDir, '../..');
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-remote-shots'));
fs.mkdirSync(shots, { recursive: true });

const HOST = 'pc-de-teste.rede-teste.ts.net';
const PORT = 47615;
const PHONE_NAME = 'Celular de teste';
const SAID = 'zzFALAzz';
const TYPED = 'zzTEXTOzz';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-remote-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
const projectDir = path.join(tmp, 'proj');
fs.mkdirSync(projectDir, { recursive: true });
const hooksLog = path.join(dataDir, 'fake-agent.log.hooks');
const runtime = path.join(dataDir, 'run', 'daemon.json');
const tailscaleLog = path.join(dataDir, 'fake-tailscale.log');
/** The app's own log file: the line about the fake is written before the test can listen to stderr. */
const appLog = path.join(dataDir, 'desktop', 'logs', 'desktop.log');
const fakeInUse = () => fs.existsSync(appLog) && fs.readFileSync(appLog, 'utf8').includes('TEST ONLY: fake tailscale enabled');
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k === 'JARBAS_TEST_HUD' || !k.toUpperCase().startsWith('JARBAS_')));

const log = (...a) => console.log('[e2e]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  log(ok ? 'OK  ' : 'FAIL', name, detail);
};
async function waitFor(fn, what, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  let lastError;
  for (;;) {
    let v;
    try {
      v = await fn();
    } catch (e) {
      lastError = e;
    }
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${what}${lastError ? ` (${String(lastError.message).split('\n')[0]})` : ''}`);
    await sleep(100);
  }
}
const reached = (fn, what, timeoutMs) => waitFor(fn, what, timeoutMs).catch(() => undefined);
/** True when something accepts a TCP connection there. */
const listening = (port, host = '127.0.0.1') =>
  new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (v) => {
      socket.destroy();
      resolve(v);
    };
    socket.setTimeout(3000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
const commands = () => (fs.existsSync(tailscaleLog) ? fs.readFileSync(tailscaleLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
/** The commands that change something. */
const changes = () => commands().filter((a) => !a.includes('status')).map((a) => a.join(' '));
const answers = () => (fs.existsSync(hooksLog) ? fs.readFileSync(hooksLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const answerOf = (n) => answers().find((a) => a.n === n);
function filesUnder(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(path.join(dir, e.name)) : e.isFile() ? [path.join(dir, e.name)] : []));
}

let app;
let phone;
let stream;
let daemonPid;
let exitCode = 0;
const output = [];
try {
  // ---- off by default ----
  assert.ok(!(await listening(PORT)), `port ${PORT} is already taken by another program on this machine: free it and run again`);
  app = await electron.launch({
    executablePath: electronPath,
    args: [appDir, '--data-dir', dataDir],
    cwd: repoRoot,
    env: { ...baseEnv, JARBAS_TEST_BRAIN: 'scripted', JARBAS_TEST_VOICE: 'fake', JARBAS_TEST_AGENTS: 'fake', JARBAS_TEST_TAILSCALE: 'fake' },
  });
  for (const s of [app.process().stdout, app.process().stderr]) s?.on('data', (d) => output.push(String(d)));
  /** By its page, not `firstWindow()`: the HUD or the audio window may come first. */
  const page = await waitFor(() => app.windows().find((w) => w.url().split('?')[0].endsWith('index.html')), 'the canvas window', 90_000);
  const connected = async () => {
    await page.waitForSelector('.jc-canvas', { timeout: 60_000 });
    await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 90_000 });
  };
  await connected();
  daemonPid = JSON.parse(fs.readFileSync(runtime, 'utf8')).pid;
  const resize = (width, height) =>
    app.evaluate(({ BrowserWindow }, s) => {
      for (const w of BrowserWindow.getAllWindows()) if (w.isVisible()) w.setContentSize(s.width, s.height);
    }, { width, height });
  await resize(1400, 850);
  check('the app runs with the fake tailscale', fakeInUse());
  // without the fake nothing below may run: "Ligar" would reach the real program
  assert.ok(fakeInUse(), 'the fake tailscale is not in use: stopping before any click');
  check(`off by default: nothing listens on ${PORT}`, !(await listening(PORT)));

  const request = (req) =>
    page.evaluate(
      (r) =>
        new Promise((resolve) => {
          const id = `e2e:${Math.random().toString(36).slice(2)}`;
          const timer = setTimeout(() => resolve({ ok: false, error: 'e2e_timeout' }), 15_000);
          const off = window.jarbas.on((m) => {
            if (m.type === 'response' && m.id === id) {
              clearTimeout(timer);
              off();
              resolve(m);
            }
          });
          window.jarbas.send({ type: 'request', id, req: r });
        }),
      req,
    );

  // a project (the native picker is stubbed in main) with a fake Claude session in it
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, projectDir);
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        const off = window.jarbas.on((m) => {
          if (m.type === 'response' && m.id === 'e2e:pick') {
            off();
            resolve(m);
          }
        });
        window.jarbas.send({ type: 'pick-folder', id: 'e2e:pick' });
      }),
  );
  await request({ type: 'register_project', root: projectDir, name: 'e2e' });
  const spawned = await request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'claude', projectRoot: projectDir, title: 'sessão fake' } });
  const sessionId = spawned.result?.id;
  check('(setup) a fake Claude session is running', !!sessionId, JSON.stringify(spawned).slice(0, 160));
  await page.reload();
  await connected();
  await waitFor(async () => (await page.locator('.jw-badge', { hasText: 'rodando' }).count()) >= 1, 'session running');

  const dialog = page.locator('[role="dialog"][aria-modal="true"]');
  const button = (name) => dialog.getByRole('button', { name, exact: true });
  const dialogText = () => dialog.innerText();
  /** The same moment at the normal size and in a narrow window. */
  const shot = async (name) => {
    await sleep(600); // the window's opening animation
    await page.screenshot({ path: path.join(shots, `${name}.png`) });
    await resize(480, 800);
    await sleep(700);
    await page.screenshot({ path: path.join(shots, `${name}-narrow.png`) });
    const cut = await dialog.evaluate((d) => {
      const wide = [...d.querySelectorAll('*')].filter((e) => e.getBoundingClientRect().right > d.getBoundingClientRect().right + 1);
      const box = d.getBoundingClientRect();
      return { left: box.left, right: box.right, window: window.innerWidth, wide: wide.length };
    });
    check(`narrow window: nothing of the dialog sticks out (${name})`, cut.left >= 0 && cut.right <= cut.window && cut.wide === 0, JSON.stringify(cut));
    await resize(1400, 850);
    await sleep(500);
  };

  // ---- Menu → Celular, still off ----
  await page.locator('[data-ui="island"]').hover();
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Celular', exact: true }).click();
  await dialog.waitFor();
  await waitFor(async () => (await button('Ligar').isEnabled()) === true, 'the Ligar button');
  const before = await dialogText();
  check('Menu → Celular opens, off', (await dialog.locator('h2').first().innerText()) === 'Celular' && (await button('Desligar acesso remoto').count()) === 0);
  check('before "Ligar" it shows the certificate-name notice and the exact command', before.includes('registro público de certificados') && before.includes(`tailscale serve --bg --https=443 http://127.0.0.1:${PORT}`), before.replace(/\n/g, ' | ').slice(0, 300));
  check('…and nothing was changed nor opened yet', changes().length === 0 && !(await listening(PORT)), changes().join('; '));
  await shot('remote-1-off');

  // ---- "Ligar" ----
  await button('Ligar').click();
  await waitFor(async () => (await dialogText()).includes(`https://${HOST}`), 'on');
  check('"Ligar" ran exactly the command shown, once', changes().join('; ') === `serve --bg --https=443 http://127.0.0.1:${PORT}`, changes().join('; '));
  check(`the gateway listens on 127.0.0.1:${PORT}`, await listening(PORT));
  const lan = Object.values(os.networkInterfaces()).flat().filter((a) => a && a.family === 'IPv4' && !a.internal).map((a) => a.address);
  const reachable = (await Promise.all(lan.map((a) => listening(PORT, a)))).filter(Boolean).length;
  check('…and on no other address of this machine', reachable === 0, `${lan.length} addresses tried`);
  phone = new Phone(PORT, HOST);
  const home = await phone.get('/');
  check('the phone app is served', home.status === 200 && /<title>/.test(home.text), `${home.status} ${home.text.slice(0, 80)}`);
  check('a phone nobody paired gets no state', (await phone.get('/api/state')).json?.error === 'not_paired');

  // ---- pairing ----
  await button('Parear um celular').click();
  const qr = dialog.getByRole('img', { name: 'Código QR para parear o celular' });
  await qr.waitFor();
  const link = await app.evaluate(() => globalThis.__jarbasRemoteQr);
  const code = new RegExp(`^https://${HOST.replaceAll('.', '\\.')}/#p=([A-Za-z0-9_-]{22})$`).exec(link ?? '')?.[1];
  check('the QR is on screen, with a 128-bit code in the fragment', !!code && (await qr.getAttribute('src')) === (await toDataURL(link, { errorCorrectionLevel: 'M', margin: 2, width: 512 })));
  check('…and its countdown', /expira em (2:00|[01]:\d\d)/.test(await dialogText()));
  await shot('remote-2-on-qr');
  const start = await phone.post('/api/pair/start', { code, name: PHONE_NAME });
  check('the phone claims the code', start.status === 200, start.text.slice(0, 120));
  const again = await new Phone(PORT, HOST).post('/api/pair/start', { code, name: 'outro' });
  check('…which works once', again.status !== 200, `${again.status} ${again.text}`);
  const finish = await phone.post('/api/pair/finish', { response: phone.attestation(start.json.options.challenge) });
  const number = finish.json?.check;
  check('the phone registers its passkey and gets a check number', /^\d{6}$/.test(number ?? ''), finish.text);
  await waitFor(async () => (await button('Permitir').count()) === 1, 'the Permitir button');
  const asking = await dialogText();
  check('the PC shows the same number and the phone name', asking.includes(number) && asking.includes(PHONE_NAME), asking.replace(/\n/g, ' | ').slice(0, 260));
  check('before "Permitir" the phone cannot get in', (await phone.login()).status !== 200 && (await phone.get('/api/state')).status === 401);
  await shot('remote-3-waiting');
  await button('Permitir').click();
  await waitFor(async () => (await button(`Remover ${PHONE_NAME}`).count()) === 1, 'the phone listed');
  check('"Permitir" lists the phone', (await dialogText()).includes(PHONE_NAME));
  check('the phone sees "approved"', (await phone.get('/api/pair/status')).json?.status === 'approved');
  await shot('remote-4-listed');

  // ---- the phone signs in and reads ----
  const login = await phone.login();
  check('the phone signs in with the passkey', login.status === 200, login.text);
  const state = await phone.get('/api/state');
  check('/api/state arrives: the PC, the daemon up and the fake session', state.status === 200 && state.json.pc.daemon === true && state.json.sessions.some((s) => s.id === sessionId && s.agent === 'claude'), state.text.slice(0, 200));
  stream = phone.events();
  await waitFor(() => stream.state, 'the first state event');
  check('the event stream delivers the state', stream.status === 200 && stream.state.sessions.length >= 1);

  // ---- permission cards ----
  let asked = 0;
  const ask = async (tool, command) => {
    const r = await request({ type: 'send_keys', sessionId, data: `hook ${tool} ${command}\r` });
    assert.ok(r.ok, `send_keys: ${JSON.stringify(r)}`);
    return ++asked;
  };
  const cardWith = (command) => waitFor(() => stream.state.cards.find((c) => c.body.includes(command)), `the card of "${command}" on the phone`);
  const gone = (id) => waitFor(() => !stream.state.cards.some((c) => c.id === id), 'the card leaving the phone');

  const nBuild = await ask('Bash', 'pnpm build');
  const build = await cardWith('pnpm build');
  const nLint = await ask('Bash', 'pnpm lint');
  const lint = await cardWith('pnpm lint');
  check('real permission cards of the fake Claude reach the phone, approvable, with the command', build.canApprove && lint.canApprove && build.kind === 'permission' && !build.risk, JSON.stringify([build.body, lint.body]));
  await shot('remote-5-cards-on-pc');
  const noAssertion = await phone.post('/api/card/approve/finish', { id: lint.id, kind: 'permission' });
  check('no approval without a fresh assertion', noAssertion.status !== 200 && answers().length === 0, noAssertion.text);
  const approved = await phone.approve(lint.id);
  check('approving with an assertion is accepted', approved.status === 200, approved.text);
  await reached(() => answerOf(nLint), 'the hook answered');
  await sleep(1500);
  check('…and releases exactly that command; the other keeps waiting', answerOf(nLint)?.decision === 'allow' && answers().length === 1, JSON.stringify(answers()));
  const replay = await phone.post('/api/card/approve/finish', { id: build.id, kind: 'permission', assertion: phone.lastAssertion });
  check('that assertion approves nothing else', replay.status !== 200 && answers().length === 1, replay.text);
  const denied = await phone.post('/api/card/deny', { id: build.id, kind: 'permission' });
  await reached(() => answerOf(nBuild), 'the hook answered');
  check('the phone refuses the other one', denied.status === 200 && answerOf(nBuild)?.decision === 'deny', JSON.stringify(answerOf(nBuild)));
  await gone(build.id);

  const nRm = await ask('Bash', 'rm -rf zz-build');
  const rm = await cardWith('rm -rf zz-build');
  const rmTry = await phone.approve(rm.id);
  check('a destructive command: pc_only on the phone', rm.risk && !rm.canApprove && rmTry.status === 403 && rmTry.json?.error === 'pc_only', `${rmTry.status} ${rmTry.text}`);
  await sleep(1000);
  check('…still waiting', !answerOf(nRm));
  await phone.post('/api/card/deny', { id: rm.id, kind: 'permission' });
  await reached(() => answerOf(nRm), 'the hook answered');
  check('…and it can be refused', answerOf(nRm)?.decision === 'deny', JSON.stringify(answerOf(nRm)));
  await gone(rm.id);

  const nPlain = await ask('Bash', 'pnpm audit');
  const plain = await cardWith('pnpm audit');
  const plainOk = plain.canApprove;
  await phone.post('/api/card/deny', { id: plain.id, kind: 'permission' });
  await reached(() => answerOf(nPlain), 'the hook answered');
  await gone(plain.id);
  const nBare = await ask('BashUnsandboxed', 'pnpm audit');
  const bare = await cardWith('pnpm audit');
  const bareTry = await phone.approve(bare.id);
  check('the same command with dangerouslyDisableSandbox: pc_only (without the flag it was approvable)', plainOk && !bare.canApprove && !bare.risk && bareTry.status === 403 && bareTry.json?.error === 'pc_only', `${plainOk} ${bare.canApprove} ${bareTry.status} ${bareTry.text}`);
  await phone.post('/api/card/deny', { id: bare.id, kind: 'permission' });
  await reached(() => answerOf(nBare), 'the hook answered');
  check('…refused from the phone', answerOf(nBare)?.decision === 'deny');
  await gone(bare.id);

  // ---- text ----
  const typed = await phone.post('/api/session/send', { id: sessionId, text: `${TYPED} faça isto` });
  check('text to a session that has not finished a turn is refused, with the reason', typed.status === 403 && typed.json?.error === 'pc_only' && /sessão/.test(typed.json?.message ?? ''), `${typed.status} ${typed.text}`);
  const said = await phone.post('/api/say', { text: `${SAID} como estão as sessões?` });
  check('the phone can talk to the Jarbas', said.status === 200, said.text);
  await reached(() => stream.state.chat.some((m) => m.text.includes(SAID)), 'the message in the chat');
  check('…and sees it in the conversation', stream.state.chat.some((m) => m.text.includes(SAID)));

  // ---- "Remover" ----
  const events = stream.count;
  const t0 = Date.now();
  await button(`Remover ${PHONE_NAME}`).click();
  await reached(() => stream.ended, 'the stream ends', 5000);
  check('"Remover" cuts the open event stream at once', stream.ended && Date.now() - t0 < 2000, `${Date.now() - t0} ms, ${events} events before`);
  const after = await phone.get('/api/state');
  const relogin = await phone.login();
  check('…and the phone is out: no state, no new login', after.status === 401 && relogin.status !== 200, `${after.status} ${relogin.status} ${relogin.text}`);

  // ---- "Desligar" ----
  await button('Desligar acesso remoto').click();
  await waitFor(async () => (await button('Ligar').count()) === 1, 'off');
  await reached(async () => !(await listening(PORT)), 'port closed', 10_000);
  check('"Desligar" closes the port', !(await listening(PORT)));
  check('…and offers to take the address off Tailscale, without doing it by itself', (await button('Desfazer no Tailscale').count()) === 1 && changes().length === 1, changes().join('; '));
  await shot('remote-6-off-undo');
  await button('Desfazer no Tailscale').click();
  await reached(async () => (await button('Desfazer no Tailscale').count()) === 0, 'undone');
  check('"Desfazer no Tailscale" withdraws the serve entry', changes().join('; ') === `serve --bg --https=443 http://127.0.0.1:${PORT}; serve --https=443 off`, changes().join('; '));
  await button('Fechar').click();

  // ---- nothing secret in the logs or plain on disk ----
  await app.close();
  app = undefined;
  await reached(() => !fs.existsSync(runtime), 'daemon exit', 15_000);
  const credential = [phone.credentialId.toString('base64url'), phone.credentialId.toString('base64')];
  const secrets = [code, ...phone.secrets, ...credential];
  const files = filesUnder(tmp);
  // stderr and every log file (desktop.log, the daemon's)
  const logFiles = files.filter((f) => f.endsWith('.log'));
  const logs = output.join('') + logFiles.map((f) => fs.readFileSync(f, 'utf8')).join('');
  const inLogs = [...secrets, SAID, TYPED, 'pnpm build', 'pnpm lint', PHONE_NAME].filter((s) => logs.includes(s));
  check('the app logs hold no code, cookie, key, phone name or message text', phone.secrets.length >= 2 && logFiles.includes(appLog) && inLogs.length === 0, `${logs.length} bytes in stderr and ${logFiles.length} log files; found: ${inLogs.join(', ')}`);
  const holding = (text) => files.filter((f) => fs.readFileSync(f).includes(text)).map((f) => path.relative(tmp, f).replaceAll('\\', '/'));
  const onDisk = secrets.flatMap(holding);
  check('no pairing code, session cookie or passkey id in any file', onDisk.length === 0, `${files.length} files; ${onDisk.join(', ')}`);
  const stored = fs.readFileSync(path.join(dataDir, 'desktop', 'remote.json'), 'utf8');
  const plainStored = Buffer.from(stored, 'base64').toString('latin1');
  check('remote.json is encrypted', stored.length > 0 && ![PHONE_NAME, 'vapid', 'privateKey', HOST].some((s) => stored.includes(s) || plainStored.includes(s)));
  check('the refused text is stored nowhere', holding(TYPED).length === 0, holding(TYPED).join(', '));
  const conversation = holding(SAID);
  check("what was said is only in the daemon's own database (the conversation)", conversation.length > 0 && conversation.every((f) => /^data\/jarbas\.db(-wal)?$/.test(f)), conversation.join(', '));
  const db = new DatabaseSync(path.join(dataDir, 'jarbas.db'), { readOnly: true });
  const audit = db.prepare('SELECT action, detail FROM audit ORDER BY id').all();
  db.close();
  const auditText = JSON.stringify(audit);
  const phoneRows = audit.filter((r) => r.action.startsWith('remote_'));
  check('the daemon audited the phone by codes, with no text', phoneRows.length > 0 && ![SAID, TYPED, 'pnpm', 'zz-build', code].some((s) => auditText.includes(s)), [...new Set(phoneRows.map((r) => r.action))].join(','));
  check('the real tailscale was never called: every command went to the fake', commands().length > 0 && fakeInUse(), `${commands().length} commands`);
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
  log('app output (tail)', output.join('').slice(-3000));
  try {
    const page = app?.windows().find((w) => w.url().includes('index.html'));
    await page?.screenshot({ path: path.join(shots, 'remote-error.png') });
  } catch {
    /* the app may be gone */
  }
} finally {
  stream?.close();
  await app?.close().catch(() => {});
  const alive = (p) => {
    if (!p) return false;
    try {
      process.kill(p, 0);
      return true;
    } catch {
      return false;
    }
  };
  const down = await reached(() => !alive(daemonPid), 'daemon exits with the app', 20_000);
  check('the daemon exited with the app', !!down, String(daemonPid ?? ''));
}
const failed = results.filter((r) => !r.ok);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}; screenshots in ${shots}`);
try {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
} catch (e) {
  log('could not remove the temp dir', tmp, e instanceof Error ? e.message : e);
}
process.exit(failed.length > 0 || exitCode ? 1 : 0);
