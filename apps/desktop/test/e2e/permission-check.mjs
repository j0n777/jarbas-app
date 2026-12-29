// End-to-end check of the permissions Jarbas learns (plan permissoes, Task 15): a fake Claude session asks the daemon for
// permissions through the real hook script, the card appears in the island by itself, a real click on "Sempre neste
// projeto" teaches a rule, the identical request then passes with no card, a destructive one shows the warning and no
// "Sempre", Projetos -> Regras shows the rule with its date and origin, Remover takes it back and the request asks again.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/permission-check.mjs [screenshotDir]
//
// The real app (main, preload, bridge, supervised jarbasd) on a temporary --data-dir (never the real %APPDATA%, never the
// real ~/.claude): JARBAS_TEST_AGENTS=fake runs the claude preset on fake-agent.mjs, which turns a typed line
// `hook Bash <command>` into a PreToolUse call of the session's own hook script and records the daemon's answer in
// `<dataDir>/fake-agent.log.hooks`. Needs a display; not part of `pnpm test`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';
import { seedVoiceSetupDone } from './seed-voice.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../..');
const repoRoot = path.resolve(appDir, '../..');
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-permission-shots'));
fs.mkdirSync(shots, { recursive: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-permission-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
const projectDir = path.join(tmp, 'proj');
fs.mkdirSync(projectDir, { recursive: true });
const MARK = 'zzMARCADORzz';
const hooksLog = path.join(dataDir, 'fake-agent.log.hooks');
const runtime = path.join(dataDir, 'run', 'daemon.json');
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k === 'JARBAS_TEST_HUD' || !k.toUpperCase().startsWith('JARBAS_')));

const log = (...a) => console.log('[e2e]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** The canvas window by its page URL: with the HUD window (hud.html) and the audio window around, `firstWindow()` can be any of them. */
async function canvasWindow(app) {
  await app.firstWindow();
  const until = Date.now() + 60_000;
  for (;;) {
    const page = app.windows().find((w) => w.url().includes('index.html'));
    if (page) return page;
    if (Date.now() > until) throw new Error('no canvas window (index.html) within 60 s');
    await new Promise((r) => setTimeout(r, 200));
  }
}
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  log(ok ? 'OK  ' : 'FAIL', name, detail);
};
async function waitFor(fn, what, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(100);
  }
}
const reached = async (fn, what, timeoutMs) => waitFor(fn, what, timeoutMs).catch(() => undefined);

const hookAnswers = () => (fs.existsSync(hooksLog) ? fs.readFileSync(hooksLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
function dbRows(sql) {
  const db = new DatabaseSync(path.join(dataDir, 'jarbas.db'), { readOnly: true });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}

let app;
let pid;
let exitCode = 0;
try {
  app = await electron.launch({
    executablePath: electronPath,
    args: [appDir, '--data-dir', dataDir],
    cwd: repoRoot,
    env: { ...baseEnv, JARBAS_TEST_VOICE: 'fake', JARBAS_TEST_AGENTS: 'fake' },
  });
  const page = await canvasWindow(app);
  await page.waitForSelector('.jc-canvas', { timeout: 60_000 });
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: Number(process.env.JARBAS_E2E_CONNECT_MS ?? 90_000) });
  try {
    pid = JSON.parse(fs.readFileSync(runtime, 'utf8')).pid;
  } catch {
    pid = undefined;
  }
  log('connected');

  /** A daemon request through the renderer's bridge; {ok:false, error:'e2e_timeout'} instead of hanging. */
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

  // register the project (the native picker is stubbed in main) and open a fake Claude session in it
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
  const reg = await request({ type: 'register_project', root: projectDir, name: 'e2e' });
  check('(setup) the project was registered', reg.ok === true, JSON.stringify(reg).slice(0, 120));
  const spawned = await request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'claude', projectRoot: projectDir, title: 'sessão fake' } });
  check('(setup) a fake Claude session is running', spawned.ok === true && !!spawned.result?.id, JSON.stringify(spawned).slice(0, 160));
  const sessionId = spawned.result.id;
  await waitFor(async () => (await page.locator('.jw-badge', { hasText: 'rodando' }).count()) >= 1, 'session running', 30_000);
  // the project was registered behind the UI's back (a raw request): a reload makes the renderer list the projects again
  await page.reload();
  await page.waitForSelector('.jc-canvas', { timeout: 60_000 });
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 60_000 });
  await waitFor(async () => (await page.locator('.jw-badge', { hasText: 'rodando' }).count()) >= 1, 'session running after the reload', 30_000);
  await sleep(1500);

  const island = page.locator('[data-ui="island"]');
  const cards = page.locator('.ji-approval', { hasText: 'Claude pede permissão' });
  const shot = (name) => page.screenshot({ path: path.join(shots, name) });
  const moveAway = () => page.mouse.move(20, 700);
  const ask = (tool, text) => request({ type: 'send_keys', sessionId, data: `hook ${tool} ${text}\r` });
  const button = (scope, name) => scope.getByRole('button', { name, exact: true });
  const menuItem = async (name) => {
    await island.hover();
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await page.getByRole('menuitem', { name, exact: true }).click();
  };

  // ---- 1. an ordinary command: the island opens by itself with the card; nothing ran without the click ----
  await moveAway();
  await sleep(500);
  check('(control) the island is compact and no card exists before the first request', (await island.locator('.ji-panel').count()) === 0 && (await cards.count()) === 0);
  await ask('Bash', 'pnpm test');
  await waitFor(async () => (await cards.count()) === 1, 'the permission card');
  const first = cards.first();
  const text1 = await first.innerText();
  check('the island opened by itself with "Claude pede permissão #N" and the exact command (no hover needed)', (await island.locator('.ji-panel').count()) === 1 && text1.includes('pnpm test') && /#\d+/.test(text1), text1.replace(/\n/g, ' | ').slice(0, 200));
  check('…marked as coming from the session ("Comando vindo da sessão (não verificado)")', text1.includes('Comando vindo da sessão (não verificado)'));
  const names1 = (await first.locator('button').allInnerTexts()).map((t) => t.trim());
  check('…with Permitir uma vez, Sempre neste projeto, a prefix offer and Recusar (balanced style)', ['Permitir uma vez', 'Sempre neste projeto', 'Recusar'].every((n) => names1.includes(n)) && names1.some((n) => n.startsWith('Sempre “pnpm test')), names1.join(' | '));
  check('…and the hook is still waiting: no answer recorded before the click', hookAnswers().length === 0);
  await shot('perm-1-cartao.png');

  // ---- 2. a real click on "Sempre neste projeto": the call is allowed, the rule is learned ----
  await sleep(700); // the arming time of a button that allows
  await button(first, 'Sempre neste projeto').click();
  const allowed1 = await reached(async () => hookAnswers().length === 1, 'first answer', 15_000);
  check('the click allowed that call (the hook answered allow)', !!allowed1 && hookAnswers()[0].decision === 'allow', JSON.stringify(hookAnswers()[0]));
  await waitFor(async () => (await cards.count()) === 0, 'card gone', 15_000).catch(() => undefined);
  await sleep(2800); // the resolved card stays on screen a moment
  check('the card went away', (await cards.count()) === 0);

  // ---- 3. the identical request now passes by the learned rule, with no card ----
  await ask('Bash', 'pnpm test');
  const allowed2 = await reached(async () => hookAnswers().length === 2, 'second answer', 15_000);
  check('the identical request is allowed at once by the learned rule', !!allowed2 && hookAnswers()[1].decision === 'allow' && /learned:exact/.test(hookAnswers()[1].reason), JSON.stringify(hookAnswers()[1]));
  check('…and no card appeared', (await cards.count()) === 0);

  // ---- 4. a destructive command: warning, no "Sempre"; refusing leaves the answer deny ----
  await ask('Bash', `rm -rf ${MARK}`);
  await waitFor(async () => (await cards.count()) === 1, 'the destructive card');
  const risky = cards.first();
  const riskText = await risky.innerText();
  const riskButtons = (await risky.locator('button').allInnerTexts()).map((t) => t.trim());
  check('the destructive request shows "⚠ destrutivo" and the click-only hint', riskText.includes('⚠ destrutivo') && riskText.includes('só o clique do mouse confirma'), riskText.replace(/\n/g, ' | ').slice(0, 220));
  check('…with only Permitir uma vez and Recusar (no "Sempre" at all)', riskButtons.sort().join('|') === ['Permitir uma vez', 'Recusar'].sort().join('|'), riskButtons.join(' | '));
  await shot('perm-4-destrutivo.png');
  await button(risky, 'Recusar').click();
  const denied = await reached(async () => hookAnswers().length === 3, 'third answer', 15_000);
  check('Recusar answered deny', !!denied && hookAnswers()[2].decision === 'deny', JSON.stringify(hookAnswers()[2]));
  await sleep(2800);

  // ---- 5. Projetos -> Regras: the learned rule with its date and origin; Remover takes it back ----
  await moveAway();
  await menuItem('Projetos');
  await page.getByRole('tab', { name: 'Regras', exact: true }).click();
  const dlg = page.locator('[role="dialog"][aria-modal="true"]');
  await waitFor(async () => (await dlg.locator('h2').innerText().catch(() => '')) === 'Regras do projeto', 'rules dialog');
  // the dialog preselects the first project of the list, which is no longer ours (the default "Monitores" project is registered first)
  const projectSelect = dlg.getByLabel('Projeto', { exact: true });
  await projectSelect.selectOption(await projectSelect.locator('option', { hasText: /^e2e — / }).first().getAttribute('value'));
  // folded, with the count in its title
  await dlg.getByText('Regras aprendidas (1)', { exact: true }).click();
  const learned = dlg.getByRole('list', { name: 'Regras aprendidas' });
  await waitFor(async () => (await learned.locator('li').count()) === 1, 'one learned rule', 15_000);
  const rowText = await learned.locator('li').first().innerText();
  check('Regras do projeto lists the learned rule: "comando exato", the command, a date and "pelo cartão"', rowText.includes('comando exato') && rowText.includes('pnpm test') && /\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}/.test(rowText) && rowText.includes('pelo cartão'), rowText.replace(/\n/g, ' | '));
  await shot('perm-5-regras.png');
  await learned.locator('li').first().getByRole('button', { name: /^Remover regra aprendida/ }).click();
  const gone = await reached(async () => (await learned.locator('li').count()) === 0, 'rule removed', 15_000);
  check('Remover took the rule off the list', !!gone && (await dlg.innerText()).includes('Nenhuma regra aprendida ainda.'));
  await dlg.getByRole('button', { name: 'Fechar', exact: true }).click(); // nothing left to save
  await waitFor(async () => (await dlg.count()) === 0, 'dialog closed');

  // ---- 6. the same command asks again ----
  await moveAway();
  await ask('Bash', 'pnpm test');
  const again = await reached(async () => (await cards.count()) === 1, 'the card again', 20_000);
  check('after Remover the same `pnpm test` asks again (a card, no answer yet)', !!again && hookAnswers().length === 3, `cards=${await cards.count()} answers=${hookAnswers().length}`);
  await sleep(700);
  await button(cards.first(), 'Recusar').click();
  await reached(async () => hookAnswers().length === 4, 'fourth answer', 15_000);

  // ---- 7. the audit and the database: the command lives only in the rule row (gone now) and the session events ----
  const audit = dbRows('SELECT action, detail FROM audit ORDER BY id');
  const auditText = JSON.stringify(audit);
  check('the audit has no command and no project path', !auditText.includes('pnpm test') && !auditText.includes(MARK) && !auditText.includes(projectDir.replace(/\\/g, '\\\\')), `${audit.length} rows`);
  const actions = new Set(audit.map((r) => r.action));
  check('…and records the rule learned, the answers and the removal as codes', ['rule_learned', 'permission_answered', 'rule_removed', 'permission_ask'].every((a) => actions.has(a)), [...actions].filter((a) => /rule|permission/.test(a)).join(','));
  check('permission_counts holds no command', !JSON.stringify(dbRows('SELECT * FROM permission_counts')).includes('pnpm'));
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
  try {
    const page = await app?.firstWindow();
    await page?.screenshot({ path: path.join(shots, 'perm-error.png') });
  } catch {
    // the app may already be gone
  }
} finally {
  try {
    await app?.close();
  } catch {
    // already closed
  }
  const alive = (p) => {
    if (!p) return false;
    try {
      process.kill(p, 0);
      return true;
    } catch {
      return false;
    }
  };
  const down = await reached(async () => !alive(pid), 'daemon exits with the app', 20_000);
  check('the daemon exited with the app', !!down, String(pid ?? ''));
}
const failed = results.filter((r) => !r.ok);
log(`${results.length - failed.length}/${results.length} checks passed; screenshots in ${shots}`);
if (failed.length > 0 || exitCode !== 0) process.exit(1);
