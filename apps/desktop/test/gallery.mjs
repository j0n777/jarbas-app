// Photographs every screen of the real app and measures it: the before/after of a visual change.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/gallery.mjs <outDir> [--size 1280x720]
//
// Temporary data dir, stand-in brain, voice, accounts and agents: no real profile, no real account, no paid call.
// Writes <kind>.png per dialog plus canvas/menu shots, and report.json: per screen, how much of it is hidden behind a
// scroll, small text, low-contrast text and small click targets.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';
import { canvasWindow } from './e2e/canvas-window.mjs';
import { seedVoiceSetupDone } from './e2e/seed-voice.mjs';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(appDir, '../..');
const args = process.argv.slice(2);
const sizeAt = args.indexOf('--size');
const [width, height] = (sizeAt >= 0 ? args.splice(sizeAt, 2)[1] : '1280x720').split('x').map(Number);
const out = path.resolve(args[0] ?? path.join(os.tmpdir(), 'jarbas-gallery'));
fs.mkdirSync(out, { recursive: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-gallery-'));
const dataDir = path.join(tmp, 'data');
const home = path.join(tmp, 'home');
const projectDir = path.join(tmp, 'site-da-loja');
for (const d of [home, projectDir]) fs.mkdirSync(d, { recursive: true });
seedVoiceSetupDone(dataDir);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const report = [];

/** Runs in the page: facts about what is inside `selector`. */
const measure = (selector) => {
  const root = document.querySelector(selector);
  if (!root) return null;
  const parse = (c) => {
    const m = c.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0, 0];
    return [m[0], m[1], m[2], m[3] ?? 1];
  };
  const over = (top, under) => {
    const a = top[3];
    return [0, 1, 2].map((i) => top[i] * a + under[i] * (1 - a)).concat(1);
  };
  const background = (el) => {
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const c = parse(getComputedStyle(e).backgroundColor);
      if (c[3] > 0) layers.push(c);
      if (c[3] === 1) break;
    }
    return layers.reverse().reduce((under, top) => over(top, under), [6, 10, 16, 1]);
  };
  const lum = (c) => {
    const [r, g, b] = c.slice(0, 3).map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const texts = [...root.querySelectorAll('*')].filter((el) => visible(el) && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()));
  const label = (el) => (el.innerText || el.getAttribute('aria-label') || el.tagName).trim().slice(0, 50);
  const small = new Map();
  const faint = new Map();
  for (const el of texts) {
    const s = getComputedStyle(el);
    const px = parseFloat(s.fontSize);
    if (px < 12) small.set(label(el), px);
    if (el.closest(':disabled')) continue;
    const bg = background(el);
    const [a, b] = [lum(over(parse(s.color), bg)), lum(bg)].sort((x, y) => y - x);
    const ratio = (a + 0.05) / (b + 0.05);
    if (ratio < 4.5) faint.set(label(el), Number(ratio.toFixed(2)));
  }
  const controls = [...root.querySelectorAll('button, a[href], input, select, textarea, [role="tab"]')].filter(visible);
  const targets = controls.filter((el) => !['checkbox', 'radio'].includes(el.type)).map((el) => ({ el, r: el.getBoundingClientRect() }));
  const hiddenPx = Math.max(0, ...[root, ...root.querySelectorAll('*')].filter((e) => /auto|scroll/.test(getComputedStyle(e).overflowY)).map((e) => e.scrollHeight - e.clientHeight));
  return {
    words: root.innerText.split(/\s+/).length,
    buttons: controls.filter((e) => e.tagName === 'BUTTON').length,
    controls: controls.length,
    hiddenPx,
    smallText: [...small].slice(0, 12),
    lowContrast: [...faint].slice(0, 12),
    smallTargets: targets.filter(({ r }) => r.height < 24 || r.width < 24).map(({ el, r }) => `${label(el)} ${Math.round(r.width)}x${Math.round(r.height)}`).slice(0, 12),
  };
};

const app = await electron.launch({
  executablePath: electronPath,
  args: [appDir, '--data-dir', dataDir, '--mute-audio'],
  cwd: repoRoot,
  env: { ...process.env, JARBAS_TEST_BRAIN: 'scripted', JARBAS_TEST_VOICE: 'fake', JARBAS_TEST_AGENTS: 'fake', JARBAS_TEST_HOME: home, JARBAS_TEST_HUD: 'single' },
});
let exitCode = 0;
try {
  const page = await canvasWindow(app);
  await page.setViewportSize({ width, height });
  await page.waitForSelector('.jc-canvas');
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 60_000 });
  const send = (m) =>
    page.evaluate(
      (msg) =>
        new Promise((resolve, reject) => {
          setTimeout(() => reject(new Error(`no answer: ${JSON.stringify(msg)}`)), 15_000);
          const id = `gallery:${Math.random().toString(36).slice(2)}`;
          const off = window.jarbas.on((r) => {
            if (r.id !== id) return;
            off();
            resolve(r);
          });
          window.jarbas.send({ ...msg, id });
        }),
      m,
    );
  const request = (req) => send({ type: 'request', req });
  const push = (msg) =>
    app.evaluate(({ BrowserWindow }, m) => {
      for (const w of BrowserWindow.getAllWindows()) if (/\/index\.html/.test(w.webContents.getURL())) w.webContents.send('jarbas:m2r', { type: 'push', msg: m });
    }, msg);
  const snap = async (name, selector = 'body') => {
    await sleep(350);
    await page.screenshot({ path: path.join(out, `${name}.png`) });
    report.push({ screen: name, ...(await page.evaluate(measure, selector)) });
  };
  const away = () => page.mouse.move(20, height - 120);

  await away();
  await sleep(1200);
  await snap('00-canvas-vazio');

  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, projectDir);
  await send({ type: 'pick-folder' });
  await request({ type: 'register_project', root: projectDir, name: 'Site da loja' });
  for (const title of ['Corrigir o carrinho', 'Servidor local']) await request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: projectDir, title } });
  for (const [title, goal] of [['Corrigir o carrinho', 'O total precisa somar o frete.'], ['Publicar a página de contato', 'Formulário e mapa no ar.'], ['Rever textos da home', 'Texto curto e direto.']]) await request({ type: 'create_task', title, notes: [goal], projectRoot: projectDir });
  for (const [category, text] of [['preferencia', 'Prefere respostas curtas.'], ['projeto', 'O site da loja usa Next.js.']]) await request({ type: 'add_memory', category, text });
  await sleep(2500);
  await away();
  await snap('01-canvas-sessoes');

  const island = page.locator('[data-ui="island"]');
  const openMenu = async () => {
    await island.hover();
    await page.locator('.jq-button').first().click();
    await page.waitForSelector('[role="menu"]');
  };
  await island.hover();
  await snap('02-ilha-aberta', '[data-ui="island"]');
  await openMenu();
  await snap('03-menu', '[role="menu"]');
  const items = await page.locator('[role="menuitem"]').evaluateAll((els) => els.map((e) => e.querySelector('.jq-label')?.textContent ?? e.textContent));
  await page.keyboard.press('Escape');

  const slug = (s) => s.normalize('NFD').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase();
  const DIALOG = '[role="dialog"][aria-modal="true"]';
  let n = 10;
  for (const label of items.filter((l) => !/Sair do Jarbas|Modo sistema|Mapa ao vivo|Recolher para a ilha|Painel/.test(l))) {
    await openMenu();
    await page.locator('[role="menuitem"]', { hasText: label }).first().click();
    await page.waitForSelector(DIALOG);
    await sleep(700);
    const tabs = await page.locator(`${DIALOG} [role="tab"]`).allInnerTexts();
    await snap(`${n}-${slug(label)}`, DIALOG);
    for (const [i, tab] of tabs.entries()) {
      if (i === 0) continue;
      await page.locator(`${DIALOG} [role="tab"]`, { hasText: tab }).first().click();
      await sleep(500);
      await snap(`${n}-${slug(label)}-${slug(tab)}`, DIALOG);
    }
    n += 1;
    for (let i = 0; i < 3 && (await page.locator(DIALOG).count()); i += 1) {
      await page.keyboard.press('Escape');
      await sleep(250);
    }
  }

  await away();
  await page.keyboard.press('Control+n');
  await page.waitForSelector(DIALOG);
  await snap('40-nova-sessao', DIALOG);
  await page.keyboard.press('Escape');

  await page.keyboard.press('Control+j');
  await sleep(500);
  await snap('41-conversa');
  await page.keyboard.press('Escape');

  const now = Date.now();
  await push({ type: 'brain_request', request: { id: 'g1', action: 'spawn_session', summary: 'Jarbas quer abrir uma sessão Claude no projeto "Site da loja":\nCorrigir o total do carrinho', createdAt: now, expiresAt: now + 120_000 } });
  await sleep(500);
  await snap('42-pedido', '[data-ui="island"]');

  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify({ size: `${width}x${height}`, screens: report }, null, 1));
  for (const r of report) console.log(r.screen.padEnd(38), `words ${r.words}  buttons ${r.buttons}  hidden ${r.hiddenPx}px  small ${r.smallText?.length}  faint ${r.lowContrast?.length}  tiny ${r.smallTargets?.length}`);
} catch (e) {
  exitCode = 1;
  console.error('gallery stopped:', e);
} finally {
  await app.close().catch(() => {});
}
console.log(`screens in ${out}`);
process.exit(exitCode);
