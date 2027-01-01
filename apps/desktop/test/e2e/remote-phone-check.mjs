// End-to-end check of the phone app itself: the installed Chrome, phone-sized, with a temporary profile and a virtual
// passkey, loads the PWA from the running app's gateway through a throwaway HTTPS front (https-front.mjs). FAKE tailscale
// (JARBAS_TEST_TAILSCALE=fake), real daemon, a fake agent asking for real permission cards. Nothing on the machine
// changes: the certificate and the host name exist only inside that browser. Skips when Chrome is not installed.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/remote-phone-check.mjs [screenshotDir] [--record dir]
//
// --record slows the steps down and saves frames of both screens with captions (a demo video is made from them).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';
import { _electron as electron, chromium } from 'playwright-core';
import { httpsFront } from './https-front.mjs';
import { seedVoiceSetupDone } from './seed-voice.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../..');
const repoRoot = path.resolve(appDir, '../..');
const args = process.argv.slice(2);
const recordAt = args.indexOf('--record');
const recordDir = recordAt < 0 ? undefined : path.resolve(args.splice(recordAt, 2)[1]);
const shots = path.resolve(args[0] ?? path.join(os.tmpdir(), 'jarbas-remote-phone-shots'));
fs.mkdirSync(shots, { recursive: true });
if (recordDir) fs.mkdirSync(recordDir, { recursive: true });

const HOST = 'escritorio.minha-rede.ts.net';
const PORT = 47615;
const SESSION = 'Cálculo do frete';
const PHONE = { width: 390, height: 844 };

const log = (...a) => console.log('[e2e]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** A pause only a person watching needs. */
const hold = (ms) => (recordDir ? sleep(ms) : Promise.resolve());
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
const listening = (port) =>
  new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    const done = (v) => {
      socket.destroy();
      resolve(v);
    };
    socket.setTimeout(3000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-phone-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
fs.writeFileSync(path.join(dataDir, 'fake-agent.log.demo'), '');
// outside the user's folder: the PC screen shows this path, and it ends up in the video
const demoRoot = fs.mkdtempSync(path.join(process.env.PUBLIC ?? os.tmpdir(), 'jarbas-demo-'));
const projectDir = path.join(demoRoot, 'loja');
fs.mkdirSync(projectDir);
const hooksLog = path.join(dataDir, 'fake-agent.log.hooks');
const answers = () => (fs.existsSync(hooksLog) ? fs.readFileSync(hooksLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const answerOf = (n) => answers().find((a) => a.n === n);
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('JARBAS_')));

let app;
let browser;
let front;
let recording;
let exitCode = 0;
let skipped = false;
const output = [];
try {
  assert.ok(!(await listening(PORT)), `port ${PORT} is already taken by another program on this machine: free it and run again`);
  front = await httpsFront(HOST, PORT);
  try {
    browser = await chromium.launchPersistentContext(path.join(tmp, 'chrome-profile'), {
      channel: 'chrome',
      headless: true,
      viewport: PHONE,
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      locale: 'pt-BR',
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36',
      args: [`--host-resolver-rules=MAP ${HOST} 127.0.0.1:${front.port}, MAP * ~NOTFOUND`, `--ignore-certificate-errors-spki-list=${front.spkiHash}`, '--no-proxy-server'],
    });
  } catch (e) {
    if (!/distribution 'chrome' is not found|Chrome.*not found/i.test(String(e.message))) throw e;
    skipped = true;
    log('SKIP: Google Chrome is not installed on this machine; nothing was checked');
  }
  if (!skipped) await run();
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
  log('app output (tail)', output.join('').slice(-3000));
  await browser?.pages()[0]?.screenshot({ path: path.join(shots, 'phone-error.png') }).catch(() => {});
  await app?.windows().find((w) => w.url().includes('index.html'))?.screenshot({ path: path.join(shots, 'phone-error-pc.png') }).catch(() => {});
} finally {
  await recording?.stop();
  await browser?.close().catch(() => {});
  await app?.close().catch(() => {});
  await front?.close();
  for (const dir of [tmp, demoRoot]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (e) {
      log('could not remove a temp dir', dir, e instanceof Error ? e.message : e);
    }
  }
}
if (!skipped) {
  const failed = results.filter((r) => !r.ok);
  log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}; screenshots in ${shots}`);
  process.exit(failed.length > 0 || exitCode ? 1 : 0);
}
process.exit(exitCode);

async function run() {
  // ---- what the phone's browser does, all of it ----
  const phone = browser.pages()[0] ?? (await browser.newPage());
  const consoleErrors = [];
  const violations = [];
  const requested = new Set();
  const refusals = [];
  await phone.exposeFunction('reportViolation', (v) => violations.push(v));
  await phone.addInitScript(() => document.addEventListener('securitypolicyviolation', (e) => window.reportViolation(`${e.violatedDirective} ${e.blockedURI}`)));
  phone.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text()));
  phone.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`));
  browser.on('request', (r) => requested.add(new URL(r.url()).origin));
  browser.on('response', (r) => r.status() >= 400 && refusals.push(`${r.status()} ${new URL(r.url()).pathname}`));
  const cdp = await browser.newCDPSession(phone);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  await phone.setContent('<meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:0;height:100vh;display:grid;place-items:center;background:#060a10;color:#8aa0b8;font:18px system-ui;text-align:center"><p>Celular<br><small>ainda não pareado</small></p></body>');

  app = await electron.launch({
    executablePath: electronPath,
    args: [appDir, '--data-dir', dataDir],
    cwd: repoRoot,
    env: { ...baseEnv, JARBAS_TEST_HUD: 'single', JARBAS_TEST_BRAIN: 'scripted', JARBAS_TEST_VOICE: 'fake', JARBAS_TEST_AGENTS: 'fake', JARBAS_TEST_TAILSCALE: 'fake' },
  });
  for (const s of [app.process().stdout, app.process().stderr]) s?.on('data', (d) => output.push(String(d)));
  const page = await waitFor(() => app.windows().find((w) => w.url().split('?')[0].endsWith('index.html')), 'the canvas window', 90_000);
  const appLog = path.join(dataDir, 'desktop', 'logs', 'desktop.log');
  assert.ok(await reached(() => fs.readFileSync(appLog, 'utf8').includes('TEST ONLY: fake tailscale enabled'), 'the fake', 20_000), 'the fake tailscale is not in use: stopping before any click');
  const connected = async () => {
    await page.waitForSelector('.jc-canvas', { timeout: 60_000 });
    await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 90_000 });
  };
  await connected();
  await app.evaluate(({ BrowserWindow }) => {
    for (const w of BrowserWindow.getAllWindows()) if (w.isVisible()) w.setContentSize(1400, 860);
  });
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

  // ---- invented data: a project, two agent sessions and two tasks ----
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
  await request({ type: 'register_project', root: projectDir, name: 'Loja' });
  const spawn = async (title) => (await request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'claude', projectRoot: projectDir, title } })).result?.id;
  await spawn('Página de contato');
  const sessionId = await spawn(SESSION);
  assert.ok(sessionId, 'no session');
  for (const title of ['Responder os pedidos do fim de semana', 'Atualizar os preços da vitrine']) await request({ type: 'create_task', title });
  await page.reload();
  await connected();
  await waitFor(async () => (await page.locator('.jw-badge', { hasText: 'rodando' }).count()) >= 2, 'sessions running');
  await sleep(1500);

  const dialog = page.locator('[role="dialog"][aria-modal="true"]');
  const button = (name) => dialog.getByRole('button', { name, exact: true });
  const menu = async (name) => {
    await page.locator('[data-ui="island"]').hover();
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await hold(700);
    await page.getByRole('menuitem', { name, exact: true }).click();
    await dialog.waitFor();
  };
  const closeDialog = async () => {
    // every dialog closes with Escape (not all have a "Fechar" button)
    await page.keyboard.press('Escape');
    await waitFor(async () => (await dialog.count()) === 0, 'dialog closed');
    await page.mouse.move(20, 700);
  };

  let caption = '';
  if (recordDir) recording = record(page, phone, () => caption);
  const say = (text) => (caption = text);

  // ---- turn on and pair ----
  say('No computador: Menu → Celular → Ligar');
  await hold(800);
  await menu('Celular');
  await waitFor(() => button('Ligar').isEnabled(), 'Ligar');
  await hold(1800);
  await button('Ligar').click();
  await waitFor(async () => (await dialog.innerText()).includes(`https://${HOST}`), 'on');
  await button('Parear um celular').click();
  await dialog.getByRole('img', { name: 'Código QR para parear o celular' }).waitFor();
  say('A câmera do celular lê o código');
  await hold(2200);
  const link = await app.evaluate(() => globalThis.__jarbasRemoteQr);
  await phone.goto(link);
  await phone.getByLabel('Nome deste celular').waitFor();
  check('the pairing URL of the QR opens the app on the pairing screen, and the code leaves the address bar', phone.url() === `https://${HOST}/`, phone.url());

  const widths = async (name) => {
    if (recordDir) return;
    for (const width of [390, 320]) {
      await phone.setViewportSize({ width, height: width === 390 ? 844 : 640 });
      await sleep(250);
      const found = await phone.evaluate(() => {
        const w = document.documentElement.clientWidth;
        const clipped = (e) => {
          for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) if (getComputedStyle(p).overflowX !== 'visible') return true;
          return false;
        };
        const out = [...document.querySelectorAll('body *')].filter((e) => {
          const r = e.getBoundingClientRect();
          return r.width > 0 && (r.right > w + 0.5 || r.left < -0.5) && !clipped(e);
        });
        return { w, scroll: document.documentElement.scrollWidth, out: out.slice(0, 4).map((e) => `${e.tagName}.${e.getAttribute('class') ?? ''}`) };
      });
      check(`nothing sticks out at ${width} px (${name})`, found.w === width && found.scroll <= width && found.out.length === 0, JSON.stringify(found));
    }
    await phone.setViewportSize(PHONE);
    await sleep(250);
  };
  const still = (name) => (recordDir ? Promise.resolve() : phone.screenshot({ path: path.join(shots, `${name}.png`), caret: 'initial' }));

  await widths('pairing');
  await phone.getByLabel('Nome deste celular').fill('');
  await phone.getByLabel('Nome deste celular').pressSequentially('Meu celular', { delay: recordDir ? 70 : 0 });
  await hold(700);
  say('Chave de acesso com a biometria do celular');
  await phone.getByRole('button', { name: 'Criar chave com biometria' }).tap();
  const number = (await phone.locator('.check').innerText()).replace(/\D/g, '');
  await waitFor(async () => (await button('Permitir').count()) === 1, 'Permitir');
  check('the same 6-digit number on the phone and on the PC', number.length === 6 && (await dialog.innerText()).includes(number), number);
  check('the virtual passkey was created with user verification', (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials.length === 1);
  say('O mesmo número nos dois: Permitir no computador');
  await widths('check number');
  await still('celular-1-pareando');
  await hold(3000);
  await button('Permitir').click();
  await phone.getByRole('button', { name: 'Entrar com biometria' }).waitFor();
  await widths('sign in');
  await hold(1200);
  await phone.getByRole('button', { name: 'Entrar com biometria' }).tap();
  const tab = async (name) => {
    await phone.getByRole('navigation', { name: 'Seções' }).getByRole('button', { name: new RegExp(`^${name}`) }).tap();
    await phone.getByRole('heading', { level: 1, name }).waitFor();
  };
  await phone.getByRole('navigation', { name: 'Seções' }).waitFor();
  check('after "Permitir" the phone signs in with the passkey and lands on Agora', (await phone.getByRole('heading', { level: 1 }).innerText()) === 'Agora');
  check('the PC lists the phone', (await button('Remover Meu celular').count()) === 1);
  say('Celular conectado');
  await waitFor(async () => (await phone.locator('.summary').innerText()).includes('2 sessões rodando'), 'the summary');
  await widths('Agora');
  await still('celular-2-agora');
  await hold(2000);
  await closeDialog();

  // ---- a common card ----
  let asked = 0;
  const ask = async (command) => {
    const r = await request({ type: 'send_keys', sessionId, data: `hook Bash ${command}\r` });
    assert.ok(r.ok, `send_keys: ${JSON.stringify(r)}`);
    return ++asked;
  };
  const card = (command) => phone.locator('article', { hasText: command });
  say('O agente pede permissão: aparece no PC e no celular');
  const nBuild = await ask('pnpm build');
  await phone.getByRole('button', { name: 'Ver pedidos' }).waitFor();
  await hold(1500);
  await phone.getByRole('button', { name: 'Ver pedidos' }).tap();
  await card('pnpm build').waitFor();
  await widths('Pedidos');
  await still('celular-3-pedido');
  await hold(2500);
  say('Aprovar no celular pede a biometria');
  await card('pnpm build').getByRole('button', { name: 'Permitir uma vez' }).tap();
  await reached(() => answerOf(nBuild), 'the agent answered', 15_000);
  check('approving with the passkey releases the agent', answerOf(nBuild)?.decision === 'allow', JSON.stringify(answerOf(nBuild)));
  await waitFor(async () => (await card('pnpm build').count()) === 0, 'card gone');
  say('Liberado: o agente segue no computador');
  await hold(2500);

  // ---- a destructive one ----
  say('Comando que apaga arquivos: só no computador');
  const nRm = await ask('rm -rf dist-antiga');
  await card('rm -rf dist-antiga').waitFor();
  const risky = await card('rm -rf dist-antiga').innerText();
  check('the destructive card says it is PC-only and offers only "Recusar"', risky.includes('Esse só no PC') && (await card('rm -rf dist-antiga').getByRole('button', { name: 'Permitir uma vez' }).count()) === 0 && !answerOf(nRm), risky.replace(/\n/g, ' | '));
  await widths('Pedidos, destructive');
  await still('celular-4-so-no-pc');
  await hold(3500);
  await card('rm -rf dist-antiga').getByRole('button', { name: 'Recusar' }).tap();
  await reached(() => answerOf(nRm), 'refused', 15_000);
  check('…and can be refused from the phone', answerOf(nRm)?.decision === 'deny', JSON.stringify(answerOf(nRm)));
  say('Recusar pelo celular sempre funciona');
  await hold(1800);

  // ---- Sessões: text to a session with no finished turn ----
  say('Sessões abertas no computador');
  await tab('Sessões');
  const session = phone.getByRole('article', { name: SESSION });
  await session.waitFor();
  await widths('Sessões');
  await hold(1500);
  await session.getByLabel(`Mandar uma linha para ${SESSION}`).pressSequentially('Some o frete grátis', { delay: recordDir ? 45 : 0 });
  await session.getByRole('button', { name: 'Mandar' }).tap();
  const refusal = await session.getByRole('alert').innerText();
  check('text to a session that has not finished a turn is refused, with the reason', refusal.length > 20 && /sessão|resposta/i.test(refusal), refusal);
  await widths('Sessões, refused');
  say('O computador explica quando não pode');
  await hold(3000);

  // ---- Conversa ----
  say('Conversa com o Jarbas, de longe');
  await tab('Conversa');
  await phone.getByLabel('Falar com o Jarbas').pressSequentially('Crie a tarefa: ligar para o fornecedor', { delay: recordDir ? 45 : 0 });
  await hold(500);
  await phone.getByRole('button', { name: 'Enviar' }).tap();
  const answer = phone.locator('.line:not(.from-user) p', { hasText: /tarefa T\d+ criada/ });
  await reached(async () => (await answer.count()) >= 1, 'the answer');
  check('a message in Conversa gets the Jarbas answer', (await answer.count()) >= 1, (await phone.locator('.chat').innerText()).replace(/\n/g, ' | '));
  await widths('Conversa');
  await hold(2800);

  // ---- Tarefas ----
  say('Anotar uma tarefa pelo celular');
  await tab('Tarefas');
  await phone.getByLabel('Nova tarefa').pressSequentially('Conferir o estoque de caixas', { delay: recordDir ? 45 : 0 });
  await phone.getByRole('button', { name: 'Anotar' }).tap();
  await phone.locator('.tasktitle', { hasText: 'Conferir o estoque de caixas' }).waitFor();
  await widths('Tarefas');
  await hold(1200);
  say('A tarefa já está no computador');
  await menu('Tarefas');
  await reached(async () => (await dialog.innerText()).includes('Conferir o estoque de caixas'), 'the task on the PC');
  check('the task added on the phone is on the PC', (await dialog.innerText()).includes('Conferir o estoque de caixas'));
  await hold(3000);
  await closeDialog();

  // ---- the app as an installable page ----
  const manifest = await cdp.send('Page.getAppManifest');
  const parsed = JSON.parse(manifest.data || '{}');
  const icons = await phone.evaluate((list) => Promise.all(list.map((i) => fetch(i.src).then((r) => r.status))), parsed.icons ?? []);
  check('the manifest is valid, standalone, with its icons', manifest.errors.length === 0 && parsed.display === 'standalone' && parsed.name === 'Jarbas' && icons.length === 3 && icons.every((s) => s === 200), `${JSON.stringify(manifest.errors)} ${icons}`);
  const worker = await phone.evaluate(() => Promise.race([navigator.serviceWorker.ready.then((r) => r.active?.scriptURL), new Promise((r) => setTimeout(() => r(null), 10_000))]));
  check('the service worker is registered', worker === `https://${HOST}/sw.js`, String(worker));
  if (!recordDir) {
    await tab('Agora');
    await phone.getByRole('button', { name: 'Ajustes' }).tap();
    await phone.getByRole('dialog', { name: 'Ajustes' }).waitFor();
    await widths('Ajustes');
    await phone.getByRole('button', { name: 'Fechar' }).tap();
  }

  // ---- remove ----
  say('Perdeu o celular? "Remover" no computador');
  await tab('Agora');
  await menu('Celular');
  await hold(2000);
  check('no refusal nor console error so far beyond the refused text', refusals.join() === '403 /api/session/send' && consoleErrors.length === 1 && consoleErrors[0].includes('403'), `${refusals.join()} | ${consoleErrors.join(' | ')}`);
  await button('Remover Meu celular').click();
  await phone.getByRole('heading', { name: 'Celular não pareado' }).waitFor({ timeout: 10_000 });
  check('removing it on the PC sends the phone out at once', true);
  say('O acesso cai na hora');
  await widths('unpaired');
  await hold(3000);

  await sleep(500);
  const after = refusals.slice(1);
  check('after that the only refusals are "not signed in"', after.length > 0 && after.every((r) => /^401 \/api\/(events|state)$/.test(r)), after.join());
  const otherErrors = consoleErrors.filter((e) => !/Failed to load resource.*\b(401|403)\b/.test(e));
  check('no other console error', otherErrors.length === 0, otherErrors.join(' | '));
  check('no Content Security Policy violation', violations.length === 0, violations.join(' | '));
  check('no request to any other host', [...requested].filter((o) => o !== 'null').every((o) => o === `https://${HOST}`) && [...front.seen].join() === HOST, `${[...requested].join()} | ${[...front.seen].join()}`);
}

/** Frames of both screens, with their times and the caption of the moment, into recordDir. */
function record(pc, phone, caption) {
  const frames = [];
  let on = true;
  const loop = (async () => {
    while (on) {
      const t = Date.now();
      const name = String(frames.length).padStart(5, '0');
      const grab = (page, file, extra = {}) =>
        page.screenshot({ path: path.join(recordDir, file), type: 'jpeg', quality: 92, timeout: 5000, ...extra }).then(
          () => file,
          () => undefined,
        );
      const [a, b] = await Promise.all([grab(pc, `pc-${name}.jpg`), grab(phone, `ph-${name}.jpg`, { caret: 'initial' })]);
      // a screen that could not be grabbed (navigating) keeps its last picture
      const last = frames.at(-1);
      if ((a ?? last?.pc) && (b ?? last?.phone)) frames.push({ t, pc: a ?? last.pc, phone: b ?? last.phone, caption: caption() });
      await sleep(Math.max(0, 120 - (Date.now() - t)));
    }
  })();
  return {
    async stop() {
      if (!on) return;
      on = false;
      await loop;
      fs.writeFileSync(path.join(recordDir, 'frames.json'), JSON.stringify(frames));
    },
  };
}
