// End-to-end check of the notification island (Plan 3A Task 6), driven by Playwright's Electron support.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/island-check.mjs [screenshotDir]
//
// Starts the real app (main, preload, bridge, supervised jarbasd) on a temporary --data-dir and opens real shell
// sessions. A Jarbas confirmation request needs the brain (real Claude), so the request and Claude's permission
// notice are injected from the MAIN process with `webContents.send` on the real main→renderer channel: they still go
// through the sandboxed preload's zod validation and the store's sanitization. Confirmar then sends a real
// `brain_confirm` through the whole IPC path to the daemon (which answers "unknown request", shown on the card).
// Needs a display; not part of `pnpm test`.
import assert from 'node:assert/strict';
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
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-island-shots'));
fs.mkdirSync(shots, { recursive: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
const projectDir = path.join(tmp, 'proj');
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

const app = await electron.launch({ executablePath: electronPath, args: [appDir, '--data-dir', dataDir], cwd: repoRoot, env: { ...process.env } });
/** Main → renderer push on the real channel (validated by the preload like any daemon push). */
const pushToRenderer = (msg) =>
  app.evaluate(({ BrowserWindow }, m) => {
    BrowserWindow.getAllWindows()[0].webContents.send('jarbas:m2r', { type: 'push', msg: m });
  }, msg);

let exitCode = 0;
try {
  const page = await canvasWindow(app);
  await page.waitForSelector('.jc-canvas');
  // JARBAS_E2E_CONNECT_MS: a cold `tsx` start of the daemon on a loaded machine has taken well over a minute
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: Number(process.env.JARBAS_E2E_CONNECT_MS ?? 60_000) });
  log('connected');

  // register_project is only forwarded for a folder the native picker returned (Task 8): stub the picker in main.
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, projectDir);
  const spawned = await page.evaluate(async ({ root }) => {
    let n = 0;
    const request = (req) =>
      new Promise((resolve) => {
        const id = `e2e:${++n}`;
        const off = window.jarbas.on((m) => {
          if (m.type === 'response' && m.id === id) {
            off();
            resolve(m);
          }
        });
        window.jarbas.send({ type: 'request', id, req });
      });
    await new Promise((resolve) => {
      const off = window.jarbas.on((m) => {
        if (m.type === 'response' && m.id === 'e2e:pick') {
          off();
          resolve(m);
        }
      });
      window.jarbas.send({ type: 'pick-folder', id: 'e2e:pick' });
    });
    await request({ type: 'register_project', root, name: 'e2e' });
    const out = [];
    for (const title of ['front build', 'api server', 'logs tail']) out.push(await request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: root, title } }));
    return out;
  }, { root: projectDir });
  const ids = spawned.map((s) => s.result.id);
  await waitFor(async () => (await page.locator('[data-window]').count()) === 3, '3 windows');
  await waitFor(async () => (await page.locator('.jw-badge', { hasText: 'rodando' }).count()) === 3, 'running', 30_000);
  await sleep(1500);

  const island = page.locator('[data-ui="island"]');
  const win = (id) => page.locator(`[data-window="${id}"]`);
  const clipTop = async () => {
    const vp = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }));
    return { x: Math.max(0, vp.w / 2 - 380), y: 0, width: Math.min(760, vp.w), height: Math.min(560, vp.h) };
  };
  const moveAway = () => page.mouse.move(20, 600);

  // ---- compact: counters, no amber dot, minimized window as a mini icon ----
  await win(ids[2]).locator('.jw-yellow').click();
  await waitFor(async () => (await page.locator('.ji-mini').count()) === 1, 'mini icon');
  await moveAway();
  await sleep(500);
  {
    const text = await island.locator('.ji-pill').innerText();
    check('compact counters: only the non-zero ones', text.trim() === '3 rodando', JSON.stringify(text));
    check('no autonomy chip at the default level ("Perguntar", no override)', (await island.locator('.ji-autonomy').count()) === 0);
    const mic = island.locator('[data-ui="mic"]');
    check(
      'voice engines missing: a compact muted-mic icon (no red text), the full text in its tooltip',
      (await mic.locator('[data-ui="mic-off"]').count()) === 1 && (await mic.innerText()).trim() === '' && (await mic.locator('.jv-open').getAttribute('title')).includes('voz indisponível: baixe os motores'),
      JSON.stringify(await mic.innerText()),
    );
    check('no amber dot when nothing asks for the user', (await island.locator('.ji-attn').count()) === 0);
    check('the interim tray is gone', (await page.locator('.jc-tray, .jc-chip').count()) === 0);
    const mini = page.locator('.ji-mini');
    check('minimized window shows with its name', (await mini.getAttribute('aria-label')) === 'Restaurar logs tail' && (await mini.innerText()).includes('logs tail'), await mini.innerText());
    const b = await island.boundingBox();
    check('island is at the top centre', b.y < 20 && Math.abs(b.x + b.width / 2 - (await page.evaluate(() => innerWidth / 2))) < 4, JSON.stringify(b));
  }
  await page.screenshot({ path: path.join(shots, '11-island-compact.png'), clip: await clipTop() });

  // ---- hover expands; session list; quick actions; leaving collapses ----
  const toolBoxes = () => page.locator('.ji-tools button').evaluateAll((bs) => bs.map((b) => [Math.round(b.getBoundingClientRect().x), Math.round(b.getBoundingClientRect().y)]));
  const compactTools = await toolBoxes();
  await island.hover();
  await waitFor(async () => (await page.locator('.ji-panel').count()) === 1, 'expanded');
  await sleep(300);
  {
    const rows = await page.locator('.ji-session-title').allInnerTexts();
    check('expanded on hover with the session list', rows.length === 3 && rows.includes('front build'), JSON.stringify(rows));
    // ＋ and ☰ stay where they were: hovering never moves what is about to be clicked, and there is no footer
    const expandedTools = await toolBoxes();
    check('"Nova sessão" and "Menu" did not move on hover', JSON.stringify(expandedTools) === JSON.stringify(compactTools) && compactTools.length === 2, JSON.stringify({ compactTools, expandedTools }));
    check('no footer', (await page.locator('.ji-actions').count()) === 0);
  }
  await page.screenshot({ path: path.join(shots, '11-island-expanded.png'), clip: await clipTop() });
  // ---- the Menu: grouped, below the island, inside the window; Esc closes it and gives the focus back ----
  const menuBtn = page.getByRole('button', { name: 'Menu', exact: true });
  await menuBtn.click();
  await waitFor(async () => (await page.getByRole('menu').count()) === 1, 'menu open');
  {
    const groups = await page.locator('[role="menu"] [role="group"]').evaluateAll((gs) =>
      gs.map((g) => `${document.getElementById(g.getAttribute('aria-labelledby'))?.textContent}: ${[...g.querySelectorAll('[role="menuitem"] .jq-label')].map((m) => m.textContent).join(', ')}`),
    );
    // the fake voice has no engines here: the call to action is a badge on Voz, not a red pill in the island
    check('Menu → Voz e autonomia → Voz carries the "baixe os motores" badge', (await page.locator('[role="menuitem"] .jq-badge').allInnerTexts()).join('|') === 'baixe os motores');
    check(
      'the Menu lists Trabalho / Mente / Capacidades / Voz e autonomia / Sistema',
      groups.join(' | ') === 'Trabalho: Tarefas, Sessões, Sessões externas, Projetos | Mente: Memória | Capacidades: Cérebro, Conexões, Skills, Rotinas, Outros agentes, Celular, Mapa ao vivo | Voz e autonomia: Voz, Autonomia | Sistema: Backup, Painel (HUD), Ajuda e tutorial, O que pedir, Recolher para a ilha, Modo sistema, Sair do Jarbas',
      groups.join(' | '),
    );
    const box = await page.evaluate(() => {
      const m = document.querySelector('[role="menu"]').getBoundingClientRect();
      const btn = document.querySelector('.ji-menu-btn').getBoundingClientRect();
      return { top: m.top, bottom: m.bottom, left: m.left, right: m.right, btnBottom: btn.bottom, vw: innerWidth, vh: innerHeight };
    });
    check('the menu drops below its button, fully inside the window', box.top >= box.btnBottom && box.bottom <= box.vh && box.left >= 0 && box.right <= box.vw, JSON.stringify(box));
    check('aria-expanded follows the menu', (await menuBtn.getAttribute('aria-expanded')) === 'true');
  }
  await sleep(400); // past the menu's opening animation
  await page.screenshot({ path: path.join(shots, '11-island-menu.png'), clip: { ...(await clipTop()), height: Math.min(760, await page.evaluate(() => innerHeight)) } });
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  await waitFor(async () => (await page.getByRole('menu').count()) === 0, 'menu closed by Esc');
  check('Esc closes the menu and returns the focus to the Menu button', (await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))) === 'Menu');
  check('Esc on the menu leaves the island open', (await page.locator('.ji-panel').count()) === 1);
  await page.getByRole('button', { name: 'Nova sessão', exact: true }).click(); // opens the dialog (Task 8)
  await page.waitForSelector('[role="dialog"][aria-modal="true"]');
  check('quick action opens Nova sessão', (await page.locator('[role="dialog"] h2').innerText()) === 'Nova sessão');
  await page.keyboard.press('Escape');
  await page.waitForSelector('[role="dialog"]', { state: 'detached' });
  check('closing the dialog returns focus to the quick action', (await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))) === 'Nova sessão');
  // from the keyboard: Tab to the Menu, Enter opens it at the first item, arrows to "Voz", Enter → the dialog
  await page.keyboard.press('Tab');
  check('the Menu button is reached by Tab', (await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))) === 'Menu');
  await page.keyboard.press('Enter');
  await waitFor(async () => (await page.getByRole('menu').count()) === 1, 'menu open from the keyboard');
  for (let i = 0; i < 20 && (await page.evaluate(() => document.activeElement?.querySelector('.jq-label')?.textContent)) !== 'Voz'; i++) await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter'); // Plan 3B Task 11
  await page.waitForSelector('[role="dialog"][aria-modal="true"]');
  check('Menu → Voz e autonomia → Voz opens the Voz dialog (keyboard)', (await page.locator('[role="dialog"] h2').innerText()) === 'Voz');
  await page.keyboard.press('Escape');
  await page.waitForSelector('[role="dialog"]', { state: 'detached' });
  check('closing that dialog returns the focus to the Menu button', (await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))) === 'Menu');
  await page.mouse.click(20, 600); // a press on the background drops that focus (the island stays open while focused)
  await moveAway();
  await waitFor(async () => (await page.locator('.ji-panel').count()) === 0, 'collapsed after leaving');
  check('collapses when the pointer leaves', true);

  // ---- keyboard only (the pointer far away): Menu → Tarefas → Esc gives the focus back to Menu, the island open ----
  {
    await page.focus('.ji-pill'); // the keyboard reaches the island: it expands
    await waitFor(async () => (await page.locator('.ji-panel').count()) === 1, 'expanded by keyboard focus');
    for (let i = 0; i < 30 && (await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))) !== 'Menu'; i++) await page.keyboard.press('Tab');
    check('keyboard only: Tab reaches the Menu button', (await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))) === 'Menu');
    await page.keyboard.press('Enter');
    await waitFor(async () => (await page.getByRole('menu').count()) === 1, 'menu (keyboard only)');
    check('keyboard only: Enter opens the menu at "Tarefas"', (await page.evaluate(() => document.activeElement?.querySelector('.jq-label')?.textContent)) === 'Tarefas');
    await page.keyboard.press('Enter');
    await page.waitForSelector('[role="dialog"][aria-modal="true"]');
    await sleep(700); // past the island's collapse delay: nothing but the focus keeps it open
    check('keyboard only: the island stays open under the dialog it opened', (await page.locator('.ji-panel').count()) === 1);
    await page.keyboard.press('Escape');
    await page.waitForSelector('[role="dialog"]', { state: 'detached' });
    await sleep(300);
    check('keyboard only: closing the dialog returns the focus to the Menu button (not the page)', (await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))) === 'Menu');
    await page.mouse.click(20, 600);
    await moveAway();
    await waitFor(async () => (await page.locator('.ji-panel').count()) === 0, 'collapsed after the keyboard round');
  }

  // ---- mini icon restores; session row focuses ----
  await page.locator('.ji-mini').click();
  await waitFor(async () => (await win(ids[2]).locator('.xterm').count()) === 1, 'restored');
  check('mini icon restores the window', (await page.locator('.ji-mini').count()) === 0 && (await win(ids[2]).getAttribute('class')).includes('is-focused'));
  await island.hover();
  await page.locator('.ji-session', { hasText: 'front build' }).click();
  await sleep(200);
  check('session row focuses its window', (await win(ids[0]).getAttribute('class')).includes('is-focused'));
  await moveAway();
  await sleep(600);

  // ---- a Jarbas confirmation request and a Claude permission notice ----
  const now = Date.now();
  await pushToRenderer({
    type: 'brain_request',
    request: {
      id: 'e2e-req-1',
      action: 'send_to_session',
      sessionId: ids[0],
      summary: 'Jarbas quer enviar à sessão "front build" (shell): pnpm build\n<script>window.__pwned=1</script>\u001b[31m vermelho\u001b[0m',
      createdAt: now,
      expiresAt: now + 120_000,
    },
  });
  await pushToRenderer({
    type: 'event',
    stored: { seq: 900_000_000, sessionId: ids[1], ts: now, event: { type: 'permission_request', request: { id: 'e2e-perm-1', tool: 'Bash(rm -rf dist)', input: {}, summary: 'x' } } },
  });
  await waitFor(async () => (await island.locator('.ji-attn').count()) === 1, 'amber dot');
  check('amber dot pulses when something needs attention', (await island.locator('.ji-attn').evaluate((el) => getComputedStyle(el).animationName)) === 'ji-pulse');
  await page.screenshot({ path: path.join(shots, '11-island-attention.png'), clip: await clipTop() });

  await island.hover();
  await waitFor(async () => (await page.locator('.ji-approval').count()) === 1, 'approval card');
  await sleep(600); // past the arming delay
  {
    const card = page.locator('.ji-approval');
    const lines = await card.locator('.ji-code-line').allInnerTexts();
    check(
      'approval card: exact text line by line, escaped and cleaned',
      lines.length === 2 && lines[0] === '│ Jarbas quer enviar à sessão "front build" (shell): pnpm build' && lines[1] === '│ <script>window.__pwned=1</script> vermelho',
      JSON.stringify(lines),
    );
    check('no script ran / no element injected', (await page.evaluate(() => window.__pwned)) === undefined && (await card.locator('script').count()) === 0);
    check('card shows action, session and countdown', /Enviar texto à sessão · front build/.test(await card.innerText()) && /expira em [12]:\d\d/.test(await card.innerText()));
    const ask = page.locator('.ji-ask');
    check("Claude's notice: answer in the window", /Pediu permissão para Bash\(rm -rf dist\) — responda na janela/.test(await ask.innerText()) && /api server/i.test(await ask.innerText()));
  }
  await page.screenshot({ path: path.join(shots, '11-island-approval.png'), clip: await clipTop() });

  // ---- M1: a full panel (two requests, a notice, three sessions): the Menu still fits the window, and arrowing to
  // its last item never scrolls the canvas ----
  {
    const t2 = Date.now();
    const long = Array.from({ length: 14 }, (_, i) => `linha ${i + 1} do comando`).join('\n');
    await pushToRenderer({ type: 'brain_request', request: { id: 'e2e-req-full', action: 'send_to_session', sessionId: ids[2], summary: `Jarbas quer enviar à sessão "logs tail" (shell):\n${long}`, createdAt: t2, expiresAt: t2 + 120_000 } });
    await waitFor(async () => (await page.locator('.ji-approval').count()) === 2, 'second card');
    await sleep(300);
    const panelFull = await page.evaluate(() => {
      const p = document.querySelector('.ji-panel');
      return p.scrollHeight >= p.clientHeight - 1 && p.getBoundingClientRect().height > innerHeight * 0.45;
    });
    check('(control) the panel is full', panelFull);
    await menuBtn.focus();
    await page.keyboard.press('Enter');
    await waitFor(async () => (await page.getByRole('menu').count()) === 1, 'menu open over a full panel');
    await page.keyboard.press('End');
    await sleep(300);
    const fit = await page.evaluate(() => {
      const m = document.querySelector('[role="menu"]').getBoundingClientRect();
      const f = document.activeElement.getBoundingClientRect();
      const c = document.querySelector('.jc-canvas');
      return {
        menu: { top: Math.round(m.top), bottom: Math.round(m.bottom) },
        vh: innerHeight,
        lastVisible: f.top >= m.top - 0.5 && f.bottom <= m.bottom + 0.5,
        last: document.activeElement.textContent,
        canvasScroll: [c.scrollTop, c.scrollLeft],
        docScroll: [document.scrollingElement.scrollTop, document.scrollingElement.scrollLeft],
      };
    });
    check(
      'M1: over a full panel the menu is inside the window, its last item focused and visible, the canvas not scrolled',
      fit.menu.top >= 0 && fit.menu.bottom <= fit.vh && fit.lastVisible && fit.last === 'Sair do Jarbas' && fit.canvasScroll.join() === '0,0' && fit.docScroll.join() === '0,0',
      JSON.stringify(fit),
    );
    await page.screenshot({ path: path.join(shots, '11-island-menu-full.png'), clip: { ...(await clipTop()), height: Math.min(900, await page.evaluate(() => innerHeight)) } });
    await page.keyboard.press('Escape');
    await waitFor(async () => (await page.getByRole('menu').count()) === 0, 'menu closed (full panel)');
    await pushToRenderer({ type: 'brain_request_resolved', requestId: 'e2e-req-full', approved: false, by: 'user' });
    await waitFor(async () => (await page.locator('.ji-approval').count()) === 1, 'second card gone', 10_000);
  }

  // A card without risk confirms from the keyboard too (Lote D, useArmedConfirm): Enter on Confirmar sends brain_confirm
  // through preload → main → bridge → daemon; the daemon does not know this id and answers "expirou" (shown in PT-BR).
  // The click-only rule for risky cards is checked on the destructive card below.
  {
    const yes = page.locator('.ji-yes');
    await yes.focus();
    await page.keyboard.press('Enter');
    const err = await waitFor(async () => {
      const t = await page.locator('.ji-approval').innerText();
      return /Falhou/.test(t) ? t : false;
    }, 'daemon answer to Enter');
    check('Enter on Confirmar of a card without risk sends brain_confirm; the daemon answer is shown (PT-BR)', /pedido expirou ou já foi respondido/.test(err), JSON.stringify(err.split('\n').find((l) => l.includes('Falhou'))));
    check('buttons re-enabled after the failure', !(await page.locator('.ji-yes').isDisabled()));
  }
  // Resolution feedback, then removal.
  // the card's button had the keyboard focus (Enter above): once the card resolves the focus is gone, so only the hover keeps the island open
  await island.hover();
  await pushToRenderer({ type: 'brain_request_resolved', requestId: 'e2e-req-1', approved: true, by: 'user' });
  await waitFor(async () => /aprovado/.test(await page.locator('.ji-approvals').innerText()), 'aprovado');
  check('resolution feedback "aprovado"', (await page.locator('.ji-approval button').count()) === 0);
  await page.screenshot({ path: path.join(shots, '11-island-resolved.png'), clip: await clipTop() });
  await waitFor(async () => (await page.locator('.ji-approval').count()) === 0, 'feedback gone', 6000);
  check('resolved card disappears after the feedback', true);

  // A long text. Without risk nothing gates Confirmar (no arming, no scroll to the end); a request that is not read-only
  // (`careful`) keeps the gate: Confirmar stays disabled until the whole text was scrolled into view.
  {
    const t = Date.now();
    const summary = Array.from({ length: 40 }, (_, i) => `linha ${i + 1}`).join('\n');
    await pushToRenderer({ type: 'brain_request', request: { id: 'e2e-req-long-free', action: 'spawn_session', summary, createdAt: t, expiresAt: t + 120_000 } });
    await island.hover();
    await waitFor(async () => (await page.locator('.ji-approval').count()) === 1, 'long card without risk');
    await sleep(300);
    check('long text without risk: Confirmar enabled at once, no scroll hint', !(await page.locator('.ji-yes').isDisabled()) && (await page.locator('.ji-scroll-hint').count()) === 0);
    await pushToRenderer({ type: 'brain_request_resolved', requestId: 'e2e-req-long-free', approved: false, by: 'user' });
    await waitFor(async () => (await page.locator('.ji-approval').count()) === 0, 'long card without risk gone', 6000);

    await pushToRenderer({ type: 'brain_request', request: { id: 'e2e-req-long', action: 'spawn_session', summary, careful: true, createdAt: t, expiresAt: t + 120_000 } });
    await island.hover();
    await waitFor(async () => (await page.locator('.ji-approval').count()) === 1, 'long card');
    await sleep(300);
    const yes = page.locator('.ji-yes');
    const hint = await page.locator('.ji-scroll-hint').innerText().catch(() => '');
    check('long text: Confirmar disabled with a scroll hint', (await yes.isDisabled()) && hint === 'role para ver tudo · 40 linhas', JSON.stringify(hint));
    await page.screenshot({ path: path.join(shots, '11-island-long-text.png'), clip: await clipTop() });
    await page.locator('.ji-code').hover();
    for (let i = 0; i < 20; i++) await page.mouse.wheel(0, 120);
    await waitFor(async () => !(await yes.isDisabled()), 'enabled after scrolling', 5000);
    check('long text: enabled after scrolling to the end', (await page.locator('.ji-scroll-hint').count()) === 0);
    await pushToRenderer({ type: 'brain_request_resolved', requestId: 'e2e-req-long', approved: false, by: 'user' });
    await waitFor(async () => (await page.locator('.ji-approval').count()) === 0, 'long card gone', 6000);
  }

  // A destructive request: the classifier's sentences, the folder, the brain's objective apart; no typed form; hostile text stays text.
  {
    const t = Date.now();
    await pushToRenderer({
      type: 'brain_request',
      request: {
        id: 'e2e-req-destructive',
        number: 12,
        action: 'send_to_session',
        sessionId: ids[2],
        summary: 'Jarbas quer enviar à sessão "logs tail" (shell): Remove-Item -Recurse -Force .\\dist',
        risk: {
          kind: 'destructive',
          reasons: ['apaga arquivos ou pastas (remove-item)'],
          does: 'Apaga a pasta `.\\dist` e tudo dentro, sem lixeira.',
          may: 'Todos os arquivos dentro se perdem; só voltam com backup ou git.',
        },
        objetivo: 'limpar a build antes de publicar <img src=x onerror=alert(1)>',
        createdAt: t,
        expiresAt: t + 120_000,
      },
    });
    await island.hover();
    await waitFor(async () => (await page.locator('.ji-approval').count()) === 1, 'destructive card');
    await sleep(300);
    const risk = await page.locator('.ji-risk').innerText();
    check('destructive card: "⚠ destrutivo" with what it does and what can happen', risk.startsWith('⚠ destrutivo') && risk.includes('O que faz:') && risk.includes('Apaga a pasta `.\\dist` e tudo dentro, sem lixeira.') && risk.includes('O que pode acontecer:'), JSON.stringify(risk));
    const objective = await page.locator('.ji-objective').innerText();
    check('destructive card: the brain objective is labelled "Segundo o Jarbas:" and outside the risk box', objective.startsWith('Segundo o Jarbas:') && (await page.locator('.ji-risk .ji-objective').count()) === 0, JSON.stringify(objective));
    check('destructive card: hostile markup in the objective stays text', (await page.locator('.ji-objective img').count()) === 0 && objective.includes('<img src=x onerror=alert(1)>'));
    check('destructive card: the session folder is shown', (await page.locator('.ji-folder').innerText()).includes('proj'), await page.locator('.ji-folder').innerText());
    const hint = await page.locator('.ji-hint').innerText();
    check('destructive card: only the click confirms (no typed form offered)', /só o clique/.test(hint) && !/confirmo/i.test(hint), hint);
    await page.screenshot({ path: path.join(shots, '11-island-destructive.png'), clip: { ...(await clipTop()), height: Math.min(700, await page.evaluate(() => innerHeight)) } });
    // Keyboard never confirms a destructive request: Enter / Space on Confirmar send nothing (no "Falhou", not busy).
    {
      const yes = page.locator('.ji-yes');
      await sleep(500); // past the arming window: only the key itself may be what is refused
      await yes.focus();
      await page.keyboard.press('Enter');
      await page.keyboard.press('Space');
      await sleep(1500);
      const txt = await page.locator('.ji-approval').innerText();
      check('destructive card: Enter/Space on Confirmar send nothing', !/Falhou/.test(txt) && !(await yes.isDisabled()), JSON.stringify(txt.slice(-80)));
      // A real click sends brain_confirm; the daemon does not know this id.
      await yes.click();
      const err = await waitFor(async () => {
        const t = await page.locator('.ji-approval').innerText();
        return /Falhou/.test(t) ? t : false;
      }, 'daemon answer to the click');
      check('destructive card: a pointer click sends brain_confirm and the daemon answer is shown (PT-BR)', /pedido expirou ou já foi respondido/.test(err), JSON.stringify(err.split('\n').find((l) => l.includes('Falhou'))));
    }
    await pushToRenderer({ type: 'brain_request_resolved', requestId: 'e2e-req-destructive', approved: false, by: 'user' });
    await waitFor(async () => (await page.locator('.ji-approval').count()) === 0, 'destructive card gone', 6000);
  }

  // Claude's notice focuses the session's window.
  await island.hover(); // the card is gone: the island shrank and may have collapsed under a now-outside pointer
  await page.locator('.ji-ask').click();
  await sleep(200);
  check("clicking Claude's notice focuses its window", (await win(ids[1]).getAttribute('class')).includes('is-focused'));

  // Reduced motion: no pulse.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await moveAway();
  await sleep(500);
  const anim = await island.locator('.ji-attn').evaluate((el) => getComputedStyle(el).animationName);
  check('prefers-reduced-motion stops the pulse', anim === 'none', anim);
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
} finally {
  await app.close().catch(() => {});
  const runtime = path.join(dataDir, 'run', 'daemon.json');
  const gone = await waitFor(async () => !fs.existsSync(runtime), 'daemon exit', 15_000).catch(() => false);
  check('daemon exited with the app', !!gone);
}

const failed = results.filter((r) => !r.ok);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}; screenshots in ${shots}`);
assert.ok(results.length > 0);
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
process.exit(failed.length > 0 || exitCode ? 1 : 0);
