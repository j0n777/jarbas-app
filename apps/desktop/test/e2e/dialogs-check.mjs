// End-to-end check of the dialogs (Plan 3A Task 8): Nova sessão (Ctrl+N), Registrar projeto (folder picker in main),
// Regras do projeto and Pareamento.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/dialogs-check.mjs [screenshotDir]
//
// Part 1: the real app + its supervised jarbasd on a temporary --data-dir. The native folder picker is stubbed from the
// MAIN process (test-only `app.evaluate` replacing dialog.showOpenDialog), everything else is real: preload, bridge,
// daemon (register_project, spawn_session of a real shell, get_rules/set_rules).
// Part 2: a jarbasd started outside the app on a second temporary dir, then the app on that dir → pairing dialog
// (the real daemon shows a real OS notification; its code is never read here: only a wrong code is tried).
// Needs a display; not part of `pnpm test`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';
import { canvasWindow } from './canvas-window.mjs';
import { seedVoiceSetupDone } from './seed-voice.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../..');
const repoRoot = path.resolve(appDir, '../..');
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-dialog-shots'));
fs.mkdirSync(shots, { recursive: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
const dataDir2 = path.join(tmp, 'data2');
seedVoiceSetupDone(dataDir2);
const projectDir = path.join(tmp, 'meu-projeto');
fs.mkdirSync(projectDir, { recursive: true });

const log = (...a) => console.log('[e2e]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  log(ok ? 'OK  ' : 'FAIL', name, detail);
};
async function waitFor(fn, what, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(100);
  }
}
const shot = (page, name) => page.screenshot({ path: path.join(shots, name) });
const stubFolder = (app, p) =>
  app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, p);
const request = (page, req) =>
  page.evaluate((r) => {
    return new Promise((resolve) => {
      const id = `e2e:${Math.random().toString(36).slice(2)}`;
      const off = window.jarbas.on((m) => {
        if (m.type === 'response' && m.id === id) {
          off();
          resolve(m);
        }
      });
      window.jarbas.send({ type: 'request', id, req: r });
    });
  }, req);

let exitCode = 0;

// ------------------------------------------------------------------ part 1
const app = await electron.launch({ executablePath: electronPath, args: [appDir, '--data-dir', dataDir], cwd: repoRoot, env: { ...process.env } });
try {
  const page = await canvasWindow(app);
  await page.setViewportSize({ width: 1280, height: 800 }).catch(() => {});
  await page.waitForSelector('.jc-canvas');
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 60_000 });
  log('connected');
  const dialog = page.locator('[role="dialog"][aria-modal="true"]');

  // ---- Ctrl+N with no project ----
  await page.mouse.click(200, 400); // focus the canvas
  await page.keyboard.press('Control+n');
  await waitFor(async () => (await dialog.count()) === 1, 'new session dialog');
  check('Ctrl+N opens "Nova sessão" (aria-modal)', (await dialog.getAttribute('aria-labelledby')) !== null && (await dialog.locator('h2').innerText()) === 'Nova sessão');
  check('focus is inside the dialog', await page.evaluate(() => !!document.activeElement?.closest('[aria-modal="true"]')));
  // The daemon registers the bundled folders (Pesquisas, Monitores) at every start, so "no project" is no longer a state:
  // the dialog lists those, and none of them is the user's own project yet.
  const optionsAtStart = await dialog.getByLabel('Projeto').locator('option').allInnerTexts();
  check('only the bundled projects are listed before the user registers one', optionsAtStart.length > 0 && optionsAtStart.every((t) => /^(Pesquisas|Monitores) — /.test(t)) && !optionsAtStart.some((t) => t.startsWith('meu-projeto')), JSON.stringify(optionsAtStart));
  await shot(page, '13-new-session-empty.png');

  // ---- Esc closes, Ctrl+J ignored while open ----
  await page.keyboard.press('Control+j');
  await sleep(200);
  check('Ctrl+J does not open the dock panel while a modal is open', (await page.locator('.jd-panel').count()) === 0);
  await page.keyboard.press('Escape');
  await waitFor(async () => (await dialog.count()) === 0, 'closed by Esc');
  check('Esc closes the dialog', true);

  // ---- register: data-dir refusal (daemon reason in PT-BR) ----
  await page.keyboard.press('Control+n');
  await waitFor(async () => (await dialog.count()) === 1, 'new session again');
  await page.keyboard.press('Escape');
  await waitFor(async () => (await dialog.count()) === 0, 'new session closed');
  // The empty-state button of Nova sessão is gone with "no project"; registering starts at Menu → Trabalho → Projetos.
  await page.locator('[data-ui="island"]').hover();
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Projetos' }).click();
  await waitFor(async () => (await dialog.locator('h2').innerText()) === 'Projetos', 'projects list');
  await dialog.getByRole('button', { name: 'Adicionar projeto' }).click();
  await waitFor(async () => (await dialog.locator('h2').innerText()) === 'Registrar projeto', 'register dialog');
  await stubFolder(app, dataDir);
  await dialog.getByRole('button', { name: /Escolher pasta/ }).click();
  await waitFor(async () => (await dialog.locator('.jdlg-path').count()) === 1, 'picked path shown');
  await dialog.getByRole('button', { name: 'Registrar' }).click();
  const alert = dialog.getByRole('alert');
  await waitFor(async () => (await alert.count()) === 1, 'refusal shown');
  const refusal = await alert.innerText();
  check('daemon refusal shown in PT-BR (data directory)', /pasta de dados do Jarbas/.test(refusal), refusal);
  await shot(page, '13-register-error.png');

  // ---- register the temp project via the stubbed picker ----
  await stubFolder(app, projectDir);
  await dialog.getByRole('button', { name: /Escolher pasta/ }).click();
  await waitFor(async () => (await dialog.locator('.jdlg-path').innerText()) === projectDir, 'project path shown');
  const proposed = await dialog.getByLabel('Nome').inputValue();
  check('name proposed from the folder', proposed === 'meu-projeto', proposed);
  await shot(page, '13-register-project.png');
  await dialog.getByRole('button', { name: 'Registrar' }).click();
  await waitFor(async () => (await dialog.getByText('Projeto registrado', { exact: false }).count()) === 1, 'registered');
  const listed = await request(page, { type: 'list_projects' });
  const project = listed.result.find((p) => p.name === 'meu-projeto');
  check('daemon has the project', !!project, JSON.stringify(listed.result?.map((p) => p.name)));
  await shot(page, '13-register-done.png');

  // ---- new session in that project: claude prompt validation, then a real shell ----
  await dialog.getByRole('button', { name: 'Nova sessão neste projeto' }).click();
  await waitFor(async () => (await dialog.locator('h2').innerText()) === 'Nova sessão', 'new session from register');
  const select = dialog.getByLabel('Projeto');
  check('project preselected (canonical root)', (await select.inputValue()) === project.root, await select.inputValue());
  await dialog.getByLabel(/O que fazer/).fill('/init');
  await dialog.getByRole('button', { name: 'Criar sessão' }).click();
  await waitFor(async () => (await alert.count()) === 1, 'prompt refusal');
  const promptErr = await alert.innerText();
  check('claude prompt validated like the daemon', /!, \/, # ou @/.test(promptErr), promptErr);
  await shot(page, '13-new-session-error.png');
  await dialog.getByLabel(/O que fazer/).fill('');
  await dialog.getByRole('radio', { name: /Shell/ }).check();
  await dialog.getByText('Mais opções').click();
  await dialog.getByLabel('Título').fill('e2e shell');
  await shot(page, '13-new-session.png');
  await dialog.getByRole('button', { name: 'Criar sessão' }).click();
  await waitFor(async () => (await dialog.count()) === 0, 'dialog closes after spawn', 30_000);
  const win = page.locator('[data-window]', { hasText: 'e2e shell' });
  await waitFor(async () => (await win.count()) === 1, 'shell window', 30_000);
  await waitFor(async () => (await win.locator('.jw-badge', { hasText: 'rodando' }).count()) === 1, 'shell running', 30_000);
  const sessions = await request(page, { type: 'list_sessions' });
  const s = sessions.result.find((x) => x.title === 'e2e shell');
  check('spawned a real shell in the registered real root (brain rule)', s?.preset === 'shell' && s?.projectRoot === project.realRoot && s?.projectRoot.toLowerCase() === project.root.toLowerCase() && s?.kind === 'pty', JSON.stringify(s && { preset: s.preset, root: s.projectRoot }));

  // ---- rules via the island's Menu ----
  await page.locator('[data-ui="island"]').hover();
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Projetos' }).click();
  await page.getByRole('tab', { name: 'Regras' }).click();
  await waitFor(async () => (await dialog.count()) === 1 && (await dialog.locator('h2').innerText()) === 'Regras do projeto', 'rules dialog');
  const warning = await dialog.locator('.jdlg-warning').innerText();
  check(
    'fixed warning shown verbatim',
    warning.includes('Liberar testes ou build, junto com a edição no projeto, é o mesmo que deixar rodar código sem perguntar.'),
    warning,
  );
  // Menu → Projetos opens with the first project of the list (a bundled one now): pick the one registered above.
  await dialog.getByLabel('Projeto').selectOption(project.root);
  await waitFor(async () => !(await dialog.getByLabel('Novo comando').isDisabled()), 'rules loaded');
  await dialog.getByLabel('Novo comando').fill('pnpm test');
  const risk = dialog.locator('.jdlg-risk');
  check('package runner: soft warning shown', (await risk.count()) === 1 && /equivale a execução de código/.test(await risk.innerText()), await risk.innerText().catch(() => ''));
  await dialog.getByRole('button', { name: 'Adicionar' }).click();
  check('not added without "Liberar mesmo assim"', /Liberar mesmo assim/.test(await dialog.getByRole('alert').innerText()) && (await dialog.locator('.jdlg-commands code').count()) === 0);
  await shot(page, '13-rules-risk.png');
  await dialog.getByRole('checkbox', { name: 'Liberar mesmo assim' }).check();
  await dialog.getByRole('button', { name: 'Adicionar' }).click();
  await dialog.getByLabel('Novo comando').fill('cat README.md');
  check('a specific command of another program has no warning', (await risk.count()) === 0);
  await dialog.getByLabel('Novo comando').press('Enter');
  await dialog.getByLabel('Novo comando').fill('pnpm test');
  await dialog.getByRole('button', { name: 'Adicionar' }).click();
  const dup = await dialog.getByRole('alert').innerText();
  check('duplicate command refused', /já está/.test(dup), dup);
  await dialog.getByLabel('Novo comando').fill('');
  const codes = await dialog.locator('.jdlg-commands code').allInnerTexts();
  check('commands listed exactly, monospace', JSON.stringify(codes) === JSON.stringify(['pnpm test', 'cat README.md']), JSON.stringify(codes));
  const font = await dialog.locator('.jdlg-commands code').first().evaluate((el) => getComputedStyle(el).fontFamily);
  check('monospace font', /mono|consolas/i.test(font), font);
  await shot(page, '13-rules.png');
  await dialog.getByRole('button', { name: 'Remover cat README.md' }).click();
  check('focus moves to the previous Remover', (await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))) === 'Remover pnpm test');
  await dialog.getByRole('button', { name: 'Salvar' }).click();
  await waitFor(async () => (await dialog.count()) === 0, 'rules saved and closed');
  const rules = await request(page, { type: 'get_rules', projectRoot: project.root });
  check('set_rules stored on the daemon', JSON.stringify(rules.result?.allowCommands) === JSON.stringify(['pnpm test']), JSON.stringify(rules.result));
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
} finally {
  await app.close().catch(() => {});
  const runtime = path.join(dataDir, 'run', 'daemon.json');
  const gone = await waitFor(async () => !fs.existsSync(runtime), 'daemon exit', 15_000).catch(() => false);
  check('daemon exited with the app', !!gone);
}

// ------------------------------------------------------------------ part 2: pairing
if (!exitCode) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const daemon = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.join(repoRoot, 'apps/jarbasd/src/main.ts'), '--exit-on-stdin-close', '--data-dir', dataDir2], {
    cwd: repoRoot,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  // The ready line carries the control credential: it is only detected, never printed.
  const ready = new Promise((resolve, reject) => {
    const rl = readline.createInterface({ input: daemon.stdout });
    rl.on('line', (l) => {
      if (/"ready"|ready/.test(l)) resolve(true);
    });
    daemon.on('exit', (c) => reject(new Error(`external daemon exited ${c}`)));
    setTimeout(() => reject(new Error('external daemon not ready')), 60_000);
  });
  daemon.stderr.resume();
  let app2;
  try {
    await ready;
    log('external daemon ready');
    app2 = await electron.launch({ executablePath: electronPath, args: [appDir, '--data-dir', dataDir2], cwd: repoRoot, env: { ...process.env } });
    const page = await canvasWindow(app2);
    await page.setViewportSize({ width: 1280, height: 800 }).catch(() => {});
    const dialog = page.locator('[role="dialog"][aria-modal="true"]');
    await waitFor(async () => (await dialog.count()) === 1, 'pairing dialog', 60_000);
    check('pairing dialog shown for a daemon we did not start', (await dialog.locator('h2').innerText()) === 'Parear com o Jarbas');
    await waitFor(async () => (await dialog.getByLabel('Código de pareamento').count()) === 1, 'code requested automatically (waiting)', 30_000);
    const text = await dialog.innerText();
    check('explains where the code is + Focus Assist hint', text.includes('Digite o código de 6 números que apareceu na notificação.') && (await dialog.locator('details.jdlg-more').innerHTML()).includes('Assistente de Foco'), text);
    const input = dialog.getByLabel('Código de pareamento');
    await input.pressSequentially('12a3 45x');
    check('digits only', (await input.inputValue()) === '12345', await input.inputValue());
    const parear = dialog.getByRole('button', { name: 'Parear' });
    check('Parear disabled before 6 digits', await parear.isDisabled());
    await input.pressSequentially('9');
    await sleep(500);
    check('6 digits do not submit by themselves', (await dialog.getByRole('alert').count()) === 0 && (await input.inputValue()) === '123459');
    await shot(page, '13-pairing-waiting.png');
    // A wrong code (1 in a million chance of being right: then the dialog would close, which is also fine to see).
    // Enter submits (6 digits, live code); Tab from the field reaches Parear first.
    await input.focus();
    await page.keyboard.press('Tab');
    check('Parear is next in tab order after the field', (await page.evaluate(() => document.activeElement?.textContent)) === 'Parear');
    await input.press('Enter');
    await waitFor(async () => (await dialog.getByRole('alert').count()) === 1 || (await dialog.count()) === 0, 'wrong code answer', 20_000);
    if ((await dialog.count()) === 1) {
      const err = await dialog.getByRole('alert').innerText();
      check('uniform refusal message', err === 'Código inválido ou expirado. Confira a notificação ou gere um novo código.', err);
      check('input cleared after a refusal', (await input.inputValue()) === '');
      await shot(page, '13-pairing-error.png');
    }
    await page.keyboard.press('Escape');
    check('Esc does not dismiss pairing', (await dialog.count()) === 1);
  } catch (e) {
    exitCode = 1;
    log('ERROR', e instanceof Error ? e.stack : e);
  } finally {
    await app2?.close().catch(() => {});
    daemon.stdin.end();
    await waitFor(async () => daemon.exitCode !== null, 'external daemon exit', 15_000).catch(() => daemon.kill());
  }
}

const failed = results.filter((r) => !r.ok);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}; screenshots in ${shots}`);
assert.ok(results.length > 0);
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
process.exit(failed.length > 0 || exitCode ? 1 : 0);
