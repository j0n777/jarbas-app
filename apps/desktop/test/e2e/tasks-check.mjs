// End-to-end check of Plan 3M-2: tasks, frames, the island, the Obsidian export and a restart, with the scripted brain.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/tasks-check.mjs [screenshotDir]
//
// The real app (main, preload, bridge, supervised jarbasd) on a temporary --data-dir (never the real %APPDATA%), real
// shells, JARBAS_TEST_BRAIN=scripted (a deterministic test brain calling the daemon's real MCP tools: no model, no cost).
// The native folder picker is stubbed from the test through Playwright's main-process `app.evaluate` (the same hook as
// dialogs-check; nothing in the app's code changes): the bridge only forwards folders it returned. Needs a display.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';
import { canvasWindow } from './canvas-window.mjs';
import { seedVoiceSetupDone } from './seed-voice.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../..');
const repoRoot = path.resolve(appDir, '../..');
const win32 = process.platform === 'win32';
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-tasks-shots'));
fs.mkdirSync(shots, { recursive: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
const projectDir = path.join(tmp, 'proj');
const vault = path.join(tmp, 'cofre');
fs.mkdirSync(path.join(projectDir, '.git'), { recursive: true });
fs.writeFileSync(path.join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
fs.mkdirSync(vault);
const runtime = path.join(dataDir, 'run', 'daemon.json');

/** The second task's title: an image embed and an inline code span that the export must leave inert. */
const TITLE2 = 'Revisar `deploy` ![x](http://e)';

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
/** Like waitFor, but a timeout is a false result (for checks that assert the awaited state themselves). */
const reached = (fn, what, timeoutMs) => waitFor(fn, what, timeoutMs).catch(() => false);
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
/** `inner` lies inside `outer` (screen boxes, 1 px tolerance). */
const inside = (inner, outer) =>
  !!inner &&
  !!outer &&
  inner.x >= outer.x - 1 &&
  inner.y >= outer.y - 1 &&
  inner.x + inner.width <= outer.x + outer.width + 1 &&
  inner.y + inner.height <= outer.y + outer.height + 1;
const overlap = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const samePos = (a, b) => Math.abs(a.x - b.x) <= 1 && Math.abs(a.y - b.y) <= 1;
const box = (b) => (b ? `${Math.round(b.x)},${Math.round(b.y)} ${Math.round(b.width)}x${Math.round(b.height)}` : 'none');

const pids = new Map(); // label -> pid
let launches = 0;
async function launch() {
  const a = await electron.launch({
    executablePath: electronPath,
    args: [appDir, '--data-dir', dataDir],
    cwd: repoRoot,
    env: { ...process.env, JARBAS_TEST_BRAIN: 'scripted' },
  });
  pids.set(`electron-${++launches}`, a.process().pid);
  return a;
}
async function connected(page) {
  await page.setViewportSize?.({ width: 1600, height: 1000 }).catch(() => {});
  await page.waitForSelector('.jc-canvas');
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 60_000 });
  try {
    pids.set(`jarbasd-${launches}`, JSON.parse(fs.readFileSync(runtime, 'utf8')).pid);
  } catch {
    /* tracked best effort */
  }
}
/** A daemon request from the page itself, through the same IPC as the UI. */
const request = (page, req) =>
  page.evaluate(
    (r) =>
      new Promise((resolve) => {
        const id = `e2e:${Math.random().toString(36).slice(2)}`;
        const off = window.jarbas.on((m) => {
          if (m.type === 'response' && m.id === id) {
            off();
            resolve(m);
          }
        });
        window.jarbas.send({ type: 'request', id, req: r });
      }),
    req,
  );
/** Test-only: the native folder picker (main) returns `folder` the next time the renderer asks for one. */
const stubFolder = (app, folder) =>
  app.evaluate(({ dialog }, f) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [f] });
  }, folder);
const panel = (page) => page.locator('.jd-panel');
async function say(page, text) {
  if ((await panel(page).count()) === 0) {
    await page.keyboard.press('Control+j');
    await waitFor(async () => (await panel(page).count()) === 1, 'conversation panel');
  }
  const input = page.locator('.jd-input');
  await input.fill(text);
  await input.press('Enter');
}
const jarbasTexts = (page) => panel(page).locator('.jd-msg.jb').allInnerTexts();
async function closePanel(page) {
  if ((await panel(page).count()) === 0) return;
  await page.keyboard.press('Control+j');
  await waitFor(async () => (await panel(page).count()) === 0, 'conversation panel closed');
  // After a brain turn the orb stage (a button over the middle of the canvas, with the last reply under it) stays up
  // ORB_IDLE_MS (4 s) and would take the pointer away from the windows: wait for the small idle orb before dragging.
  await waitFor(async () => (await page.locator('.jo-stage').count()) === 0, 'orb stage collapsed', 15_000);
}
const island = (page) => page.locator('[data-ui="island"]');
async function openTasksDialog(page) {
  await island(page).hover();
  await waitFor(async () => (await page.locator('[data-ui="island"].is-expanded').count()) === 1, 'island expanded');
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Tarefas', exact: true }).click();
  await waitFor(async () => (await page.locator('[role="dialog"] h2').allInnerTexts()).includes('Tarefas'), 'Tarefas dialog');
}
const frameOf = (page, title) => page.locator('.jt-frame', { hasText: title });
async function drag(page, from, to) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.mouse.up();
}
const centre = (b) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
/** Where to grab a window to drag it: its title bar, 60 px from the left edge. */
async function grabOf(win) {
  const bar = await win.locator('.jw-bar').boundingBox();
  return { x: bar.x + 60, y: bar.y + bar.height / 2 };
}
/** The pointer target that drops `win` with its centre on point `p` (grabbing it at `grab`). */
async function dropAt(win, grab, p) {
  const wb = await win.boundingBox();
  return { x: grab.x + (p.x - centre(wb).x), y: grab.y + (p.y - centre(wb).y) };
}
/** Double-click on an empty spot of the canvas: the view fits every window (the app's own gesture). */
async function fitAll(page) {
  const spot = await page.evaluate(() => {
    const canvas = document.querySelector('.jc-canvas')?.getBoundingClientRect();
    if (!canvas) return undefined;
    for (let y = canvas.top + 140; y < canvas.bottom - 140; y += 20) {
      for (let x = canvas.left + 20; x < canvas.right - 20; x += 20) {
        const el = document.elementFromPoint(x, y);
        if (el && el.closest('.jc-canvas') && !el.closest('[data-window]') && !el.closest('[data-ui]') && !el.closest('[data-frame-head]')) return { x, y };
      }
    }
    return undefined;
  });
  if (!spot) throw new Error('no empty canvas spot to double-click');
  await page.mouse.dblclick(spot.x, spot.y);
  await sleep(400);
}

/**
 * The canvas defaults to "Mosaico" (automatic tiling: a dragged window snaps back, 17/11). The frame drag and window-drop
 * checks below are about the free layout, so the script switches to "Livre" first (the mode is saved with the layout).
 */
async function freeLayout(page) {
  const toggle = page.locator('[data-ui="layout-mode"]');
  await waitFor(async () => (await toggle.count()) === 1, 'layout mode button');
  const livre = toggle.getByRole('button', { name: 'Livre' });
  if ((await livre.getAttribute('aria-pressed')) !== 'true') await livre.click();
  await waitFor(async () => (await livre.getAttribute('aria-pressed')) === 'true', 'free layout ("Livre")');
}

let exitCode = 0;
let app = await launch();
try {
  let page = await canvasWindow(app);
  await connected(page);
  log('connected');
  await freeLayout(page);

  // ---- 1. a project registered through the "Registrar projeto" dialog (picker stubbed in main) ----
  {
    const dialog = page.locator('[role="dialog"][aria-modal="true"]');
    // (The daemon already registers default projects, so "Nova sessão" has no "Registrar projeto" shortcut: Menu → Projetos.)
    await page.mouse.click(200, 400); // focus the canvas
    await island(page).hover();
    await waitFor(async () => (await page.locator('[data-ui="island"].is-expanded').count()) === 1, 'island expanded');
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Projetos', exact: true }).click();
    await waitFor(async () => (await dialog.locator('h2').innerText()) === 'Projetos', 'projects list');
    await dialog.getByRole('button', { name: 'Adicionar projeto' }).click();
    await waitFor(async () => (await dialog.locator('h2').innerText()) === 'Registrar projeto', 'register dialog');
    await stubFolder(app, projectDir);
    await dialog.getByRole('button', { name: /Escolher pasta/ }).click();
    await waitFor(async () => (await dialog.locator('.jdlg-path').count()) === 1, 'picked path shown');
    await dialog.getByLabel('Nome').fill('e2e');
    await dialog.getByRole('button', { name: 'Registrar' }).click();
    await reached(async () => (await dialog.getByText('Projeto registrado', { exact: false }).count()) === 1, 'registered', 10_000);
    const projects = await request(page, { type: 'list_projects' });
    check(
      'project registered through the picked folder',
      (await dialog.getByText('Projeto registrado', { exact: false }).count()) === 1 && projects.result.some((p) => p.name === 'e2e'),
      JSON.stringify(projects.result?.map((p) => p.name)),
    );
    await page.keyboard.press('Escape');
    await waitFor(async () => (await dialog.count()) === 0, 'register dialog closed');
  }

  // ---- 2. the brain creates a task with a linked shell ----
  await say(page, `tarefa com sessão: Corrigir login @ ${projectDir}`);
  await waitFor(async () => (await jarbasTexts(page)).some((t) => t.startsWith('ok tarefa T1')), 'task created', 30_000);
  const listed = await request(page, { type: 'list_tasks' });
  const sid1 = listed.result[0].sessionIds[0];
  check('the task has the brain-spawned session and the branch', listed.result[0].branch === 'main' && typeof sid1 === 'string', JSON.stringify(listed.result[0]).slice(0, 200));
  await closePanel(page);
  const frame = frameOf(page, 'Corrigir login');
  await waitFor(async () => (await frame.count()) === 1, 'frame');
  const w1 = page.locator(`[data-window="${sid1}"]`);
  await waitFor(async () => (await w1.count()) === 1, 'window 1');
  check('the frame surrounds the task window', inside(await w1.boundingBox(), await frame.boundingBox()));
  check('the frame shows project · branch and the status', /e2e · main/.test(await frame.innerText()) && /a fazer/.test(await frame.innerText()), await frame.innerText());
  await reached(async () => (await island(page).innerText()).includes('● 1 tarefa · 0 aguardando'), 'island count', 5_000);
  check('the island shows "● 1 tarefa · 0 aguardando"', (await island(page).innerText()).includes('● 1 tarefa · 0 aguardando'), await island(page).innerText());
  await page.screenshot({ path: path.join(shots, '3m2-frame.png') });

  // ---- 3. dragging the frame header moves the window with it ----
  {
    const before = await w1.boundingBox();
    const head = await frame.locator('.jt-frame-head').boundingBox();
    const from = { x: head.x + 40, y: head.y + 10 };
    await drag(page, from, { x: from.x + 180, y: from.y + 90 });
    await sleep(300);
    const after = await w1.boundingBox();
    const dx = after.x - before.x;
    const dy = after.y - before.y;
    check('dragging the frame moves its window (snapped)', Math.abs(dx - 180) <= 18 && Math.abs(dy - 90) <= 18, `dx ${dx} dy ${dy}`);
    check('the frame still surrounds its window', inside(after, await frame.boundingBox()));
  }

  // ---- 4. a second task, its window laid clear of the first frame; its title stays text ----
  await say(page, `tarefa com sessão: ${TITLE2} @ ${projectDir}`);
  await waitFor(async () => (await jarbasTexts(page)).some((t) => t.startsWith('ok tarefa T2')), 'task 2 created', 30_000);
  await closePanel(page);
  const t2 = (await request(page, { type: 'list_tasks' })).result.find((t) => t.id === 2);
  check('the second task keeps its title verbatim', t2?.title === TITLE2, JSON.stringify(t2?.title));
  const sid3 = t2.sessionIds[0];
  const frameB = page.locator('.jt-frame[data-frame="2"]');
  const w3 = page.locator(`[data-window="${sid3}"]`);
  await waitFor(async () => (await frameB.count()) === 1 && (await w3.count()) === 1, 'frame 2 with its window');
  await sleep(500);
  check('the second frame does not overlap the first', !overlap(await frameB.boundingBox(), await frame.boundingBox()), `${box(await frameB.boundingBox())} / ${box(await frame.boundingBox())}`);
  check(
    'the second frame shows its title as text (no image, no code span)',
    (await frameB.locator('.jt-frame-title').innerText()) === TITLE2 && (await frameB.locator('img, code').count()) === 0,
    await frameB.locator('.jt-frame-title').innerText(),
  );
  await reached(async () => (await island(page).innerText()).includes('● 2 tarefas · 0 aguardando'), 'island count 2', 5_000);
  check('the island shows "● 2 tarefas · 0 aguardando"', (await island(page).innerText()).includes('● 2 tarefas · 0 aguardando'), await island(page).innerText());

  // ---- 4b. "Ver sessão" in the card closes the dialog and brings the minimized window back ----
  await w1.getByRole('button', { name: /^Minimizar/ }).click();
  await waitFor(async () => !(await w1.isVisible()), 'window 1 minimized');
  await island(page).getByRole('button', { name: /^Tarefas: / }).click();
  const tasksDialog = page.getByRole('dialog', { name: 'Tarefas' });
  await tasksDialog.getByRole('button', { name: /Corrigir login/ }).first().click();
  await tasksDialog.getByRole('button', { name: /^Ver a sessão/ }).click();
  await waitFor(async () => (await tasksDialog.count()) === 0 && (await w1.isVisible()), 'window 1 shown again');
  check('"Ver sessão" closes the card and restores the window', await w1.isVisible());
  await sleep(400);

  // ---- 5. a plain shell dragged into the first frame: a second drop, "Cancelar", then "Ligar" ----
  const s2 = await request(page, { type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: projectDir, title: 'shell 2' } });
  check('a plain shell spawned', s2.ok === true, JSON.stringify(s2).slice(0, 160));
  const sid2 = s2.result.id;
  const w2 = page.locator(`[data-window="${sid2}"]`);
  await waitFor(async () => (await w2.count()) === 1, 'window 2');
  await sleep(300);
  await fitAll(page);
  await page.screenshot({ path: path.join(shots, '3m2-before-drops.png') });
  const ask = page.locator('[data-ui="drop-confirm"]');
  const sessionsOf = async (taskId) => (await request(page, { type: 'list_tasks' })).result.find((t) => t.id === taskId)?.sessionIds ?? [];
  {
    const wb = await w2.boundingBox();
    const grab = await grabOf(w2);
    const target = await dropAt(w2, grab, centre(await frame.boundingBox()));

    // a second drop while the question is open: the first window goes back to where it was, nothing is linked
    await drag(page, grab, target);
    await waitFor(async () => (await ask.count()) === 1, 'drop question');
    check('dropping a window into a frame asks "Ligar à tarefa “Corrigir login”?"', (await ask.innerText()).includes('Ligar à tarefa “Corrigir login”?'), await ask.innerText());
    const w3before = await w3.boundingBox();
    const g3 = await grabOf(w3);
    await drag(page, g3, { x: g3.x, y: g3.y + 40 }); // inside its own frame: no question of its own
    await reached(async () => (await ask.count()) === 0, 'question replaced', 5_000);
    await sleep(300);
    const back = await w2.boundingBox();
    check(
      'a second drop while the question is open puts the first window back and links nothing',
      (await ask.count()) === 0 && samePos(back, wb) && (await sessionsOf(1)).length === 1 && (await sessionsOf(2)).join() === sid3,
      `${box(wb)} -> ${box(back)}`,
    );
    check('the second drop moved its own window', Math.abs((await w3.boundingBox()).y - w3before.y) > 9, `${box(w3before)} -> ${box(await w3.boundingBox())}`);

    // "Cancelar": nothing is linked and the window goes back where it was
    await drag(page, grab, target);
    await waitFor(async () => (await ask.count()) === 1, 'drop question again');
    await ask.getByRole('button', { name: 'Cancelar' }).click();
    await reached(async () => (await ask.count()) === 0, 'question cancelled', 5_000);
    await sleep(300);
    const back2 = await w2.boundingBox();
    check('"Cancelar" puts the window back and links nothing', (await ask.count()) === 0 && samePos(back2, wb) && (await sessionsOf(1)).length === 1, `${box(wb)} -> ${box(back2)}`);

    // "Ligar"
    await drag(page, grab, target);
    await waitFor(async () => (await ask.count()) === 1, 'drop question a third time');
    await ask.getByRole('button', { name: 'Ligar' }).click();
    await reached(async () => (await sessionsOf(1)).length === 2, 'linked', 10_000);
    await reached(async () => (await ask.count()) === 0, 'question closed', 5_000);
    await sleep(500);
    const b1 = await w1.boundingBox();
    const b2 = await w2.boundingBox();
    const fb = await frame.boundingBox();
    check('"Ligar" links the window to the task', (await sessionsOf(1)).join() === `${sid1},${sid2}` && (await ask.count()) === 0, (await sessionsOf(1)).join());
    check(
      'the linked windows are laid side by side inside the frame',
      Math.abs(b1.y - b2.y) < 2 && b2.x > b1.x + b1.width - 1 && inside(b1, fb) && inside(b2, fb),
      `${box(b1)} ${box(b2)} in ${box(fb)}`,
    );
  }
  await page.screenshot({ path: path.join(shots, '3m2-two-windows.png') });

  // ---- 6. moving a window from task 1 into task 2: laid beside task 2's window, which stays where it was ----
  await fitAll(page);
  {
    const w3before = await w3.boundingBox();
    const grab = await grabOf(w2);
    const target = await dropAt(w2, grab, centre(await frameB.boundingBox()));
    await drag(page, grab, target);
    await waitFor(async () => (await ask.count()) === 1, 'cross-task drop question');
    check(`dropping it into the other frame asks "Ligar à tarefa “${TITLE2}”?"`, (await ask.innerText()).includes(`Ligar à tarefa “${TITLE2}”?`), await ask.innerText());
    await ask.getByRole('button', { name: 'Ligar' }).click();
    await reached(async () => (await sessionsOf(2)).length === 2 && (await sessionsOf(1)).length === 1, 'moved to task 2', 10_000);
    await sleep(600);
    check('the window moved from task 1 to task 2', (await sessionsOf(2)).join() === `${sid3},${sid2}` && (await sessionsOf(1)).join() === sid1, `${(await sessionsOf(1)).join()} | ${(await sessionsOf(2)).join()}`);
    const b3 = await w3.boundingBox();
    const b2 = await w2.boundingBox();
    const fb = await frameB.boundingBox();
    check("task 2's own window is not pushed by task 1's frame", samePos(b3, w3before), `${box(w3before)} -> ${box(b3)}`);
    check('the moved window is laid beside it inside the frame', Math.abs(b3.y - b2.y) < 2 && b2.x > b3.x + b3.width - 1 && inside(b3, fb) && inside(b2, fb), `${box(b3)} ${box(b2)} in ${box(fb)}`);
    check('task 1 keeps its frame around its remaining window', inside(await w1.boundingBox(), await frame.boundingBox()) && !overlap(await frame.boundingBox(), fb));
  }
  await page.screenshot({ path: path.join(shots, '3m2-cross-task.png') });

  // ---- 7. export to an Obsidian vault (picked folder only); the titles stay inert text ----
  await stubFolder(app, vault);
  await openTasksDialog(page);
  const tdlg = page.locator('[role="dialog"]');
  check('the Tarefas dialog shows the second title as text', (await tdlg.innerText()).includes(TITLE2) && (await tdlg.locator('img, code').count()) === 0);
  await page.getByRole('button', { name: 'Exportar para o Obsidian…' }).click();
  await reached(async () => (await page.getByRole('status').allInnerTexts()).some((t) => t.startsWith('Exportado:')), 'exported', 20_000);
  const statusText = (await page.getByRole('status').allInnerTexts()).join(' | ');
  check('the dialog says what was exported', statusText.includes('Exportado:') && statusText.includes(path.join(vault, 'Jarbas')), statusText);
  const jdir = path.join(vault, 'Jarbas');
  const f1 = path.join(jdir, 'tarefas', 'corrigir-login-t1.md');
  const f2 = path.join(jdir, 'tarefas', 'revisar-deploy-x-http-e-t2.md');
  check('tarefas/corrigir-login-t1.md written', fs.existsSync(f1) && fs.readFileSync(f1, 'utf8').includes('# Corrigir login'));
  check('memoria.md written', fs.existsSync(path.join(jdir, 'memoria.md')));
  {
    const md = fs.existsSync(f2) ? fs.readFileSync(f2, 'utf8') : '';
    check(
      'tarefas/revisar-deploy-x-http-e-t2.md has the title escaped (no live embed, no code span)',
      md.includes('# Revisar \\`deploy\\` !\\[x](http://e)') && !md.includes('![x]') && !/(^|[^\\])`/m.test(md),
      md.split('\n').find((l) => l.startsWith('# ')) ?? '(missing)',
    );
  }
  {
    const canvas = JSON.parse(fs.readFileSync(path.join(jdir, 'Jarbas.canvas'), 'utf8'));
    const groups = canvas.nodes.filter((n) => n.type === 'group');
    const texts = canvas.nodes.filter((n) => n.type === 'text');
    const g1 = groups.find((g) => g.id === 'tarefa-1');
    const g2 = groups.find((g) => g.id === 'tarefa-2');
    const within = (n, g) => n.x >= g.x && n.y >= g.y && n.x + n.width <= g.x + g.width && n.y + n.height <= g.y + g.height;
    check(
      'Jarbas.canvas has both frames as groups around their windows',
      g1?.label === 'Corrigir login · a fazer' &&
        g2?.label === `${TITLE2} · a fazer` &&
        texts.length === 3 &&
        within(texts.find((n) => n.id === `sessao-${sid1}`), g1) &&
        [sid3, sid2].every((id) => within(texts.find((n) => n.id === `sessao-${id}`), g2)),
      JSON.stringify(groups.map((g) => g.label)),
    );
    const n3 = texts.find((n) => n.id === `sessao-${sid3}`)?.text ?? '';
    // The brain-spawned session gets a short automatic name (deriveSessionName cuts the topic at THEME_MAX), so the embed
    // of TITLE2 no longer reaches the window title; the code span still does (the embed escape is checked on the task
    // file above). Here: the node text is escaped Markdown, with no live embed and no raw code span.
    check('the window node text is escaped Markdown (no live embed, no code span)', n3.includes('\\`deploy\\`') && !n3.includes('![') && !/(^|[^\\])`/.test(n3), JSON.stringify(n3));
  }
  check('nothing was written outside <vault>/Jarbas', fs.readdirSync(vault).join(',') === 'Jarbas', fs.readdirSync(vault).join(','));
  await page.keyboard.press('Escape');

  // ---- 8. restart: the frames come back, derived from the restored windows ----
  await sleep(800); // the layout save is debounced (500 ms)
  const beforeRestart = { w1: await w1.boundingBox(), w2: await w2.boundingBox(), w3: await w3.boundingBox() };
  await app.close();
  await waitFor(async () => !fs.existsSync(runtime), 'daemon exit before restart', 15_000);
  app = await launch();
  page = await canvasWindow(app);
  await connected(page);
  const frameA2 = frameOf(page, 'Corrigir login');
  const frameB2 = page.locator('.jt-frame[data-frame="2"]');
  await reached(async () => (await frameA2.count()) === 1 && (await frameB2.count()) === 1, 'frames after restart', 30_000);
  await sleep(500);
  {
    const fa = await frameA2.boundingBox();
    const fb = await frameB2.boundingBox();
    const b1 = await page.locator(`[data-window="${sid1}"]`).boundingBox();
    const b2 = await page.locator(`[data-window="${sid2}"]`).boundingBox();
    const b3 = await page.locator(`[data-window="${sid3}"]`).boundingBox();
    check('after a restart both frames are back around their windows', inside(b1, fa) && inside(b3, fb) && inside(b2, fb), `${box(fa)} ${box(fb)}`);
    check(
      'after a restart the windows are where they were',
      [b1, b2, b3].every((b) => !!b) && Math.abs(b2.x - b3.x - (beforeRestart.w2.x - beforeRestart.w3.x)) <= 1 && Math.abs(b1.y - b3.y - (beforeRestart.w1.y - beforeRestart.w3.y)) <= 1,
      `${box(b1)} ${box(b2)} ${box(b3)}`,
    );
  }
  await page.screenshot({ path: path.join(shots, '3m2-after-restart.png') });

  // ---- 9. deleting a task is one click with 30 s to undo; after that its frame goes, the windows stay ----
  await openTasksDialog(page);
  await page.getByRole('button', { name: 'Abrir Corrigir login' }).click();
  await page.getByRole('button', { name: 'Apagar tarefa', exact: true }).click();
  check('deleting offers Desfazer and keeps the task until the window ends', (await page.getByRole('button', { name: 'Desfazer' }).count()) === 1 && (await frameOf(page, 'Corrigir login').count()) === 1);
  await reached(async () => (await frameOf(page, 'Corrigir login').count()) === 0, 'frame gone', 40_000);
  check('the deleted task\'s frame is gone', (await frameOf(page, 'Corrigir login').count()) === 0 && !(await request(page, { type: 'list_tasks' })).result.some((t) => t.id === 1));
  await page.keyboard.press('Escape');
  check('the windows stay after the task is deleted', (await page.locator('.jw').count()) === 3, String(await page.locator('.jw').count()));
  await reached(async () => (await island(page).innerText()).includes('● 1 tarefa · 0 aguardando'), 'island count after delete', 5_000);
  check('the island counts only the remaining task', (await island(page).innerText()).includes('● 1 tarefa · 0 aguardando'), await island(page).innerText());
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
} finally {
  await app.close().catch(() => {});
  const gone = await reached(async () => !fs.existsSync(runtime), 'daemon exit', 15_000);
  check('daemon exited with the app', !!gone);
  const dead = await reached(async () => [...pids.values()].every((p) => !alive(p)), 'processes exit', 15_000);
  const left = [...pids].filter(([, p]) => alive(p)).map(([l, p]) => `${l}:${p}`);
  check('no tracked process left (electron and jarbasd, both runs)', !!dead, left.join(',') || [...pids].map(([l, p]) => `${l}:${p}`).join(' '));
  for (const [, p] of pids) forceKill(p); // hygiene: never leave anything behind, even after a failure
}

const failed = results.filter((r) => !r.ok);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}; screenshots in ${shots}`);
assert.ok(results.length > 0);
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
process.exit(failed.length > 0 || exitCode ? 1 : 0);
