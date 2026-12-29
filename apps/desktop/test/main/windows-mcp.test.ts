import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { WINMCP_ALLOWED, WINMCP_ENV, WINMCP_VERSION, WinMcpDown, WinMcpToolError, WinMcpUnavailable, WindowsMcp, checkWinMcpCall, parseSnapshot, snapshotScale, snapshotSize, unwrapSnapshot, winMcpShortcut, type WinMcpTool } from '../../src/main/pc/windows-mcp';

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-winmcp.mjs');
const dirs: string[] = [];
const opened: WindowsMcp[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((w) => w.close()));
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function setup(env: Record<string, string> = {}, o: { command?: string; args?: string[] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-winmcp-'));
  dirs.push(dir);
  const logFile = path.join(dir, 'server.log');
  const logs: string[] = [];
  const w = new WindowsMcp({
    log: (m, x) => logs.push(`${m} ${JSON.stringify(x ?? {})}`),
    command: o.command ?? process.execPath,
    args: o.args ?? [FIXTURE],
    env: { FAKE_LOG: logFile, FAKE_CRASH_FLAG: path.join(dir, 'crashed'), ...env },
    connectTimeoutMs: 20_000,
  });
  opened.push(w);
  const entries = (): Record<string, unknown>[] => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : []);
  const calls = (name?: string) => entries().filter((e) => typeof e.call === 'string' && (name === undefined || e.call === name));
  const spawns = () => entries().filter((e) => e.spawn === true);
  return { w, logs, calls, spawns, logFile };
}

describe('WindowsMcp (the MCP client of Windows-MCP, against a fake stdio server)', () => {
  it('is pinned to 0.9.1 and its allowlist is exactly Snapshot, Screenshot, Click, Type, Scroll, Shortcut, App', () => {
    expect(WINMCP_VERSION).toBe('0.9.1');
    expect([...WINMCP_ALLOWED]).toEqual(['Snapshot', 'Screenshot', 'Click', 'Type', 'Scroll', 'Shortcut', 'App']);
  });

  it('starts the server lazily, on the first call, and only once', async () => {
    const t = setup();
    expect(t.spawns()).toHaveLength(0);
    const r = await t.w.call('Snapshot', {});
    expect(r.text).toContain('UI Tree:');
    await t.w.call('Click', { loc: [1, 2] });
    expect(t.spawns()).toHaveLength(1);
  });

  it('always turns telemetry off, even when the caller asks for it on', async () => {
    expect(WINMCP_ENV.ANONYMIZED_TELEMETRY).toBe('false');
    const t = setup({ ANONYMIZED_TELEMETRY: 'true', POSTHOG_API_KEY: 'phc_real' });
    await t.w.call('Snapshot', {});
    expect(t.spawns()[0]).toMatchObject({ telemetry: 'false', posthog: '' });
  });

  it('never calls anything outside the allowlist, even though the server lists it', async () => {
    const t = setup();
    await t.w.ensure(); // the fake lists PowerShell, FileSystem, Registry, Process, Clipboard, Move, Scrape, Notification too
    for (const name of ['PowerShell', 'FileSystem', 'Registry', 'Process', 'Clipboard', 'Move', 'Scrape', 'Notification', 'Wait', 'powershell', '']) {
      await expect(t.w.call(name as WinMcpTool, { command: 'whoami' }), name).rejects.toBeInstanceOf(WinMcpToolError);
    }
    expect(t.calls()).toHaveLength(0);
  });

  it('App never launches an executable: only launch (by name), switch and resize', async () => {
    const t = setup();
    for (const args of [{ mode: 'launch_executable', executable: 'C:\\x.exe' }, { mode: 'launch', name: 'x', executable: 'C:\\x.exe' }, { mode: 'switch', args: ['a'] }, { mode: 'resize', cwd: 'C:\\' }, { mode: 'nope' }]) {
      await expect(t.w.call('App', args), JSON.stringify(args)).rejects.toBeInstanceOf(WinMcpToolError);
    }
    expect(t.calls()).toHaveLength(0);
    await t.w.call('App', { mode: 'switch', name: 'Bloco' });
    expect(t.calls('App')).toHaveLength(1);
    expect(() => checkWinMcpCall('App', { mode: 'launch', name: 'Spotify' })).not.toThrow();
  });

  it('returns the text and the image block, and turns the server\'s own error into WinMcpToolError', async () => {
    const t = setup();
    const r = await t.w.call('Screenshot', {});
    expect(r.image).toEqual({ data: 'UE5H', mimeType: 'image/png' });
    await expect(t.w.call('Click', { loc: [-1, 0] })).rejects.toThrow('boom');
  });

  it('a server that cannot start is WinMcpUnavailable, and the next call fails at once (no second wait)', async () => {
    const t = setup({}, { command: path.join(os.tmpdir(), 'no-such-binary-for-jarbas') });
    await expect(t.w.call('Snapshot', {})).rejects.toBeInstanceOf(WinMcpUnavailable);
    const t0 = Date.now();
    await expect(t.w.ensure()).rejects.toBeInstanceOf(WinMcpUnavailable);
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it('a server that lacks the tools the Jarbas needs is unavailable', async () => {
    const t = setup({ FAKE_MISSING: '1' });
    await expect(t.w.ensure()).rejects.toBeInstanceOf(WinMcpUnavailable);
  });

  it('an input that kills the server is never repeated (it may have happened); the next call restarts it once', async () => {
    const t = setup({ FAKE_CRASH_TOOL: 'Click' });
    await t.w.call('Snapshot', {});
    await expect(t.w.call('Click', { loc: [1, 2] })).rejects.toBeInstanceOf(WinMcpDown);
    expect(t.calls('Click')).toHaveLength(1);
    const r = await t.w.call('Snapshot', {});
    expect(r.text).toContain('UI Tree:');
    expect(t.spawns()).toHaveLength(2);
  });

  it('a read that kills the server is repeated once on the restarted one', async () => {
    const t = setup({ FAKE_CRASH_TOOL: 'Snapshot' });
    const r = await t.w.call('Snapshot', {});
    expect(r.text).toContain('UI Tree:');
    expect(t.calls('Snapshot')).toHaveLength(2);
    expect(t.spawns()).toHaveLength(2);
  });

  it('close() stops the server and a later call starts a new one', async () => {
    const t = setup();
    await t.w.call('Snapshot', {});
    await t.w.close();
    await t.w.call('Snapshot', {});
    expect(t.spawns()).toHaveLength(2);
  });
});

describe('parseSnapshot', () => {
  const text = `UI Tree:
window "Bloco de Notas"
├── [#1] (100,200) button "Salvar"  [action: click]
├── [#2] (300,400) edit "Texto"  [action: fill]  [focused]
├── (320,420) text "so um texto"
└── [#3] (500,600) edit "Senha"  [action: fill]  [password]
window "Outra"
└── [#4] (-20,30) combobox "Lista \\"x\\""  [action: click]`;
  it('lists the labelled elements with their center, role and window; unlabelled text is not an element', () => {
    const els = parseSnapshot(text);
    expect(els.map((e) => [e.label, e.kind, e.name, e.cx, e.cy, e.password, e.window])).toEqual([
      [1, 'Button', 'Salvar', 100, 200, false, 'Bloco de Notas'],
      [2, 'Edit', 'Texto', 300, 400, false, 'Bloco de Notas'],
      [3, 'Edit', 'Senha', 500, 600, true, 'Bloco de Notas'],
      [4, 'ComboBox', 'Lista \\"x\\"', -20, 30, false, 'Outra'],
    ]);
  });
  it('caps the list and the names like the Jarbas engine does', () => {
    const many = Array.from({ length: 400 }, (_, i) => `├── [#${i + 1}] (1,1) button "${'n'.repeat(200)}"  [action: click]`).join('\n');
    const els = parseSnapshot(many);
    expect(els).toHaveLength(150);
    expect(els[0]!.name).toHaveLength(80);
  });
  // formats read from the real server (windows-mcp 0.9.1, Windows in pt-BR, 10/12/2026)
  it('without a print the server answers a JSON array of strings: it is unwrapped before parsing', () => {
    const real = JSON.stringify(['\n    Cursor Position: (1, 2)\n\nUI Tree:\ndesktop\n├── window "Bloco"\n│   ├── [#1] (350,161) editar "Campo de prova"  [action: click]\n│   └── [#0] (10,20) botão "Fechar"  [action: click]']);
    expect(parseSnapshot(real)).toEqual([]);
    expect(parseSnapshot(unwrapSnapshot(real)).map((e) => [e.label, e.kind, e.name, e.cx, e.cy, e.window])).toEqual([
      [1, 'Edit', 'Campo de prova', 350, 161, 'Bloco'],
      [0, 'Button', 'Fechar', 10, 20, 'Bloco'],
    ]);
    expect(unwrapSnapshot('UI Tree:\nwindow "x"')).toBe('UI Tree:\nwindow "x"');
    expect(unwrapSnapshot('["broken')).toBe('["broken');
  });
  it('localized control types (accents, several words) are elements too; an unknown type keeps its own words', () => {
    const els = parseSnapshot(`├── window "Chrome"
│   ├── [#3] (1,1) item de tabulação "Aba"  [action: click]
│   ├── [#2] (2,2) item de lista "Linha"  [action: click]
│   ├── [#1] (3,3) botão "alternar" "Mosaico"  [action: click]  [toggle:on]
│   └── [#0] (4,4) coisa nova "X"  [action: click]`);
    expect(els.map((e) => [e.kind, e.name, e.window])).toEqual([
      ['TabItem', 'Aba', 'Chrome'],
      ['ListItem', 'Linha', 'Chrome'],
      ['Button', 'alternar" "Mosaico', 'Chrome'],
      ['coisa nova', 'X', 'Chrome'],
    ]);
  });
  it('reads the print scale and origin the server states (image pixel -> screen pixel)', () => {
    const head = 'Screenshot Original Size: (2970,1680)\nScreenshot Coordinate Scale: 1.555556 — image pixels are downscaled; multiply every image pixel coordinate by 1.555556, then add (0,-354), the screen coordinate of image pixel (0, 0), before passing to Click';
    expect(snapshotScale(head)).toEqual({ k: 1.555556, ox: 0, oy: -354 });
    expect(snapshotSize(head)).toEqual({ w: 2970, h: 1680 });
    expect(snapshotScale('nothing')).toEqual({ k: 1, ox: 0, oy: 0 });
  });
  it('reads the screenshot size and maps key names', () => {
    expect(snapshotSize('Screenshot Size: 1920x1080\n')).toEqual({ w: 1920, h: 1080 });
    expect(snapshotSize('nothing')).toEqual({ w: 0, h: 0 });
    expect(winMcpShortcut('ctrl+shift+t')).toBe('ctrl+shift+t');
    expect(winMcpShortcut('escape')).toBe('esc');
    expect(winMcpShortcut('alt+escape')).toBe('alt+esc');
  });
});
