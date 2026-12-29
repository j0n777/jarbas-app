// End-to-end check of "Outros agentes" (Menu → Capacidades): Hermes, Grok Bot and Muse, and the wait signal.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/agents-check.mjs [screenshotDir]
//
// The real app + its supervised jarbasd on a temporary --data-dir, with stand-ins for the three agents (TEST ONLY:
// JARBAS_TEST_BRIDGES=fake): the fake programs of apps/jarbasd/test/fixtures and a Grok POST that is only written to a
// file. Nothing leaves this computer.
// Needs a display; not part of `pnpm test`.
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
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-agents-shots'));
fs.mkdirSync(shots, { recursive: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
const testHome = path.join(tmp, 'home');
fs.mkdirSync(testHome);
const callLog = path.join(tmp, 'hermes-calls.jsonl');
const grokLog = path.join(tmp, 'grok-posts.jsonl');
const modeFile = path.join(tmp, 'hermes-mode');
const setHermes = (mode) => fs.writeFileSync(modeFile, mode);
setHermes('');
const fixture = (name) => path.join(repoRoot, 'apps/jarbasd/test/fixtures', name);
fs.writeFileSync(
  path.join(testHome, '.jarbas-fake-bridges.json'),
  JSON.stringify({ node: process.execPath, hermes: [fixture('fake-hermes.mjs'), `--fake-log=${callLog}`, `--fake-mode=@${modeFile}`], muse: [fixture('fake-muse-mcp.mjs')], grokLog }),
);
const chats = () =>
  fs
    .readFileSync(callLog, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
    .filter((c) => c.args.includes('chat'));

const log = (...a) => console.log('[e2e]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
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

/** Every file of the data dir that holds `needle` in clear. */
const filesWith = (needle) =>
  fs
    .readdirSync(dataDir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name))
    .filter((f) => {
      try {
        return fs.readFileSync(f).includes(needle);
      } catch {
        return false; // locked by the running app: read again after it closes
      }
    })
    .map((f) => path.relative(dataDir, f));

const KEY = 'chave-de-teste-e2e-4f1c';
const MARK = 'texto-marcado-9d2e';
let exitCode = 0;
const app = await electron.launch({ executablePath: electronPath, args: [appDir, '--data-dir', dataDir], cwd: repoRoot, env: { ...process.env, JARBAS_TEST_BRIDGES: 'fake', JARBAS_TEST_HOME: testHome } });
try {
  const page = await canvasWindow(app);
  await page.setViewportSize({ width: 1280, height: 900 }).catch(() => {});
  await page.waitForSelector('.jc-canvas');
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 60_000 });
  const dialog = page.locator('[role="dialog"][aria-modal="true"]');
  const button = (name) => dialog.getByRole('button', { name, exact: true });
  const open = async () => {
    await page.locator('[data-ui="island"]').hover();
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Outros agentes' }).click();
    await waitFor(async () => (await dialog.count()) === 1, 'the dialog');
  };

  // ---- Hermes: a new conversation, long and multi-line, then the same one continued ----
  await open();
  check('the Menu opens "Outros agentes"', (await dialog.locator('h2').innerText()) === 'Outros agentes');
  const profile = dialog.getByLabel('Perfil');
  await profile.waitFor({ timeout: 30_000 });
  check('profiles are listed', (await profile.locator('option').count()) === 3, JSON.stringify(await profile.locator('option').allInnerTexts()));
  await profile.selectOption('trabalho');
  const session = dialog.getByLabel('Sessão');
  await waitFor(async () => (await session.locator('option').count()) === 5, 'the sessions of the profile');
  check('sessions are listed after "Conversa nova" and "Continuar a anterior"', true, JSON.stringify(await session.locator('option').allInnerTexts()));
  const long = `${MARK}\n${'linha com acentuação\n'.repeat(60)}fim`;
  const question = dialog.getByLabel('Pergunta', { exact: true });
  await question.fill(long);
  await shot(page, 'agents-hermes-long.png');
  await button('Enviar').click();
  const reply = dialog.getByLabel('Resposta do Hermes (texto de fora)');
  await reply.waitFor({ timeout: 30_000 });
  check('a long multi-line text reaches Hermes whole', chats().at(-1).query === long, `${long.length} chars`);
  check('the first question starts a new conversation', !chats().at(-1).args.includes('--resume'));
  await shot(page, 'agents-hermes-reply.png');
  await question.fill('e agora?');
  await button('Enviar').click();
  await waitFor(async () => chats().length === 2 && (await reply.inputValue()).includes('e agora?'), 'the second answer');
  const second = chats().at(-1).args;
  check('the next question continues the session Hermes returned', second[second.indexOf('--resume') + 1] === '20261116_000000_fake', JSON.stringify(second.filter((a) => !/[\\/]/.test(a))));
  await question.fill('x'.repeat(4001));
  check('over 4000 characters "Enviar" is off', await button('Enviar').isDisabled());

  // ---- the wait: dialog, island and HUD; cancel ----
  setHermes('slow');
  await question.fill('pergunta demorada');
  await button('Enviar').click();
  const island = page.locator('[data-ui="island"] [data-ui="bridge-wait"]');
  await waitFor(async () => (await island.count()) === 1, 'the wait in the island');
  const said = await island.innerText();
  check('the island says who is being waited for', /Esperando o Hermes \(perfil trabalho\)/.test(said), JSON.stringify(said));
  await page.evaluate(() => window.jarbas.send({ type: 'hud_toggle' }));
  const hud = await waitFor(() => app.windows().find((w) => w.url().includes('hud.html')), 'the HUD window');
  await hud.waitForSelector('[data-ui="bridge-wait"]', { timeout: 20_000 });
  check('the HUD shows the wait and cannot cancel it', (await hud.locator('[data-ui="bridge-wait"] button').count()) === 0);
  await sleep(1500);
  await shot(hud, 'agents-wait-hud.png');
  await page.evaluate(() => window.jarbas.send({ type: 'hud_toggle' }));
  await page.keyboard.press('Escape');
  check('the dialog stays open while it waits', (await dialog.count()) === 1);
  await shot(page, 'agents-wait-dialog.png');
  const cancelledAt = Date.now();
  await button('Cancelar').click();
  await dialog.getByText('Pergunta cancelada.').waitFor({ timeout: 10_000 });
  check('"Cancelar" ends the wait at once', Date.now() - cancelledAt < 10_000, `${Date.now() - cancelledAt} ms`);
  await waitFor(async () => (await island.count()) === 0, 'the island clean again', 5_000);
  check('the island clears when the wait ends', true);
  check('the typed text is kept after a cancel', (await question.inputValue()) === 'pergunta demorada');

  // ---- Grok Bot: address, key, a send ----
  await dialog.getByRole('tab', { name: 'Grok Bot' }).click();
  await dialog.getByLabel('Endereço da rotina').fill('https://grok-e2e.invalid/hook/segredo-do-caminho');
  await button('Salvar endereço').click();
  await dialog.getByText('Cadastrado no servidor grok-e2e.invalid.').waitFor({ timeout: 10_000 });
  await dialog.getByLabel('Chave da rotina').fill(KEY);
  await button('Salvar chave').click();
  await dialog.getByText('Chave cadastrada.').first().waitFor({ timeout: 10_000 });
  check('the key field is empty after saving', (await dialog.getByLabel('Chave da rotina').inputValue()) === '');
  check('the address is shown by its server only', !(await dialog.innerText()).includes('segredo-do-caminho'));
  await dialog.getByRole('switch', { name: 'Ponte com o Grok Bot ligada' }).click();
  await dialog.getByLabel('Mensagem', { exact: true }).fill(`${MARK} para o Grok`);
  await waitFor(async () => !(await button('Enviar').isDisabled()), '"Enviar" on');
  await shot(page, 'agents-grok.png');
  await button('Enviar').click();
  await dialog.getByText(/O Grok Bot aceitou o envio/).waitFor({ timeout: 20_000 });
  const post = JSON.parse(fs.readFileSync(grokLog, 'utf8').trim());
  check('the POST carries the text and the key as Bearer, to the routine address', post.url.startsWith('https://grok-e2e.invalid/') && post.body.includes(MARK) && JSON.stringify(post.headers).includes(`Bearer ${KEY}`));
  check('"accepted" is not told as "finished"', (await dialog.innerText()).includes('não quer dizer que terminou'));

  // ---- Muse: off by default, labelled experimental ----
  await dialog.getByRole('tab', { name: 'Muse' }).click();
  const muse = dialog.getByRole('switch', { name: 'Ponte com o Muse ligada' });
  await muse.waitFor({ timeout: 20_000 });
  check('Muse starts off and says it is experimental and unofficial', !(await muse.isChecked()) && (await dialog.innerText()).includes('Ponte experimental, não oficial'));
  await shot(page, 'agents-muse.png');
  await muse.click();
  await dialog.getByText(/Programa encontrado/).waitFor({ timeout: 20_000 });
  await dialog.getByRole('textbox', { name: 'Pergunta', exact: true }).fill(`${MARK} para o Muse`);
  await button('Enviar').click();
  const museReply = dialog.getByLabel('Resposta do Muse (texto de fora)');
  await museReply.waitFor({ timeout: 30_000 });
  check('Muse answers in the dialog', (await museReply.inputValue()) !== '', JSON.stringify(await museReply.inputValue()));
  await shot(page, 'agents-muse-reply.png');
  await page.keyboard.press('Escape');
  await waitFor(async () => (await dialog.count()) === 0, 'closed by Esc');
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
  await shot(await canvasWindow(app), 'agents-error.png').catch(() => {});
} finally {
  await app.close().catch(() => {});
}
await sleep(1500);
if (!exitCode) {
  check('the key is nowhere in clear in the data dir', filesWith(KEY).length === 0, JSON.stringify(filesWith(KEY)));
  check('no question text is kept in the data dir (audit holds metadata only)', filesWith(MARK).length === 0, JSON.stringify(filesWith(MARK)));
}

const failed = results.filter((r) => !r.ok);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}; screenshots in ${shots}`);
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
process.exit(failed.length > 0 || exitCode ? 1 : 0);
