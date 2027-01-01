// End-to-end check of the canvas (Plan 3A Task 5), driven by Playwright's Electron support.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/canvas-check.mjs [screenshotDir]
//
// Starts the real app (real main, preload, bridge and jarbasd) on a temporary --data-dir, then, from the renderer
// page itself, sends `register_project` and three `spawn_session` (shell) through `window.jarbas` — the same IPC
// path the UI uses (preload validation → main's sender/frame check → bridge allowlist → daemon). Then it drives
// the windows with the mouse and keyboard and saves screenshots. Needs a display; not part of `pnpm test`.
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
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-canvas-shots'));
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

const app = await electron.launch({
  executablePath: electronPath,
  args: [appDir, '--data-dir', dataDir],
  cwd: repoRoot,
  env: { ...process.env },
});
// the main process's own stderr (JSON log lines): printed only when the daemon fails to exit with the app
let mainStderr = '';
app.process().stderr?.on('data', (d) => {
  mainStderr = (mainStderr + d).slice(-4000);
});
let exitCode = 0;
try {
  const page = await canvasWindow(app);
  await page.setViewportSize?.({ width: 1400, height: 900 }).catch(() => {});
  await page.waitForSelector('.jc-canvas');
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 60_000 });
  log('connected');

  // ---- renderer → main → daemon, from the page itself ----
  // register_project is only forwarded for a folder the native picker returned (Task 8): stub the picker in main.
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, projectDir);
  const ipc = await page.evaluate(async ({ root }) => {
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
    const out = {};
    await new Promise((resolve) => {
      const off = window.jarbas.on((m) => {
        if (m.type === 'response' && m.id === 'e2e:pick') {
          off();
          resolve(m);
        }
      });
      window.jarbas.send({ type: 'pick-folder', id: 'e2e:pick' });
    });
    out.register = await request({ type: 'register_project', root, name: 'e2e' });
    out.spawns = [];
    for (let i = 1; i <= 3; i++) out.spawns.push(await request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: root, title: `shell ${i}` } }));
    // a request outside the allowlist must be refused by the preload/bridge, never reach the daemon
    out.shutdown = await Promise.race([
      request({ type: 'shutdown' }).then((m) => ({ answered: m })),
      new Promise((r) => setTimeout(() => r({ answered: null }), 1500)),
    ]);
    return out;
  }, { root: projectDir });
  check('register_project via renderer IPC', ipc.register.ok === true, JSON.stringify(ipc.register).slice(0, 160));
  check('spawn_session x3 via renderer IPC', ipc.spawns.every((s) => s.ok && s.result?.status), ipc.spawns.map((s) => `${s.ok}:${s.result?.status}`).join(','));
  check('shutdown is not available to the renderer', ipc.shutdown.answered === null || ipc.shutdown.answered.ok === false, JSON.stringify(ipc.shutdown));
  const ids = ipc.spawns.map((s) => s.result.id);

  await waitFor(async () => (await page.locator('[data-window]').count()) === 3, '3 windows');
  check('three windows on the canvas', true);
  await waitFor(async () => (await page.locator('.jw-badge', { hasText: 'rodando' }).count()) === 3, 'badges rodando', 30_000);
  await sleep(2500); // let the shells print their prompt
  await page.screenshot({ path: path.join(shots, '01-three-windows.png') });

  const win = (id) => page.locator(`[data-window="${id}"]`);
  const box = async (id) => win(id).boundingBox();

  // ---- layout mode: Mosaico (automatic tiling) is the default; the free-layout checks below run in Livre ----
  {
    const mode = page.locator('[data-ui="layout-mode"]');
    const pressed = () => mode.locator('button[aria-pressed="true"]').innerText().catch(() => '');
    await waitFor(async () => (await pressed()) === 'Mosaico', 'default mode Mosaico');
    const boxes = await Promise.all(ids.map((id) => box(id)));
    const overlap = (a, b) => a.x < b.x + b.width - 1 && b.x < a.x + a.width - 1 && a.y < b.y + b.height - 1 && b.y < a.y + a.height - 1;
    const clash = boxes.some((a, i) => boxes.some((b, j) => j > i && overlap(a, b)));
    check('Mosaico (default): the three windows are tiled without overlapping', !clash, JSON.stringify(boxes.map((b) => [b.x, b.y, b.width, b.height].map(Math.round))));
    await mode.getByRole('button', { name: 'Livre' }).click();
    await waitFor(async () => (await pressed()) === 'Livre', 'Livre mode');
    check('the mode switch goes to Livre (free drag/resize)', true);
  }

  // ---- move (drag the title bar) ----
  {
    const before = await box(ids[0]);
    const bar = win(ids[0]).locator('.jw-bar');
    const b = await bar.boundingBox();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width / 2 + 260, b.y + b.height / 2 + 100, { steps: 12 }); // right/down: the tiled window starts at the left edge and is as tall as the screen
    await page.mouse.up();
    await sleep(200);
    const after = await box(ids[0]);
    const bar_ = await page.locator('[data-ui="dock"]').boundingBox();
    check('drag moves the window', Math.abs(after.x - (before.x + 260)) < 20, `${before.x},${before.y} -> ${after.x},${after.y}`);
    check('a window dragged down stops above the bottom bar', after.y + after.height <= bar_.y + 1, JSON.stringify({ win: after, bar: bar_ }));
  }

  // click a visible part of the title bar (a real click, like a user picking the window out of the pile)
  const raise = async (id) => {
    const pt = await page.evaluate((wid) => {
      const bar = document.querySelector(`[data-window="${wid}"] .jw-bar`);
      const r = bar.getBoundingClientRect();
      for (let x = r.right - 20; x > r.left + 70; x -= 10) {
        const el = document.elementFromPoint(x, r.top + r.height / 2);
        if (el && bar.contains(el)) return { x, y: r.top + r.height / 2 };
      }
      return null;
    }, id);
    if (!pt) throw new Error(`title bar of ${id} is fully covered`);
    await page.mouse.click(pt.x, pt.y);
  };

  // ---- resize (bottom-right corner) ----
  {
    await raise(ids[1]);
    {
      // the tiled window sits at the right edge of the 1400 px viewport: growing it would push its corner handle off
      // screen (nothing can be grabbed there). Pull it left first with its title bar.
      const bar = await win(ids[1]).locator('.jw-bar').boundingBox();
      await page.mouse.move(bar.x + 100, bar.y + bar.height / 2);
      await page.mouse.down();
      await page.mouse.move(bar.x + 100 - 500, bar.y + bar.height / 2, { steps: 8 });
      await page.mouse.up();
      await sleep(200);
    }
    const before = await box(ids[1]);
    const h = await win(ids[1]).locator('.jw-resize').boundingBox();
    await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
    await page.mouse.down();
    await page.mouse.move(h.x + 160, h.y + 90, { steps: 10 });
    await page.mouse.up();
    await sleep(300);
    const after = await box(ids[1]);
    check('corner drag resizes the window', after.width > before.width + 100 && after.height > before.height + 50, `${before.width}x${before.height} -> ${after.width}x${after.height}`);
    // shrinking far below the minimum stops at 320×180 (at zoom 1)
    const h2 = await win(ids[1]).locator('.jw-resize').boundingBox();
    await page.mouse.move(h2.x + 5, h2.y + 5);
    await page.mouse.down();
    await page.mouse.move(h2.x - 2000, h2.y - 2000, { steps: 5 });
    await page.mouse.up();
    await sleep(200);
    const min = await box(ids[1]);
    check('minimum size 320x180', Math.round(min.width) === 320 && Math.round(min.height) === 180, `${min.width}x${min.height}`);
    // grow back for the typing screenshot
    const h3 = await win(ids[1]).locator('.jw-resize').boundingBox();
    await page.mouse.move(h3.x + 5, h3.y + 5);
    await page.mouse.down();
    await page.mouse.move(h3.x + 260, h3.y + 120, { steps: 5 });
    await page.mouse.up();
  }
  await page.screenshot({ path: path.join(shots, '02-moved-resized.png') });

  // ---- focus: click raises z and paints the blue border ----
  {
    await raise(ids[0]); // a visible point of the bar (the window was moved and may be covered in part)
    const focused = await page.locator('.jw.is-focused').getAttribute('data-window');
    const zs = await page.$$eval('[data-window]', (els) => els.map((e) => [e.getAttribute('data-window'), Number(getComputedStyle(e).zIndex)]));
    const top = zs.sort((a, b) => b[1] - a[1])[0][0];
    check('click focuses and raises the window', focused === ids[0] && top === ids[0], JSON.stringify(zs));
  }

  // ---- minimize and restore ----
  {
    await raise(ids[2]);
    await win(ids[2]).locator('.jw-yellow').click();
    await sleep(200);
    const gone = (await win(ids[2]).count()) === 0;
    const chip = page.locator('.ji-mini[aria-label="Restaurar shell 3"]');
    check('yellow minimizes (xterm unmounted, island mini icon shown)', gone && (await chip.count()) === 1 && (await page.locator('.xterm').count()) === 2);
    await page.screenshot({ path: path.join(shots, '03-minimized.png') });
    await chip.click();
    await waitFor(async () => (await win(ids[2]).locator('.xterm-rows').count()) === 1, 'restored terminal');
    await sleep(500);
    const text = await win(ids[2]).locator('.xterm-rows').innerText();
    check('restore re-mounts the terminal from the buffer (prompt back)', text.trim().length > 0, JSON.stringify(text.trim().slice(0, 80)));
  }

  // ---- maximize and restore ----
  {
    await raise(ids[0]);
    await win(ids[0]).locator('.xterm').evaluate((el) => (el.dataset.e2eMark = 'same'));
    await win(ids[0]).locator('.jw-green').click();
    await sleep(300);
    const max = await box(ids[0]);
    // it fills what the session list leaves: from the list to the window's right edge
    const free = await page.evaluate(() => window.innerWidth - (document.querySelector('.jbd-side')?.getBoundingClientRect().right ?? 0));
    check('green maximizes', (await win(ids[0]).getAttribute('class')).includes('is-max') && max.width > free - 50 && max.width <= free, `${max.width}x${max.height}, free ${free}`);
    await page.screenshot({ path: path.join(shots, '04-maximized.png') });
    await win(ids[0]).locator('.jw-green').click();
    await sleep(300);
    const back = await box(ids[0]);
    check('green again restores', back.width < 900, `${back.width}x${back.height}`);
    check('maximize/restore keeps the same xterm (no re-mount)', (await win(ids[0]).locator('.xterm[data-e2e-mark="same"]').count()) === 1);
  }

  // ---- type in the focused terminal ----
  {
    await raise(ids[1]);
    await win(ids[1]).locator('.jw-body').click({ position: { x: 60, y: 40 } });
    await sleep(200);
    await page.keyboard.type('echo ok');
    await page.keyboard.press('Enter');
    const rows = win(ids[1]).locator('.xterm-rows');
    await waitFor(async () => (await rows.innerText()).split('\n').some((l) => l.trim() === 'ok'), 'echo ok output', 15_000);
    const others = await Promise.all([ids[0], ids[2]].map(async (id) => (await win(id).locator('.xterm-rows').innerText()).includes('echo ok')));
    check('typing goes to the focused terminal only; `echo ok` printed ok', others.every((x) => !x));
    await page.screenshot({ path: path.join(shots, '05-echo-ok.png') });
  }


  const lastNumber = async (id) => {
    const lines = (await win(id).locator('.xterm-rows').innerText()).split('\n').map((l) => l.trim());
    const nums = lines.filter((l) => /^\d+$/.test(l));
    return nums.length ? Number(nums[nums.length - 1]) : undefined;
  };
  const typeLine = async (text) => {
    await page.keyboard.type(text);
    await page.keyboard.press('Enter');
  };

  // ---- resize reaches the pty (resize_session, debounced) ----
  {
    await typeLine('cls; $Host.UI.RawUI.WindowSize.Width');
    const before = await waitFor(() => lastNumber(ids[1]), 'pty width before', 10_000);
    const h = await win(ids[1]).locator('.jw-resize').boundingBox();
    await page.mouse.move(h.x + 5, h.y + 5);
    await page.mouse.down();
    await page.mouse.move(h.x + 305, h.y + 5, { steps: 6 });
    await page.mouse.up();
    await sleep(600); // 150 ms debounce + round trip
    await win(ids[1]).locator('.jw-body').click({ position: { x: 60, y: 60 } });
    await typeLine('cls; $Host.UI.RawUI.WindowSize.Width');
    const after = await waitFor(async () => {
      const n = await lastNumber(ids[1]);
      return n !== undefined && n !== before ? n : undefined;
    }, 'pty width after', 10_000).catch(() => undefined);
    check('window resize resizes the pty (resize_session)', after !== undefined && after >= before + 30, `${before} -> ${after} cols`);
    // back to the previous width so the other windows' title bars stay reachable
    const h2 = await win(ids[1]).locator('.jw-resize').boundingBox();
    await page.mouse.move(h2.x + 5, h2.y + 5);
    await page.mouse.down();
    await page.mouse.move(h2.x - 295, h2.y + 5, { steps: 6 });
    await page.mouse.up();
    await win(ids[1]).locator('.jw-body').click({ position: { x: 60, y: 60 } });
  }

  // ---- reserved shortcuts bubble out of the terminal ----
  {
    await page.evaluate(() => {
      window.__keys = [];
      window.addEventListener('keydown', (e) => window.__keys.push(`${e.ctrlKey ? 'C-' : ''}${e.key}:${e.defaultPrevented}`));
    });
    await page.keyboard.press('Control+n');
    // Ctrl+N opened "Nova sessão" (Task 8); Esc closes it and gives focus back to the terminal.
    await page.waitForSelector('[role="dialog"][aria-modal="true"]');
    await page.keyboard.press('Escape');
    await page.waitForSelector('[role="dialog"]', { state: 'detached' });
    check('Ctrl+N dialog closed by Esc returns focus to the terminal', await page.evaluate(() => !!document.activeElement?.closest('[data-window]')));
    await page.keyboard.press('Control+j');
    // Ctrl+J opened the dock's conversation (Task 7); Ctrl+J again closes it and gives focus back to the terminal.
    await page.waitForSelector('.jd-panel');
    await page.keyboard.press('Control+j');
    await page.waitForSelector('.jd-panel', { state: 'detached' });
    await page.keyboard.press('Control+l'); // a normal terminal key, for contrast: xterm consumes it
    const keys = await page.evaluate(() => window.__keys);
    await typeLine('echo "aaaa bbbb cccc dddd eeee ffff gggg hhhh iiii zebra42"');
    await waitFor(async () => (await win(ids[1]).locator('.xterm-rows').innerText()).split('\n').some((l) => l.trim().startsWith('aaaa bbbb')), 'word line');
    check('Ctrl+N / Ctrl+J are not swallowed by xterm', keys.some((k) => k.startsWith('C-n:')) && keys.some((k) => k.startsWith('C-j:')) && !keys.includes('C-l:false'), keys.join(' '));
  }

  // ---- pan and zoom ----
  {
    const t0 = await page.$eval('.jc-world', (e) => e.style.transform);
    await page.mouse.move(1300, 120);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, 300);
    await page.keyboard.up('Control');
    await sleep(300);
    const t1 = await page.$eval('.jc-world', (e) => e.style.transform);
    const scale = Number(/scale\(([\d.]+)\)/.exec(t1)?.[1]);
    check('ctrl+wheel zooms out (clamped ≥ 0.4)', scale < 1 && scale >= 0.4, `${t0} -> ${t1}`);

    // xterm mouse mapping at zoom != 1: double click on a word far to the right selects exactly that word
    const word = await win(ids[1]).locator('.xterm-rows').evaluate((rows) => {
      const walker = document.createTreeWalker(rows, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const i = n.textContent.indexOf('zebra42');
        const row = n.parentElement.closest('.xterm-rows > div');
        if (i >= 0 && row && row.textContent.trim().startsWith('aaaa')) {
          const r = document.createRange();
          r.setStart(n, i + 2);
          r.setEnd(n, i + 3);
          const b = r.getBoundingClientRect();
          return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
        }
      }
      return null;
    });
    await page.mouse.dblclick(word.x, word.y);
    await sleep(200);
    const selected = await win(ids[1]).locator('.xterm').evaluate((el) => {
      const dt = new DataTransfer();
      el.querySelector('textarea').dispatchEvent(new ClipboardEvent('copy', { clipboardData: dt, bubbles: true, cancelable: true }));
      return dt.getData('text/plain');
    });
    check(`double click selects the word under the cursor at zoom ${scale.toFixed(2)}`, selected === 'zebra42', JSON.stringify(selected));
    await page.screenshot({ path: path.join(shots, '06b-zoomed-selection.png') });
    await page.mouse.move(1300, 120);
    await page.mouse.down();
    await page.mouse.move(1200, 200, { steps: 5 });
    await page.mouse.up();
    const t2 = await page.$eval('.jc-world', (e) => e.style.transform);
    check('dragging the background pans', t2 !== t1, t2);
    await page.mouse.dblclick(1350, 860);
    await sleep(300);
    const visible = await page.$$eval('[data-window]', (els) =>
      els.every((e) => {
        const r = e.getBoundingClientRect();
        return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
      }),
    );
    check('double click on the background fits all windows', visible);
    await page.screenshot({ path: path.join(shots, '06-fit-all.png') });
  }

  // ---- stop with confirmation ----
  {
    await raise(ids[2]);
    await win(ids[2]).locator('.jw-red').click();
    const pop = page.locator('.jw-confirm-fixed'); // portal: outside the window, above the island
    await pop.waitFor();
    check('red shows the stop confirmation', (await pop.innerText()).includes('Parar a sessão'));
    await page.screenshot({ path: path.join(shots, '07-stop-confirm.png') });
    await pop.locator('button', { hasText: 'Parar' }).click();
    await waitFor(async () => (await win(ids[2]).locator('.jw-badge').innerText()) === 'parada', 'badge parada', 15_000);
    check('Parar stops the session (badge parada)', true);
    await page.screenshot({ path: path.join(shots, '08-stopped.png') });
  }

  // ---- layout persisted by main ----
  {
    await sleep(900);
    const file = path.join(dataDir, 'desktop', 'layout.json');
    const layout = JSON.parse(fs.readFileSync(file, 'utf8'));
    check('layout.json saved with the three windows', ids.every((id) => layout.windows[id]), Object.keys(layout.windows).join(','));
  }

  // ---- reload: the layout comes back from main (layout:load) ----
  {
    const before = Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await box(id)])));
    const t0 = await page.$eval('.jc-world', (e) => e.style.transform);
    await page.reload();
    await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 30_000 });
    await waitFor(async () => (await page.locator('[data-window]').count()) === 3, 'windows after reload');
    await sleep(500);
    const after = Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await box(id)])));
    const t1 = await page.$eval('.jc-world', (e) => e.style.transform);
    const same = ids.every((id) => Math.abs(before[id].x - after[id].x) < 1 && Math.abs(before[id].y - after[id].y) < 1 && Math.abs(before[id].width - after[id].width) < 1);
    check('reload restores window positions, sizes and the viewport', same && t0 === t1, `${t0} / ${t1}`);
    // The stopped session has no live pty that could redraw: its text can only come from main's output:snapshot.
    const text = await win(ids[2]).locator('.xterm-rows').innerText();
    check('a reloaded renderer gets terminal history back (output:snapshot), even for a stopped session', text.includes('PS '), JSON.stringify(text.trim().slice(0, 60)));
  }

  // ---- a flood of output does not freeze the UI ----
  {
    await raise(ids[0]);
    await win(ids[0]).locator('.jw-body').click({ position: { x: 60, y: 60 } });
    await typeLine("1..400000 | % { 'linha ' + $_ + ' ' + ('x' * 70) }");
    await sleep(800);
    const gaps = await page.evaluate(
      () =>
        new Promise((resolve) => {
          const out = [];
          let last = performance.now();
          const end = last + 4000;
          const tick = (t) => {
            out.push(t - last);
            last = t;
            if (t < end) requestAnimationFrame(tick);
            else resolve({ frames: out.length, max: Math.max(...out), p95: out.sort((a, b) => a - b)[Math.floor(out.length * 0.95)] });
          };
          requestAnimationFrame(tick);
        }),
    );
    check('UI keeps rendering during an output flood', gaps.max < 500 && gaps.frames > 60, `frames=${gaps.frames} in 4 s, max gap ${gaps.max.toFixed(0)} ms, p95 ${gaps.p95.toFixed(0)} ms`);
    await page.screenshot({ path: path.join(shots, '09-flood.png') });
    await page.keyboard.press('Control+c');
    await sleep(1500);
    const rows0 = win(ids[0]).locator('.xterm-rows');
    const b0 = await win(ids[0]).locator('.jw-body').boundingBox();
    const before = await rows0.innerText();
    await page.mouse.move(b0.x + b0.width / 2, b0.y + b0.height / 2);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -400);
    await page.keyboard.up('Control');
    await sleep(300);
    const after = await rows0.innerText();
    check('ctrl+wheel over a terminal zooms the canvas without scrolling the terminal', before === after);
    await page.mouse.dblclick(24, 880);
    await sleep(300);
  }

  // ---- 20 windows: pan stays smooth and does not touch the windows ----
  {
    const more = await page.evaluate(async ({ root }) => {
      let n = 100;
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
      const out = [];
      for (let i = 4; i <= 20; i++) out.push(await request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: root, title: `shell ${i}` } }));
      return out.filter((r) => r.ok).length;
    }, { root: projectDir });
    await waitFor(async () => (await page.locator('[data-window]').count()) === 20, '20 windows', 60_000);
    await sleep(3000);
    await page.mouse.dblclick(24, 880); // empty canvas corner (left of every window)
    await sleep(500);
    await page.screenshot({ path: path.join(shots, '10-twenty-windows.png') });
    await page.evaluate(() => {
      window.__mut = 0;
      window.__obs = new MutationObserver((list) => {
        for (const m of list) if (m.target instanceof Element && m.target.hasAttribute('data-window')) window.__mut++;
      });
      window.__obs.observe(document.querySelector('.jc-world'), { attributes: true, subtree: true, attributeFilter: ['style', 'class'] });
      window.__gaps = [];
      let last = performance.now();
      window.__run = true;
      const tick = (t) => {
        window.__gaps.push(t - last);
        last = t;
        if (window.__run) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    await page.mouse.move(700, 450);
    await page.mouse.down({ button: 'middle' });
    for (let i = 0; i < 60; i++) await page.mouse.move(700 + Math.sin(i / 6) * 300, 450 + Math.cos(i / 6) * 150);
    await page.mouse.up({ button: 'middle' });
    const r = await page.evaluate(() => {
      window.__run = false;
      window.__obs.disconnect();
      const g = window.__gaps.slice(1);
      return { mutations: window.__mut, frames: g.length, max: Math.max(...g), avg: g.reduce((a, b) => a + b, 0) / g.length };
    });
    check('20 windows: middle-drag pan with no window re-render', more === 17 && r.mutations === 0 && r.max < 200, `spawned ${more}, window mutations ${r.mutations}, frames ${r.frames}, avg ${r.avg.toFixed(1)} ms, max ${r.max.toFixed(0)} ms`);
  }
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
} finally {
  const closeStart = Date.now();
  await app.close().catch(() => {});
  const closeMs = Date.now() - closeStart;
  // the daemon must exit with the app (graceful shutdown removes its runtime file)
  const runtime = path.join(dataDir, 'run', 'daemon.json');
  const gone = await waitFor(async () => !fs.existsSync(runtime), 'daemon exit', 15_000).catch(() => false);
  check('daemon exited with the app', !!gone, gone ? '' : `app.close() took ${closeMs} ms; run/: ${fs.readdirSync(path.join(dataDir, 'run')).join(', ')}; main stderr tail: ${mainStderr.split('\n').filter(Boolean).slice(-5).join(' | ')}`);
}

const failed = results.filter((r) => !r.ok);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}; screenshots in ${shots}`);
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
process.exit(failed.length > 0 || exitCode ? 1 : 0);
