import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createAuraApi } from '../../src/aura/api';
import { AuraState, IPC_MAIN_TO_AURA } from '../../src/shared/aura-ipc';

const here = path.dirname(fileURLToPath(import.meta.url));

function fakeIpc() {
  const listeners = new Map<string, Set<(e: unknown, m: unknown) => void>>();
  return {
    listeners,
    ipc: {
      on: (ch: string, l: (e: unknown, m: unknown) => void) => void (listeners.get(ch) ?? listeners.set(ch, new Set()).get(ch)!).add(l),
      removeListener: (ch: string, l: (e: unknown, m: unknown) => void) => void listeners.get(ch)?.delete(l),
    },
    deliver: (ch: string, m: unknown) => {
      for (const l of listeners.get(ch) ?? []) l({}, m);
    },
  };
}

describe('aura preload (Plan 3E spec §4: read-only)', () => {
  it('exposes `on` only: no send, no ipcRenderer', () => {
    const f = fakeIpc();
    const api = createAuraApi(f.ipc, () => {});
    expect(Object.keys(api)).toEqual(['on']);
    expect('send' in api).toBe(false);
  });

  it('validates on receipt: aura_state only, strict; anything else (voice_state, text, extra keys) is dropped; unsubscribe works', () => {
    const f = fakeIpc();
    const warnings: string[] = [];
    const api = createAuraApi(f.ipc, (m) => warnings.push(m));
    const got: unknown[] = [];
    const off = api.on((s) => got.push(s));
    f.deliver(IPC_MAIN_TO_AURA, { type: 'aura_state', phase: 'listening', mic: 'listening' });
    f.deliver(IPC_MAIN_TO_AURA, { type: 'aura_state', phase: 'listening', mic: 'listening', heard: 'abre' });
    f.deliver(IPC_MAIN_TO_AURA, { type: 'voice_state', state: { phase: 'listening' } });
    f.deliver(IPC_MAIN_TO_AURA, { type: 'aura_state', phase: 'dancing', mic: 'off' });
    f.deliver('jarbas:m2r', { type: 'aura_state', phase: 'sleeping', mic: 'watching' });
    off();
    f.deliver(IPC_MAIN_TO_AURA, { type: 'aura_state', phase: 'sleeping', mic: 'watching' });
    expect(got).toEqual([{ type: 'aura_state', phase: 'listening', mic: 'listening' }]);
    expect(warnings).toEqual(Array(3).fill('jarbas-aura: mensagem inválida recebida e ignorada'));
    expect(f.listeners.get('jarbas:m2r')).toBeUndefined();
  });

  it('AuraState carries phase and mic only', () => {
    expect(AuraState.safeParse({ type: 'aura_state', phase: 'off', mic: 'off' }).success).toBe(true);
    expect(AuraState.safeParse({ type: 'aura_state', phase: 'off' }).success).toBe(false);
    expect(AuraState.safeParse({ type: 'aura_state', phase: 'off', mic: 'off', partial: 'x' }).success).toBe(false);
  });

  it('the preload bundles are three isolated entries; the aura entry exposes window.jarbasAura from createAuraApi', () => {
    const vite = fs.readFileSync(path.join(here, '../../electron.vite.config.ts'), 'utf8');
    expect(vite).toContain("aura: path.resolve(__dirname, 'src/aura/preload.ts')");
    expect(vite).toContain("dock: path.resolve(__dirname, 'src/renderer/dock.html')");
    expect(vite).toContain("aura: path.resolve(__dirname, 'src/renderer/aura.html')");
    expect(vite).toContain("session: path.resolve(__dirname, 'src/renderer/session.html')");
    expect(vite).toContain("dialogs: path.resolve(__dirname, 'src/renderer/dialogs.html')");
    const preload = fs.readFileSync(path.join(here, '../../src/aura/preload.ts'), 'utf8');
    expect(preload).toContain("contextBridge.exposeInMainWorld('jarbasAura', createAuraApi(ipcRenderer, (m) => console.warn(m)))");
    expect(preload).not.toMatch(/\.send\(/);
  });
});
