import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PC_ENGINE, PcEngineStore } from '../../src/main/pc/engine-setting';
import { RENDERER_TYPES_FOR } from '../../src/main/windows/routing';
import { MainToRenderer, RendererToMain } from '../../src/shared/ipc';

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-pcengine-')), 'pc-engine.json');

describe('PcEngineStore (<userData>/pc-engine.json)', () => {
  it('defaults to the Jarbas engine; a save round-trips and leaves no tmp file', async () => {
    const file = tmpFile();
    const s = new PcEngineStore(file, () => {});
    expect(DEFAULT_PC_ENGINE).toBe('jarbas');
    expect(await s.load()).toBe('jarbas');
    await s.save('windows-mcp');
    expect(await new PcEngineStore(file, () => {}).load()).toBe('windows-mcp');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ engine: 'windows-mcp' });
    await s.save('jarbas');
    expect(await s.load()).toBe('jarbas');
    expect(fs.readdirSync(path.dirname(file))).toEqual(['pc-engine.json']);
  });

  it('an invalid, unknown-shape or unreadable file is the Jarbas engine, with one log line; an unknown engine is never saved', async () => {
    const file = tmpFile();
    const logs: string[] = [];
    const s = new PcEngineStore(file, (m) => logs.push(m));
    for (const bad of ['{"engine":"other"}', '{"engine":"windows-mcp","x":1}', 'nope', '[]']) {
      fs.writeFileSync(file, bad);
      expect(await s.load(), bad).toBe('jarbas');
    }
    expect(logs).toHaveLength(4);
    await expect(s.save('powershell' as never)).rejects.toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe('[]');
  });
});

describe('pc_engine_set / appearance.pcEngine wire format', () => {
  it('the renderer may ask for the two engines only, from the canvas and the dialogs, never from the dock or a session', () => {
    expect(RendererToMain.safeParse({ type: 'pc_engine_set', engine: 'windows-mcp' }).success).toBe(true);
    expect(RendererToMain.safeParse({ type: 'pc_engine_set', engine: 'jarbas' }).success).toBe(true);
    expect(RendererToMain.safeParse({ type: 'pc_engine_set', engine: 'x' }).success).toBe(false);
    expect(RendererToMain.safeParse({ type: 'pc_engine_set', engine: 'jarbas', extra: 1 }).success).toBe(false);
    expect(RENDERER_TYPES_FOR.canvas.has('pc_engine_set')).toBe(true);
    expect(RENDERER_TYPES_FOR.dialogs.has('pc_engine_set')).toBe(true);
    expect(RENDERER_TYPES_FOR.dock.has('pc_engine_set')).toBe(false);
    expect(RENDERER_TYPES_FOR.session.has('pc_engine_set')).toBe(false);
  });
  it('main tells the saved engine with the appearance message', () => {
    expect(MainToRenderer.safeParse({ type: 'appearance', mode: 'canvas', closeToTray: true, pcEngine: 'windows-mcp' }).success).toBe(true);
    expect(MainToRenderer.safeParse({ type: 'appearance', mode: 'canvas', pcEngine: 'nope' }).success).toBe(false);
  });
});
