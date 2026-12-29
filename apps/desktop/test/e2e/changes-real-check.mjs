// Real proof of an isolated-branch session through the "Mudanças" panel to a real git remote (a LOCAL BARE repository,
// never GitHub): the app (main, preload, bridge, supervised jarbasd) on a temporary --data-dir, real git, real worktree.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/changes-real-check.mjs [screenshotDir]
//
// Flow: temp repo + bare `origin` -> register the project -> Nova sessão (Shell, "Ramo isolado") -> the daemon made a
// worktree and a branch -> files written in the session folder (incl. a `.env`) -> "Mudanças": diff, the secret is
// hidden with its reason -> commit through the panel -> "Enviar (push)": the card -> real click -> the bare repo has the
// commit. Refusals: (a) `.env` hidden and not committed, (b) an isolated session standing on the main branch is not
// pushed (button and daemon), (c) HEAD moved after the card -> the stale card is refused, (d) stopping/removing with
// uncommitted changes keeps the worktree. "Abrir PR" on a non-GitHub remote: the PT-BR message is recorded (no PR is
// ever created). Needs a display and git; not part of `pnpm test`.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';
import { seedVoiceSetupDone } from './seed-voice.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../..');
const repoRoot = path.resolve(appDir, '../..');
const win32 = process.platform === 'win32';
const shots = path.resolve(process.argv[2] ?? process.env.JARBAS_E2E_SHOTS ?? path.join(os.tmpdir(), 'jarbas-changes-real-shots'));
fs.mkdirSync(shots, { recursive: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-changes-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
const repoDir = path.join(tmp, 'work-repo');
const bareDir = path.join(tmp, 'origin.git');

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
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
const forceKill = (pid) => {
  if (!alive(pid)) return;
  if (win32) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
};
/** git with a clean, identity-pinned environment (never the user's global config for identity). */
const git = (cwd, args, { allowFail = false } = {}) => {
  const r = spawnSync('git', ['-c', 'user.name=E2E', '-c', 'user.email=e2e@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });
  if (!allowFail && r.status !== 0) throw new Error(`git ${args.join(' ')} (in ${cwd}) failed: ${r.stderr || r.stdout}`);
  return (r.stdout ?? '').trim();
};
const bareGit = (args) => git(tmp, ['--git-dir', bareDir, ...args], { allowFail: true });

// ---- fixture: a repo with one commit and a local bare origin that already has main ----
fs.mkdirSync(repoDir, { recursive: true });
git(repoDir, ['init', '-b', 'main']);
// the daemon's own git needs an identity to commit (this machine may have no global one): a repo-local, fixture-only one
git(repoDir, ['config', 'user.name', 'E2E Fixture']);
git(repoDir, ['config', 'user.email', 'e2e@example.invalid']);
fs.writeFileSync(path.join(repoDir, 'README.md'), '# fixture\n');
git(repoDir, ['add', 'README.md']);
git(repoDir, ['commit', '-m', 'initial commit']);
git(tmp, ['init', '--bare', '-b', 'main', bareDir]);
git(repoDir, ['remote', 'add', 'origin', bareDir]);
git(repoDir, ['push', '-u', 'origin', 'main']);
git(repoDir, ['remote', 'set-head', 'origin', 'main']);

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

const runtime = path.join(dataDir, 'run', 'daemon.json');
const pids = new Map();
let exitCode = 0;
const app = await electron.launch({
  executablePath: electronPath,
  args: [appDir, '--data-dir', dataDir, '--mute-audio'],
  cwd: repoRoot,
  env: { ...process.env, JARBAS_TEST_BRAIN: 'scripted', JARBAS_TEST_VOICE: 'fake', JARBAS_TEST_HUD: 'single' },
});
pids.set('electron-main', app.process().pid);
try {
  await app.firstWindow();
  // the canvas is found by its URL: with two displays another window (the HUD) could be the first
  const page = await waitFor(async () => app.windows().find((w) => w.url().includes('index.html')), 'canvas window', 60_000);
  await page.setViewportSize({ width: 1400, height: 900 }).catch(() => {});
  await page.waitForSelector('.jc-canvas');
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 60_000 });
  pids.set('jarbasd', JSON.parse(fs.readFileSync(runtime, 'utf8')).pid);

  const dialog = page.locator('[role="dialog"][aria-modal="true"]');
  // ---- register the temp repo like the register dialog does: native picker stubbed in main, then register_project.
  // (The daemon already knows a default project, so the dialog has no "Registrar projeto" shortcut here.)
  await app.evaluate(({ dialog: d }, folder) => {
    d.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, repoDir);
  await page.evaluate(() => new Promise((resolve) => {
    const off = window.jarbas.on((m) => {
      if (m.type === 'response' && m.id === 'e2e:pick') {
        off();
        resolve(m);
      }
    });
    window.jarbas.send({ type: 'pick-folder', id: 'e2e:pick' });
  }));
  const reg = await request(page, { type: 'register_project', root: repoDir, name: 'e2e-changes' });
  check('project registered through the daemon (picked folder)', reg.error === undefined, JSON.stringify(reg.error ?? reg.result).slice(0, 200));

  // ---- Nova sessão: Shell with "Ramo isolado" ----
  await page.mouse.click(200, 700);
  await page.keyboard.press('Control+n');
  await waitFor(async () => (await dialog.count()) === 1 && (await dialog.locator('h2').innerText()) === 'Nova sessão', 'new session dialog');
  await waitFor(async () => (await dialog.locator('select option', { hasText: 'e2e-changes' }).count()) === 1, 'the project is listed');
  await dialog.locator('select').selectOption({ label: await dialog.locator('select option', { hasText: 'e2e-changes' }).innerText() });
  await dialog.getByRole('radio', { name: /Shell/ }).check();
  await dialog.getByText('Mais opções').click();
  await dialog.getByLabel('Título').fill('real isolated');
  const isoBox = dialog.getByLabel(/Ramo isolado/);
  await waitFor(async () => (await isoBox.count()) === 1, 'the "Ramo isolado" option is offered for a git project');
  await isoBox.check();
  await dialog.getByRole('button', { name: 'Criar sessão' }).click();
  await waitFor(async () => (await dialog.count()) === 0, 'dialog closes', 60_000);
  const win = page.locator('[data-window]', { hasText: 'real isolated' });
  await waitFor(async () => (await win.locator('.jw-badge', { hasText: 'rodando' }).count()) === 1, 'shell running', 60_000);
  const badge = await waitFor(async () => (await win.locator('.jw-worktree').count()) === 1 && (await win.locator('.jw-worktree').innerText()), 'worktree badge');
  const list = await request(page, { type: 'list_sessions' });
  const info = (list.result?.sessions ?? list.result ?? []).find((s) => s.title === 'real isolated');
  const wt = info?.worktree;
  check('the daemon made a worktree for the session', !!wt && fs.existsSync(wt.path) && fs.existsSync(path.join(wt.path, 'README.md')), JSON.stringify(wt));
  const branch = wt?.branch ?? '';
  const wtList = git(repoDir, ['worktree', 'list', '--porcelain']).replace(/\\/g, '/');
  check('git lists the worktree of the session', wtList.includes(wt.path.replace(/\\/g, '/')), wt.path);
  check('the isolated branch exists in the repository and differs from main', git(repoDir, ['branch', '--list', branch]).includes(branch) && branch !== 'main', branch);
  check('the window shows "ramo isolado: <ramo>"', badge === `ramo isolado: ${branch}`, badge);
  check('the project folder itself is untouched (still main, clean)', git(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD']) === 'main' && git(repoDir, ['status', '--porcelain']) === '');
  await page.screenshot({ path: path.join(shots, 'changes-01-session-isolated.png') });

  // ---- write files in the session folder: a real change, a new file and a secret-looking file ----
  fs.writeFileSync(path.join(wt.path, 'README.md'), '# fixture\n\nchanged inside the isolated branch\n');
  fs.writeFileSync(path.join(wt.path, 'notes.txt'), 'first note\n');
  fs.writeFileSync(path.join(wt.path, '.env'), 'API_KEY=not-a-real-key-e2e-fixture\n');

  // ---- the Changes panel ----
  await win.locator('[data-ui="changes"]').click();
  const panel = page.locator('[data-ui="changes-panel"]');
  await waitFor(async () => (await panel.count()) === 1, 'changes panel');
  await waitFor(async () => (await panel.locator('.jch-file').count()) >= 3, 'three files listed');
  const names = await panel.locator('.jch-name').allInnerTexts();
  check('the panel lists README.md, notes.txt and .env', ['README.md', 'notes.txt', '.env'].every((n) => names.includes(n)), names.join(', '));
  check('the panel says it is an isolated branch', (await panel.locator('.jch-meta').innerText()).includes('ramo isolado') && (await panel.locator('.jch-meta').innerText()).includes(branch), await panel.locator('.jch-meta').innerText());
  await panel.locator('.jch-name', { hasText: 'README.md' }).click();
  await waitFor(async () => (await panel.locator('.jch-diff').innerText()).includes('changed inside the isolated branch'), 'diff of README.md');
  check('the diff of README.md is shown', true);
  await page.screenshot({ path: path.join(shots, 'changes-02-panel-diff.png') });

  // (a) the secret-looking file: hidden with its reason, unchecked/disabled, content hidden
  const envRow = panel.locator('.jch-file', { has: page.locator('.jch-name', { hasText: /^\.env$/ }) });
  const envWarn = await envRow.locator('.jch-warn').innerText();
  check('(a) .env is flagged with its reason ("nome de segredo: fica fora do commit")', envWarn.includes('nome de segredo') && envWarn.includes('fora do commit'), envWarn);
  check('(a) .env checkbox is disabled and unchecked', (await envRow.locator('input[type=checkbox]').isDisabled()) && !(await envRow.locator('input[type=checkbox]').isChecked()));
  await envRow.locator('.jch-name').click();
  await waitFor(async () => (await panel.locator('.jch-diff').innerText()).includes('Conteúdo oculto'), 'hidden content note');
  const envDiff = await panel.locator('.jch-diff').innerText();
  check('(a) the content of .env is not shown ("Conteúdo oculto: o nome parece de um segredo.")', envDiff.includes('o nome parece de um segredo') && !envDiff.includes('not-a-real-key'), envDiff);
  await page.screenshot({ path: path.join(shots, 'changes-03-secret-hidden.png') });

  // ---- commit locally through the panel ----
  const msg = panel.locator('#jch-message');
  await msg.fill('e2e: add notes and change the readme');
  const commitBtn = panel.getByRole('button', { name: /^Commit \(\d+\)$/ });
  check('the Commit button counts only the 2 non-secret files', (await commitBtn.innerText()) === 'Commit (2)', await commitBtn.innerText());
  await commitBtn.click();
  await waitFor(async () => /Commit [0-9a-f]{10} feito com 2 arquivo/.test(await panel.locator('.jch-ok').innerText().catch(() => '')), 'commit done');
  const commitNote = await panel.locator('.jch-ok').innerText();
  check('commit through the panel', true, commitNote);
  const sha1 = git(wt.path, ['rev-parse', 'HEAD']);
  const files1 = git(wt.path, ['show', '--name-only', '--format=', 'HEAD']).split('\n').map((s) => s.trim()).filter(Boolean).sort();
  check('(a) the commit holds README.md and notes.txt and NOT .env', JSON.stringify(files1) === JSON.stringify(['README.md', 'notes.txt']) && git(wt.path, ['ls-files', '.env']) === '', files1.join(','));
  check('(a) .env is still on disk, untracked, after the commit', fs.existsSync(path.join(wt.path, '.env')) && git(wt.path, ['status', '--porcelain']).includes('?? .env'));
  check('nothing reached the remote yet', bareGit(['rev-parse', '--verify', '-q', `refs/heads/${branch}`]) === '');
  // the daemon, asked directly for the secret file, must not commit it either
  const direct = await request(page, { type: 'git_commit', sessionId: info.id, message: 'e2e: try the secret', paths: ['.env'] });
  check('(a) asking the daemon to commit .env by path is refused or ignored', direct.error !== undefined || (direct.result?.committed ?? 0) === 0, JSON.stringify(direct.error ?? direct.result).slice(0, 300));
  check('(a) .env still not tracked after that attempt', git(wt.path, ['ls-files', '.env']) === '' && git(wt.path, ['rev-parse', 'HEAD']) === sha1);

  // ---- push: first click -> card -> real click on the card ----
  const pushBtn = panel.locator('[data-ui="git-push"]');
  await pushBtn.click();
  const card = panel.locator('[role="alertdialog"]');
  await waitFor(async () => (await card.count()) === 1, 'push card');
  const cardText = await card.locator('.jch-card-text').innerText();
  check('the push card names the branch, 1 commit and the origin', cardText.includes(branch) && /1 commit/.test(cardText) && /origin/.test(cardText), cardText);
  await page.screenshot({ path: path.join(shots, 'changes-04-push-card.png') });
  check('nothing was pushed before the card click', bareGit(['rev-parse', '--verify', '-q', `refs/heads/${branch}`]) === '');
  await card.getByRole('button', { name: 'Confirmar envio' }).click();
  await waitFor(async () => /Enviei 1 commit/.test(await panel.locator('.jch-ok').innerText().catch(() => '')), 'push done');
  const pushNote = await panel.locator('.jch-ok').innerText();
  const remoteLog = bareGit(['log', '--format=%H %s', branch]);
  check('PUSH: the commit reached the bare origin (git --git-dir <bare> log <branch>)', remoteLog.includes(sha1) && remoteLog.includes('e2e: add notes and change the readme'), `${pushNote} | ${remoteLog.split('\n')[0]}`);
  check('PUSH: origin/main untouched by the push', bareGit(['log', '--format=%s', 'main']) === 'initial commit', bareGit(['log', '--format=%s', 'main']));
  check('PUSH: .env is not in the remote branch tree', bareGit(['ls-tree', '-r', '--name-only', branch]).split('\n').every((n) => n !== '.env'), bareGit(['ls-tree', '-r', '--name-only', branch]));
  await page.screenshot({ path: path.join(shots, 'changes-05-pushed.png') });

  // ---- PR on a non-GitHub remote: only the message the app gives (no PR is created) ----
  await panel.locator('#jch-pr-title').fill('e2e pull request');
  const prBtn = panel.locator('[data-ui="git-pr"]');
  // enabled once the status reload that follows the push is over (the button is disabled while the panel is busy)
  const prEnabled = await waitFor(async () => prBtn.isEnabled(), 'PR button enabled', 10_000).catch(() => false);
  let prMessage = '(the PR button was disabled)';
  if (prEnabled) {
    await prBtn.click();
    await waitFor(async () => (await panel.locator('.jw-error').count()) > 0 || (await card.count()) > 0, 'PR answer');
    prMessage = (await panel.locator('.jw-error').count()) > 0 ? await panel.locator('.jw-error').last().innerText() : `A CARD APPEARED: ${await card.locator('.jch-card-text').innerText()}`;
  }
  check('PR on a local (non-GitHub) remote: refused with a clear PT-BR message and no card', prEnabled && (await card.count()) === 0 && /GitHub|gh/.test(prMessage), prMessage);
  log('PR message:', prMessage);
  await page.screenshot({ path: path.join(shots, 'changes-06-pr-refused.png') });

  // (c) a second commit, a new card, HEAD moves, then the click on the stale card
  fs.writeFileSync(path.join(wt.path, 'notes2.txt'), 'second note\n');
  await panel.getByRole('button', { name: 'Atualizar' }).click();
  await waitFor(async () => (await panel.locator('.jch-name', { hasText: 'notes2.txt' }).count()) === 1, 'notes2 listed');
  await msg.fill('e2e: second commit');
  await waitFor(async () => (await panel.getByRole('button', { name: /^Commit \(\d+\)$/ }).isEnabled()), 'commit enabled');
  await panel.getByRole('button', { name: /^Commit \(\d+\)$/ }).click();
  await waitFor(async () => /Commit [0-9a-f]{10} feito/.test(await panel.locator('.jch-ok').innerText().catch(() => '')), 'second commit done');
  const sha2 = git(wt.path, ['rev-parse', 'HEAD']);
  await pushBtn.click();
  await waitFor(async () => (await card.count()) === 1, 'second push card');
  git(wt.path, ['commit', '--allow-empty', '-m', 'e2e: HEAD moved behind the card']);
  const sha3 = git(wt.path, ['rev-parse', 'HEAD']);
  await card.getByRole('button', { name: 'Confirmar envio' }).click();
  await waitFor(async () => (await panel.locator('.jw-error').count()) > 0, 'stale card refusal');
  const staleMsg = await panel.locator('.jw-error').last().innerText();
  check('(c) after HEAD moved, the stale card is refused ("algo mudou desde que o cartão foi mostrado")', /algo mudou desde que o cartão foi mostrado/.test(staleMsg), staleMsg);
  check('(c) nothing of the stale card reached the remote', !bareGit(['log', '--format=%H', branch]).includes(sha2) && !bareGit(['log', '--format=%H', branch]).includes(sha3), bareGit(['log', '--format=%s', branch]).split('\n').join(' | '));
  await page.screenshot({ path: path.join(shots, 'changes-07-stale-card-refused.png') });
  // a new card for the new HEAD works (so the refusal was about the card, not the push)
  await pushBtn.click();
  await waitFor(async () => (await card.count()) === 1, 'fresh push card');
  const freshText = await card.locator('.jch-card-text').innerText();
  await card.getByRole('button', { name: 'Confirmar envio' }).click();
  await waitFor(async () => /Enviei \d+ commit/.test(await panel.locator('.jch-ok').innerText().catch(() => '')), 'fresh push done');
  const remote2 = bareGit(['log', '--format=%H', branch]);
  check('(c) a fresh card for the new HEAD pushes both commits', remote2.includes(sha2) && remote2.includes(sha3) && /2 commits/.test(freshText), freshText);

  // (b) the isolated session standing on the main branch: no push, button blocked, daemon refuses (with and without "direto")
  await panel.getByRole('button', { name: 'Fechar', exact: true }).click();
  await waitFor(async () => (await panel.count()) === 0, 'panel closed');
  git(repoDir, ['switch', '-c', 'work-elsewhere']); // frees `main` so the worktree can stand on it
  git(wt.path, ['switch', 'main']);
  fs.writeFileSync(path.join(wt.path, 'on-main.txt'), 'a commit on main from the isolated session\n');
  git(wt.path, ['add', 'on-main.txt']);
  git(wt.path, ['commit', '-m', 'e2e: commit on main inside the worktree']);
  const mainBefore = bareGit(['rev-parse', 'refs/heads/main']);
  await win.locator('[data-ui="changes"]').click();
  await waitFor(async () => (await panel.count()) === 1 && (await panel.locator('.jch-meta').innerText().catch(() => '')).includes('ramo main'), 'panel on main');
  check('(b) the panel says the isolated branch is the main branch and does not send from it', (await panel.getByText('o Jarbas não envia daí').count()) === 1 && (await panel.locator('[data-ui="git-push"]').isDisabled()));
  await page.screenshot({ path: path.join(shots, 'changes-08-main-refused.png') });
  await panel.getByRole('button', { name: 'Fechar', exact: true }).click();
  const r1 = await request(page, { type: 'git_push', sessionId: info.id });
  const r2 = await request(page, { type: 'git_push', sessionId: info.id, direto: true });
  const e1 = JSON.stringify(r1.error ?? r1.result);
  const e2 = JSON.stringify(r2.error ?? r2.result);
  check('(b) daemon refuses push of the isolated session on main', r1.error !== undefined && /ramo isolado/.test(e1) && /não envia/.test(e1), e1.slice(0, 300));
  check('(b) daemon refuses it even with "direto"', r2.error !== undefined && /ramo isolado/.test(e2) && /não envia/.test(e2), e2.slice(0, 300));
  check('(b) origin/main did not move', bareGit(['rev-parse', 'refs/heads/main']) === mainBefore, mainBefore);
  git(wt.path, ['switch', branch]);

  // (d) uncommitted work + stop the session + remove the isolated branch: refused, the folder stays
  fs.writeFileSync(path.join(wt.path, 'notes.txt'), 'first note\nuncommitted edit\n');
  await win.locator('.jw-red').click();
  // the stop confirmation is a portal dialog above the island, not inside the window
  const confirm = page.locator('[role="alertdialog"]', { hasText: 'Parar a sessão' });
  await waitFor(async () => (await confirm.count()) === 1, 'stop confirm');
  await confirm.getByRole('button', { name: 'Parar' }).click();
  await waitFor(async () => (await win.locator('.jw-red[aria-label="Fechar a janela"]').count()) === 1, 'session stopped', 30_000);
  check('(d) stopping the session did not remove the worktree', fs.existsSync(wt.path) && fs.readFileSync(path.join(wt.path, 'notes.txt'), 'utf8').includes('uncommitted edit'));
  await win.locator('[data-ui="remove-worktree"]').click();
  await win.getByRole('button', { name: 'Remover', exact: true }).click();
  await waitFor(async () => (await win.locator('.jw-worktree-error').count()) === 1, 'removal refusal');
  const rmMsg = await win.locator('.jw-worktree-error').innerText();
  check('(d) "Remover ramo isolado" with uncommitted changes is refused (message says what is pending)', /mudança não salva|não salva/.test(rmMsg), rmMsg);
  check('(d) the worktree and the branch are still there', fs.existsSync(wt.path) && git(repoDir, ['branch', '--list', branch]).includes(branch) && fs.existsSync(path.join(wt.path, '.env')), wt.path);
  await page.screenshot({ path: path.join(shots, 'changes-09-remove-refused.png') });
  await win.locator('.jw-red').click();
  await waitFor(async () => (await win.count()) === 0, 'window closed');
  check('(d) closing the window kept the worktree on disk too', fs.existsSync(wt.path));
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
  for (const [i, w] of app.windows().entries()) {
    log('window', i, w.url());
    await w.screenshot({ path: path.join(shots, `error-${i}.png`) }).catch(() => {});
  }
} finally {
  await app.close().catch(() => {});
  const gone = await waitFor(async () => !fs.existsSync(runtime), 'run/daemon.json removed', 20_000).catch(() => false);
  check('run/daemon.json removed after quit', !!gone);
  const dead = await waitFor(async () => [...pids.values()].every((p) => !alive(p)), 'processes exit', 20_000).catch(() => false);
  check('no tracked process left (electron, jarbasd)', !!dead);
  for (const [, p] of pids) forceKill(p);
}

const failed = results.filter((r) => !r.ok);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}; screenshots in ${shots}`);
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
process.exit(failed.length > 0 || exitCode ? 1 : 0);
