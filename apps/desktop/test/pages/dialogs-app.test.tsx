// @vitest-environment jsdom
import { DEFAULT_VOICE_SETTINGS, type VoiceState } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RENDERER_TYPES_FOR } from '../../src/main/windows/routing';
import { DialogsApp } from '../../src/renderer/pages/dialogs/DialogsApp';
import { createPageHost } from '../../src/renderer/pages/page-host';
import { DialogKindSchema, type JarbasApi, type MainToRenderer, type RendererToMainInput } from '../../src/shared/ipc';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

function fakeApi() {
  const sent: RendererToMainInput[] = [];
  const subs = new Set<(m: MainToRenderer) => void>();
  const api: JarbasApi = { send: (m) => void sent.push(m), on: (cb) => (subs.add(cb), () => subs.delete(cb)) };
  const deliver = (m: MainToRenderer) => act(() => [...subs].forEach((cb) => cb(m)));
  const visible = () => sent.filter((m): m is Extract<RendererToMainInput, { type: 'dialog_visible' }> => m.type === 'dialog_visible').map((m) => m.open);
  return { api, sent, deliver, visible };
}
const dialog = () => document.querySelector('[role="dialog"][aria-modal="true"]');
const allowed = (sent: RendererToMainInput[]) => {
  for (const m of sent) expect(RENDERER_TYPES_FOR.dialogs.has(m.type), m.type).toBe(true);
};

const voiceState = (setupDone: boolean): VoiceState => ({
  phase: 'sleeping',
  mic: 'watching',
  enabled: true,
  muted: false,
  engines: { whisper: 'ready', piper: 'ready', wake: 'ready' },
  settings: DEFAULT_VOICE_SETTINGS,
  items: [],
  devices: { inputs: [], outputs: [] },
  setup: {
    setupDone,
    step: 'engines',
    phase: 'idle',
    clips: { count: 0, target: 24, min: 12, items: [] },
    pending: false,
    envReady: true,
    retrainAvailable: true,
    recordReady: true,
    modelKind: 'repo',
    savedUserModel: false,
    meterOn: false,
    checks: { clap: false, word: false },
  },
});

describe('DialogsApp (spec §2: the dialogs in a window of their own, driven by main)', () => {
  it('open_dialog opens the dialog and reports dialog_visible true; Esc closes it and reports false; close_dialog closes too', async () => {
    const f = fakeApi();
    const host = createPageHost(f.api);
    render(<DialogsApp host={host} />);
    await f.deliver({ type: 'conn', state: 'open' });
    expect(dialog()).toBeNull();
    expect(f.visible()).toEqual([false]);
    await f.deliver({ type: 'open_dialog', kind: 'voice' });
    expect(dialog()!.querySelector('h2')!.textContent).toBe('Voz');
    expect(f.visible()).toEqual([false, true]);
    fireEvent.keyDown(dialog()!, { key: 'Escape' });
    expect(dialog()).toBeNull();
    expect(f.visible()).toEqual([false, true, false]);
    await f.deliver({ type: 'open_dialog', kind: 'tasks' });
    expect(dialog()!.querySelector('h2')!.textContent).toBe('Tarefas');
    await f.deliver({ type: 'close_dialog' });
    expect(dialog()).toBeNull();
    expect(f.visible()).toEqual([false, true, false, true, false]);
    allowed(f.sent);
  });

  it('open_dialog with the camera tab opens Voz on Câmera; without it, on Geral', async () => {
    const f = fakeApi();
    render(<DialogsApp host={createPageHost(f.api)} />);
    await f.deliver({ type: 'conn', state: 'open' });
    await f.deliver({ type: 'voice_state', state: voiceState(true) });
    await f.deliver({ type: 'open_dialog', kind: 'voice', tab: 'camera' });
    expect(screen.getByRole('tab', { name: 'Câmera' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(dialog()!, { key: 'Escape' });
    await f.deliver({ type: 'open_dialog', kind: 'voice' });
    expect(screen.getByRole('tab', { name: 'Geral' }).getAttribute('aria-selected')).toBe('true');
  });

  it('keeps the full re-list on open (projects, tasks, memories: no sync filter) and never asks for output', async () => {
    const f = fakeApi();
    const host = createPageHost(f.api);
    render(<DialogsApp host={host} />);
    await f.deliver({ type: 'conn', state: 'open' });
    const reqs = f.sent.flatMap((m) => (m.type === 'request' ? [m.req.type] : []));
    expect(reqs).toEqual(expect.arrayContaining(['list_sessions', 'list_projects']));
    expect(f.sent.map((m) => m.type)).not.toContain('output:sync');
    allowed(f.sent);
  });

  it("a routine's focus_task opens the task card only when no dialog is open", async () => {
    const f = fakeApi();
    const host = createPageHost(f.api);
    render(<DialogsApp host={host} />);
    await f.deliver({ type: 'conn', state: 'open' });
    await f.deliver({ type: 'focus_task', taskId: 5 });
    expect(dialog()!.querySelector('h2')!.textContent).toBe('Tarefas');
    expect(host.store.getState().dialog).toEqual({ kind: 'tasks', taskId: 5 });
    expect(f.visible().at(-1)).toBe(true);
    await f.deliver({ type: 'open_dialog', kind: 'voice' });
    await f.deliver({ type: 'focus_task', taskId: 9 });
    expect(dialog()!.querySelector('h2')!.textContent).toBe('Voz');
    allowed(f.sent);
  });

  it('first run: "Primeiros passos" opens by itself on conn → open (main says pending) and shows the window (dialog_visible true); the voice assistant does not', async () => {
    const f = fakeApi();
    const host = createPageHost(f.api);
    render(<DialogsApp host={host} />);
    await f.deliver({ type: 'voice_state', state: voiceState(false) } as MainToRenderer);
    await f.deliver({ type: 'first_run_state', state: { status: 'pending' } });
    expect(dialog()).toBeNull();
    expect(f.visible()).toEqual([false]);
    await f.deliver({ type: 'conn', state: 'open' });
    expect(host.store.getState().dialog).toEqual({ kind: 'first_run' });
    expect(dialog()).not.toBeNull();
    expect(f.visible()).toEqual([false, true]);
    await f.deliver({ type: 'close_dialog' });
    expect(f.visible()).toEqual([false, true, false]);
    allowed(f.sent);
  });

  it('pairing: the pairing dialog shows while the connection is pairing (visible true), and goes when it opens', async () => {
    const f = fakeApi();
    const host = createPageHost(f.api);
    render(<DialogsApp host={host} />);
    await f.deliver({ type: 'conn', state: 'pairing' });
    await f.deliver({ type: 'pairing', state: 'needed' });
    expect(screen.getByText('Parear com o Jarbas')).toBeTruthy();
    expect(f.visible().at(-1)).toBe(true);
    for (const b of [...document.querySelectorAll('button')]) if (b.isConnected) fireEvent.click(b, { detail: 1 });
    expect(f.sent.map((m) => m.type)).toContain('pairing:start');
    await f.deliver({ type: 'pairing', state: 'done' });
    await f.deliver({ type: 'conn', state: 'open' });
    expect(screen.queryByText('Parear com o Jarbas')).toBeNull();
    expect(f.visible().at(-1)).toBe(false);
    allowed(f.sent);
  });

  it('close_dialog (the window X) while pairing shows: pairing stays (not dismissable) and the window is re-shown (last report true)', async () => {
    const f = fakeApi();
    const host = createPageHost(f.api);
    render(<DialogsApp host={host} />);
    await f.deliver({ type: 'conn', state: 'pairing' });
    await f.deliver({ type: 'pairing', state: 'needed' });
    const before = f.visible().length;
    await f.deliver({ type: 'close_dialog' });
    expect(screen.getByText('Parear com o Jarbas')).toBeTruthy();
    expect(f.visible().length).toBeGreaterThan(before);
    expect(f.visible().at(-1)).toBe(true);
    allowed(f.sent);
  });

  it('close_dialog with a first-run prompt waiting behind: "Primeiros passos" opens and the last report is true', async () => {
    const f = fakeApi();
    const host = createPageHost(f.api);
    render(<DialogsApp host={host} />);
    await f.deliver({ type: 'open_dialog', kind: 'voice' });
    await f.deliver({ type: 'first_run_state', state: { status: 'pending' } });
    await f.deliver({ type: 'conn', state: 'open' });
    expect(host.store.getState().dialog).toEqual({ kind: 'voice' });
    const before = f.visible().length;
    await f.deliver({ type: 'close_dialog' });
    // main no longer hides on X: the page re-reports what is on screen so a window is never left hidden with a modal
    expect(f.visible().length).toBeGreaterThan(before);
    expect(host.store.getState().dialog).toEqual({ kind: 'first_run' });
    expect(dialog()).not.toBeNull();
    expect(f.visible().at(-1)).toBe(true);
    allowed(f.sent);
  });

  it('close_dialog over a busy voice setup (recording): nothing closes, the window is re-shown', async () => {
    const f = fakeApi();
    const host = createPageHost(f.api);
    render(<DialogsApp host={host} />);
    const rec = voiceState(true);
    await f.deliver({ type: 'voice_state', state: { ...rec, setup: { ...rec.setup!, phase: 'recording' } } } as MainToRenderer);
    await f.deliver({ type: 'conn', state: 'open' });
    await f.deliver({ type: 'open_dialog', kind: 'voice_setup' });
    const before = f.visible().length;
    await f.deliver({ type: 'close_dialog' });
    expect(f.visible().length).toBeGreaterThan(before);
    expect(host.store.getState().dialog).toEqual({ kind: 'voice_setup' });
    expect(dialog()).not.toBeNull();
    expect(f.visible().at(-1)).toBe(true);
    allowed(f.sent);
  });

  it('close_dialog over a normal dialog closes it and reports false', async () => {
    const f = fakeApi();
    const host = createPageHost(f.api);
    render(<DialogsApp host={host} />);
    await f.deliver({ type: 'conn', state: 'open' });
    await f.deliver({ type: 'open_dialog', kind: 'routines' });
    await f.deliver({ type: 'close_dialog' });
    expect(dialog()).toBeNull();
    expect(host.store.getState().dialog).toBeUndefined();
    expect(f.visible().at(-1)).toBe(false);
  });

  it('focus_task never opens over the pairing dialog', async () => {
    const f = fakeApi();
    const host = createPageHost(f.api);
    render(<DialogsApp host={host} />);
    await f.deliver({ type: 'conn', state: 'pairing' });
    await f.deliver({ type: 'pairing', state: 'needed' });
    await f.deliver({ type: 'focus_task', taskId: 5 });
    expect(host.store.getState().dialog).toBeUndefined();
    expect(document.querySelectorAll('[role="dialog"][aria-modal="true"]')).toHaveLength(1);
    expect(screen.getByText('Parear com o Jarbas')).toBeTruthy();
  });

  it('O que pedir in the system-mode window: "Usar" copies the text (there is no message box in any other window), sends nothing to main and keeps the dialog open', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const f = fakeApi();
    const host = createPageHost(f.api);
    render(<DialogsApp host={host} />);
    await f.deliver({ type: 'conn', state: 'open' });
    const before = f.sent.length;
    await f.deliver({ type: 'open_dialog', kind: 'commands' });
    expect(dialog()!.querySelector('h2')!.textContent).toBe('O que pedir');
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Usar: Qual é o meu IP?' }), { detail: 1 }));
    expect(writeText).toHaveBeenCalledExactlyOnceWith('Qual é o meu IP?');
    expect(dialog()).not.toBeNull();
    expect(screen.getByRole('status').textContent).toContain('Copiado');
    // nothing but the window's own visibility report left the page (no say, no new IPC type)
    expect(f.sent.slice(before).map((m) => m.type)).toEqual(['dialog_visible']);
    allowed(f.sent);
  });

  it('every dialog kind, opened by main and with every button clicked, sends only types RENDERER_TYPES_FOR.dialogs allows', async () => {
    const f = fakeApi();
    const host = createPageHost(f.api);
    render(<DialogsApp host={host} />);
    await f.deliver({ type: 'voice_state', state: voiceState(true) } as MainToRenderer);
    await f.deliver({ type: 'conn', state: 'open' });
    const answered = new Set<string>();
    for (const kind of DialogKindSchema.options) {
      const opened = f.visible().length;
      await f.deliver({ type: 'open_dialog', kind });
      expect(dialog(), kind).not.toBeNull();
      expect(f.visible().slice(opened)).toEqual([true]);
      for (const b of [...document.querySelectorAll('button')]) if (b.isConnected) await act(async () => void fireEvent.click(b, { detail: 1 }));
      // what the clicks asked is answered (refused), so no dialog stays busy on a request the fake never answers (the
      // tasks list's "Exportar para o Obsidian…" waits on its folder pick); then the X: Esc on the topmost modal
      for (const m of f.sent) {
        if ((m.type === 'request' || m.type === 'pick-folder') && !answered.has(m.id)) {
          answered.add(m.id);
          await f.deliver({ type: 'response', id: m.id, ok: false, error: 'teste' });
        }
      }
      // a voice_set is answered by main's next voice_state
      await f.deliver({ type: 'voice_state', state: voiceState(true) } as MainToRenderer);
      await f.deliver({ type: 'close_dialog' });
      expect(dialog(), kind).toBeNull();
      expect(f.visible().at(-1)).toBe(false);
    }
    allowed(f.sent);
    expect(f.sent.map((m) => m.type)).not.toContain('output:sync');
  });
});
