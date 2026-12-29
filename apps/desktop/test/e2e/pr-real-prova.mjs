// REAL proof (touches GitHub): the "Mudanças" panel pushes an isolated branch to the real remote and opens a real Pull
// Request through its click cards, on the user's own repository j0n777/jarbas. The test PR and branch are ALWAYS closed
// and deleted at the end (cleanup runs even on failure). Not part of `e2e:all` (the "-prova" suffix) and not of `pnpm test`.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/pr-real-prova.mjs [screenshotDir]
//
// GitHub writes (only these): push of ONE test branch, ONE PR (draft), its closing comment + close, the branch deletion.
// Never merges, never touches main, never forces. The app runs on a temporary --data-dir (never the real profile).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';
import { seedVoiceSetupDone } from './seed-voice.mjs';

const REPO = 'j0n777/jarbas';
const REMOTE_URL = `https://github.com/${REPO}.git`;
const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../..');
const repoRoot = path.resolve(appDir, '../..');
const win32 = process.platform === 'win32';
const shots = path.resolve(process.argv[2] ?? process.env.JARBAS_E2E_SHOTS ?? path.join(os.tmpdir(), 'jarbas-pr-real-shots'));
fs.mkdirSync(shots, { recursive: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-prreal-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
const cloneDir = path.join(tmp, 'clone');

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
/** Runs a program; never throws and never echoes its arguments (they may hold the commit identity). */
const run = (cmd, args, cwd) => {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const git = (cwd, args) => {
  const r = run('git', ['-c', 'commit.gpgsign=false', ...args], cwd);
  if (!r.ok) throw new Error(`git ${args[0]} (in ${path.basename(cwd)}) failed: ${r.err.slice(0, 300)}`);
  return r.out;
};

// ---- fixture: a full local clone of this repository, origin pointed at the real GitHub remote ----
git(tmp, ['clone', '--no-hardlinks', '--branch', 'main', repoRoot, cloneDir]);
git(cloneDir, ['remote', 'set-url', 'origin', REMOTE_URL]);
// the commit identity = the last commit author of the repo (values are never printed)
const ident = run('git', ['log', '-1', '--format=%an%n%ae'], repoRoot).out.split('\n');
git(cloneDir, ['config', 'user.name', ident[0]]);
git(cloneDir, ['config', 'user.email', ident[1]]);
// Pins origin/main to what GitHub has (so the PR base is the real main); read-only fetch.
const fetched = run('git', ['fetch', 'origin', 'main'], cloneDir);
if (!fetched.ok) throw new Error(`could not read ${REPO} main from GitHub: ${fetched.err.slice(0, 200)}`);
git(cloneDir, ['remote', 'set-head', 'origin', 'main']);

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
let branch = '';
let wtPath = '';
let prUrl = '';
const stamp = Date.now();
const proofFile = `docs/prova-pr-${stamp}.md`;
const app = await electron.launch({
  executablePath: electronPath,
  args: [appDir, '--data-dir', dataDir, '--mute-audio'],
  cwd: repoRoot,
  env: { ...process.env, JARBAS_TEST_BRAIN: 'scripted', JARBAS_TEST_VOICE: 'fake', JARBAS_TEST_HUD: 'single' },
});
pids.set('electron-main', app.process().pid);
try {
  await app.firstWindow();
  const page = await waitFor(async () => app.windows().find((w) => w.url().includes('index.html')), 'canvas window', 60_000);
  await page.setViewportSize({ width: 1400, height: 900 }).catch(() => {});
  await page.waitForSelector('.jc-canvas');
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 60_000 });
  pids.set('jarbasd', JSON.parse(fs.readFileSync(runtime, 'utf8')).pid);

  const dialog = page.locator('[role="dialog"][aria-modal="true"]');
  // register like the dialog does: the native picker is stubbed in main, then register_project (the daemon only accepts a picked folder)
  await app.evaluate(({ dialog: d }, folder) => {
    d.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, cloneDir);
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
  const reg = await request(page, { type: 'register_project', root: cloneDir, name: 'e2e-prreal' });
  check('project registered through the daemon', reg.error === undefined, JSON.stringify(reg.error ?? reg.result).slice(0, 200));

  await page.mouse.click(200, 700);
  await page.keyboard.press('Control+n');
  await waitFor(async () => (await dialog.count()) === 1 && (await dialog.locator('h2').innerText()) === 'Nova sessão', 'new session dialog');
  await waitFor(async () => (await dialog.locator('select option', { hasText: 'e2e-prreal' }).count()) === 1, 'the project is listed');
  await dialog.locator('select').selectOption({ label: await dialog.locator('select option', { hasText: 'e2e-prreal' }).innerText() });
  await dialog.getByRole('radio', { name: /Shell/ }).check();
  await dialog.getByText('Mais opções').click();
  await dialog.getByLabel('Título').fill('real pr proof');
  const isoBox = dialog.getByLabel(/Ramo isolado/);
  await waitFor(async () => (await isoBox.count()) === 1, 'the "Ramo isolado" option is offered');
  await isoBox.check();
  await dialog.getByRole('button', { name: 'Criar sessão' }).click();
  await waitFor(async () => (await dialog.count()) === 0, 'dialog closes', 60_000);
  const win = page.locator('[data-window]', { hasText: 'real pr proof' });
  await waitFor(async () => (await win.locator('.jw-badge', { hasText: 'rodando' }).count()) === 1, 'shell running', 60_000);
  await waitFor(async () => (await win.locator('.jw-worktree').count()) === 1, 'worktree badge');
  const list = await request(page, { type: 'list_sessions' });
  const info = (list.result?.sessions ?? list.result ?? []).find((s) => s.title === 'real pr proof');
  const wt = info?.worktree;
  wtPath = wt?.path ?? '';
  branch = wt?.branch ?? '';
  check('isolated worktree and branch created', !!wt && fs.existsSync(wtPath) && branch !== '' && branch !== 'main', branch);

  // ---- one harmless file, committed through the panel ----
  fs.mkdirSync(path.join(wtPath, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(wtPath, proofFile), 'Automated proof of the Jarbas PR card; this file is never merged.\n');
  await win.locator('[data-ui="changes"]').click();
  const panel = page.locator('[data-ui="changes-panel"]');
  await waitFor(async () => (await panel.count()) === 1, 'changes panel');
  await waitFor(async () => (await panel.locator('.jch-name', { hasText: `prova-pr-${stamp}.md` }).count()) >= 1, 'proof file listed');
  await panel.locator('#jch-message').fill('test: prova do cartao de PR do Jarbas');
  const commitBtn = panel.getByRole('button', { name: /^Commit \(\d+\)$/ });
  check('Commit button counts exactly 1 file', (await commitBtn.innerText()) === 'Commit (1)', await commitBtn.innerText());
  await commitBtn.click();
  await waitFor(async () => /Commit [0-9a-f]{10} feito com 1 arquivo/.test(await panel.locator('.jch-ok').innerText().catch(() => '')), 'commit done');
  const sha = git(wtPath, ['rev-parse', 'HEAD']);
  check('commit through the panel holds only the proof file', git(wtPath, ['show', '--name-only', '--format=', 'HEAD']).trim() === proofFile, proofFile);
  check('branch is not on GitHub before the push card click', run('git', ['ls-remote', 'origin', `refs/heads/${branch}`], cloneDir).out === '');

  // ---- push card ----
  const card = panel.locator('[role="alertdialog"]');
  await panel.locator('[data-ui="git-push"]').click();
  await waitFor(async () => (await card.count()) === 1, 'push card');
  const pushCardText = await card.locator('.jch-card-text').innerText();
  check('push card names the branch, 1 commit and origin', pushCardText.includes(branch) && /1 commit/.test(pushCardText) && /origin/.test(pushCardText), pushCardText);
  await page.screenshot({ path: path.join(shots, 'prreal-01-push-card.png') });
  check('nothing on GitHub before the card click', run('git', ['ls-remote', 'origin', `refs/heads/${branch}`], cloneDir).out === '');
  await card.getByRole('button', { name: 'Confirmar envio' }).click();
  await waitFor(async () => /Enviei 1 commit/.test(await panel.locator('.jch-ok').innerText().catch(() => '')), 'push done', 120_000);
  const pushNote = await panel.locator('.jch-ok').innerText();
  const lsRemote = run('git', ['ls-remote', 'origin', `refs/heads/${branch}`], cloneDir).out;
  check('PUSH: git ls-remote origin <branch> shows the commit on GitHub', lsRemote.startsWith(sha), `${pushNote} | ${lsRemote}`);
  await page.screenshot({ path: path.join(shots, 'prreal-02-pushed.png') });

  // ---- PR card ----
  await panel.locator('#jch-pr-title').fill('test: prova do cartão de PR do Jarbas (pode fechar)');
  await panel.locator('#jch-pr-body').fill('PR de teste automático do Jarbas (prova do cartão de PR). Será fechado em seguida; não fazer merge.');
  const draftBox = panel.getByLabel(/rascunho \(draft\)/);
  await draftBox.check();
  const prBtn = panel.locator('[data-ui="git-pr"]');
  await waitFor(async () => prBtn.isEnabled(), 'PR button enabled', 15_000);
  await prBtn.click();
  await waitFor(async () => (await card.count()) === 1 || (await panel.locator('.jw-error').count()) > 0, 'PR card or error', 60_000);
  const prErr = (await panel.locator('.jw-error').count()) > 0 ? await panel.locator('.jw-error').last().innerText() : '';
  if (prErr !== '') throw new Error(`PR request refused: ${prErr}`);
  const prCardText = await card.locator('.jch-card-text').innerText();
  check('PR card (draft) names branch, main, repository and title', prCardText.includes('(rascunho)') && prCardText.includes(branch) && prCardText.includes('"main"') && prCardText.includes(REPO), prCardText);
  await page.screenshot({ path: path.join(shots, 'prreal-03-pr-card.png') });
  await card.getByRole('button', { name: 'Confirmar PR' }).click();
  await waitFor(async () => /Pull request aberto/.test(await panel.locator('.jch-ok').innerText().catch(() => '')), 'PR opened', 120_000);
  const prNote = await panel.locator('.jch-ok').innerText();
  prUrl = (prNote.match(/https:\/\/github\.com\/\S+\/pull\/\d+/) ?? [''])[0];
  check('PR: the app shows the PR URL', prUrl.startsWith(`https://github.com/${REPO}/pull/`), prNote);
  await page.screenshot({ path: path.join(shots, 'prreal-04-pr-opened.png') });

  // ---- independent verification with gh ----
  const view = run('gh', ['pr', 'view', prUrl, '--json', 'state,isDraft,title,headRefName,baseRefName'], cloneDir);
  log('gh pr view (before closing):', view.out);
  let v = {};
  try {
    v = JSON.parse(view.out);
  } catch {
    /* reported by the check below */
  }
  check('gh pr view: OPEN draft, base main, head = isolated branch, title as typed', v.state === 'OPEN' && v.isDraft === true && v.baseRefName === 'main' && v.headRefName === branch && v.title === 'test: prova do cartão de PR do Jarbas (pode fechar)', view.out);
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

  // ---- cleanup on GitHub: ALWAYS, serial, >= 1 s apart ----
  if (prUrl !== '') {
    const c = run('gh', ['pr', 'close', prUrl, '--comment', 'Prova automática concluída; fechando.'], cloneDir);
    check('cleanup: PR closed', c.ok, c.ok ? prUrl : c.err.slice(0, 200));
    await sleep(1500);
  }
  if (branch !== '') {
    const remoteHas = run('git', ['ls-remote', 'origin', `refs/heads/${branch}`], cloneDir).out !== '';
    if (remoteHas) {
      const d = run('git', ['push', 'origin', '--delete', branch], cloneDir);
      check('cleanup: remote branch deleted', d.ok, d.ok ? branch : d.err.slice(0, 200));
      await sleep(1500);
    }
    check('cleanup verified: branch gone from GitHub', run('git', ['ls-remote', 'origin', `refs/heads/${branch}`], cloneDir).out === '', branch);
  }
  if (prUrl !== '') {
    const after = run('gh', ['pr', 'view', prUrl, '--json', 'state,isDraft,title,headRefName,baseRefName'], cloneDir);
    log('gh pr view (after closing):', after.out);
    let st = {};
    try {
      st = JSON.parse(after.out);
    } catch {
      /* reported below */
    }
    check('cleanup verified: PR is CLOSED', st.state === 'CLOSED', after.out);
  }
}

const failed = results.filter((r) => !r.ok);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}; screenshots in ${shots}`);
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
process.exit(failed.length > 0 || exitCode ? 1 : 0);
