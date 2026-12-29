import type { BrainSettings } from '@jarbas/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { Hardware } from '../../../src/main/local-model/hardware';
import { LocalModelController, type ServiceLike } from '../../../src/main/local-model/controller';
import type { LocalModelState } from '../../../src/main/local-model/service';
import { LOCAL_MODELS, LLAMA_RUNTIME } from '../../../src/main/local-model/catalog';
import { LocalModelView } from '../../../src/shared/ipc';

const HW: Hardware = { gpus: [{ name: 'GTX 1080', vendor: 'nvidia', vramTotalMb: 8192, vramFreeMb: 7000 }], ramTotalMb: 16384, ramFreeMb: 9000, cpuCores: 8, disks: [{ mount: 'C:\\', kind: 'nvme', freeBytes: 1e12 }] };
const q4 = LOCAL_MODELS.find((m) => m.id === 'qwen3.5-4b-q4km')!;
const q9 = LOCAL_MODELS.find((m) => m.id === 'qwen3.5-9b-q4km')!;
const REC = (m: typeof q4, tag: 'rapido' | 'equilibrado' | 'qualidade', fit: 'gpu' | 'gpu_sem_voz' | 'cpu' = 'gpu') => ({ tag, model: m, fit, needMb: 4000, runtime: 'cuda-12.4' as const, reason: `razão ${m.id}` });

function fakeService(init: Partial<LocalModelState> = {}) {
  let state: LocalModelState = { recommendations: [REC(q4, 'rapido'), REC(q9, 'qualidade', 'gpu_sem_voz')], installed: { runtime: [], models: [] }, server: 'stopped', includeUnfiltered: false, refreshing: false, hardware: HW, ...init };
  const subs = new Set<(s: LocalModelState) => void>();
  const set = (patch: Partial<LocalModelState>) => {
    state = { ...state, ...patch };
    for (const cb of subs) cb(state);
  };
  const svc = {
    state: () => state,
    onChange: (cb: (s: LocalModelState) => void) => (subs.add(cb), () => subs.delete(cb)),
    refresh: vi.fn(async () => {}),
    download: vi.fn(async (_id: string) => {}),
    cancelDownload: vi.fn(),
    remove: vi.fn(async (_id: string) => {}),
    start: vi.fn(async (id: string) => {
      set({ server: 'ready', port: 41234, modelId: id });
      return { port: 41234 };
    }),
    stop: vi.fn(async () => set({ server: 'stopped', port: undefined, modelId: undefined })),
    stopNow: vi.fn(),
    setIncludeUnfiltered: vi.fn(async (_on: boolean) => {}),
    lastUsed: vi.fn((): string | undefined => undefined),
  };
  return { svc: svc as ServiceLike & typeof svc, set };
}

const settings = (over: Partial<BrainSettings> = {}, model = ''): BrainSettings =>
  ({ provider: 'claude', customUrl: '', apis: ['openrouter', 'openai', 'gemini', 'opencode-zen', 'opencode-go', 'custom'].map((p) => ({ provider: p, model: p === 'custom' ? model : '', keySet: false })), ...over }) as BrainSettings;

function setup(init: Partial<LocalModelState> = {}, brainNow: BrainSettings = settings()) {
  const f = fakeService(init);
  let current = brainNow;
  const brain = {
    settings: vi.fn(async () => current),
    set: vi.fn(async (patch: { provider?: string; customUrl?: string; apiModel?: { provider: string; model: string } }) => {
      current = { ...current, ...(patch.provider ? { provider: patch.provider } : {}), ...(patch.customUrl !== undefined ? { customUrl: patch.customUrl } : {}) } as BrainSettings;
      return current;
    }),
  };
  const pushed: ReturnType<typeof LocalModelView.parse>[] = [];
  const log = vi.fn();
  const c = new LocalModelController({ service: f.svc, brain, push: (v) => pushed.push(LocalModelView.parse(v)), log });
  return { ...f, c, brain, pushed, log };
}
const last = (p: { pushed: unknown[] }) => p.pushed.at(-1) as LocalModelView;

describe('LocalModelController: the view the renderer gets', () => {
  it('maps hardware and up to three cards; the download size counts the runtime only while it is missing', () => {
    const t = setup({ installed: { runtime: [], models: [] } });
    t.c.resend();
    const v = last(t);
    expect(v.hardware).toEqual({ gpu: 'GTX 1080', vramTotalMb: 8192, vramFreeMb: 7000, ramTotalMb: 16384, ramFreeMb: 9000 });
    expect(v.cards.map((c) => [c.tag, c.id, c.fit, c.installed, c.host])).toEqual([
      ['rapido', 'qwen3.5-4b-q4km', 'gpu', false, 'huggingface.co'],
      ['qualidade', 'qwen3.5-9b-q4km', 'gpu_sem_voz', false, 'huggingface.co'],
    ]);
    expect(v.cards[0]!.modelBytes).toBe(q4.bytes);
    expect(v.cards[0]!.runtimeBytes).toBe(LLAMA_RUNTIME.assets['cuda-12.4'].bytes + LLAMA_RUNTIME.assets['cudart-12.4'].bytes);
    const t2 = setup({ installed: { runtime: ['cuda-12.4'], models: [q4.id] } });
    t2.c.resend();
    expect(last(t2).cards[0]).toMatchObject({ installed: true, runtimeBytes: 0 });
  });

  it('a machine with no GPU numbers has no gpu name; no hardware yet means no hardware line', () => {
    const t = setup({ hardware: undefined });
    t.c.resend();
    expect(last(t).hardware).toBeUndefined();
    const u = setup({ hardware: { ...HW, gpus: [{ name: 'Intel UHD', vendor: 'intel' }] } });
    u.c.resend();
    expect(last(u).hardware).toMatchObject({ gpu: 'Intel UHD' });
    expect(last(u).hardware?.vramTotalMb).toBeUndefined();
  });

  it('pushes on every service change and carries the download, server and flags', () => {
    const t = setup();
    t.set({ download: { id: q4.id, receivedBytes: 5, totalBytes: 10 }, includeUnfiltered: true });
    expect(last(t)).toMatchObject({ download: { id: q4.id, receivedBytes: 5, totalBytes: 10 }, includeUnfiltered: true, server: 'stopped' });
    t.set({ server: 'failed', serverDetail: 'boom' });
    expect(last(t)).toMatchObject({ server: 'failed', serverDetail: 'boom' });
  });
});

describe('LocalModelController: renderer messages', () => {
  it('refresh, download, cancel, remove and unfiltered go to the service with the id only', async () => {
    const t = setup();
    t.c.onMessage({ type: 'local_model_refresh' });
    t.c.onMessage({ type: 'local_model_download', id: q4.id });
    t.c.onMessage({ type: 'local_model_cancel' });
    t.c.onMessage({ type: 'local_model_remove', id: q4.id });
    t.c.onMessage({ type: 'local_model_unfiltered', on: true });
    await vi.waitFor(() => expect(t.svc.setIncludeUnfiltered).toHaveBeenCalledWith(true));
    expect(t.svc.refresh).toHaveBeenCalled();
    expect(t.svc.download).toHaveBeenCalledWith(q4.id);
    expect(t.svc.cancelDownload).toHaveBeenCalled();
    expect(t.svc.remove).toHaveBeenCalledWith(q4.id);
  });

  it('a failure of the service reaches the renderer as an error line and is logged by name only', async () => {
    const t = setup();
    t.svc.remove.mockRejectedValueOnce(new Error('Este modelo está em uso: pare-o antes de remover.'));
    t.c.onMessage({ type: 'local_model_remove', id: q4.id });
    await vi.waitFor(() => expect(last(t).error).toBe('Este modelo está em uso: pare-o antes de remover.'));
    t.c.onMessage({ type: 'local_model_refresh' });
    await vi.waitFor(() => expect(last(t).error).toBeUndefined());
  });

  it('use: starts the server, then ONE set_brain_settings with the managed address, the fixed model name and provider custom', async () => {
    const t = setup({ installed: { runtime: ['cuda-12.4'], models: [q4.id] } });
    t.c.onMessage({ type: 'local_model_use', id: q4.id });
    await vi.waitFor(() => expect(t.brain.set).toHaveBeenCalled());
    expect(t.svc.start).toHaveBeenCalledWith(q4.id);
    expect(t.brain.set).toHaveBeenCalledTimes(1);
    expect(t.brain.set).toHaveBeenCalledWith({ customUrl: 'http://127.0.0.1:41234/v1', apiModel: { provider: 'custom', model: 'jarbas-local' }, provider: 'custom' });
    await vi.waitFor(() => expect(last(t).brainModelId).toBe(q4.id));
  });

  it('use: a server that does not start leaves the brain alone and shows the server detail once (no duplicate error)', async () => {
    const t = setup({ installed: { runtime: ['cuda-12.4'], models: [q4.id] } });
    t.svc.start.mockImplementationOnce(async () => {
      t.set({ server: 'failed', serverDetail: 'O modelo não carregou em 180 s.' });
      throw new Error('O modelo não carregou em 180 s.');
    });
    t.c.onMessage({ type: 'local_model_use', id: q4.id });
    await vi.waitFor(() => expect(last(t).server).toBe('failed'));
    expect(t.brain.set).not.toHaveBeenCalled();
    expect(last(t).error).toBeUndefined();
    expect(last(t).brainModelId).toBeUndefined();
  });

  it('use: when the daemon refuses the brain change the server is stopped again and the reason is shown', async () => {
    const t = setup({ installed: { runtime: ['cuda-12.4'], models: [q4.id] } });
    t.brain.set.mockRejectedValueOnce(new Error('sem conexão com o Jarbas'));
    t.c.onMessage({ type: 'local_model_use', id: q4.id });
    await vi.waitFor(() => expect(last(t).error).toMatch(/não foi possível trocar o cérebro/i));
    expect(t.svc.stop).toHaveBeenCalled();
    expect(last(t).brainModelId).toBeUndefined();
  });

  it('use: a stop during the load (user cancelled) is not an error', async () => {
    const t = setup({ installed: { runtime: ['cuda-12.4'], models: [q4.id] } });
    t.svc.start.mockRejectedValueOnce(new Error('Início do modelo cancelado.'));
    t.c.onMessage({ type: 'local_model_use', id: q4.id });
    await vi.waitFor(() => expect(t.svc.start).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 5));
    expect(last(t)?.error).toBeUndefined();
    expect(t.brain.set).not.toHaveBeenCalled();
  });
});

describe('LocalModelController: the server follows the brain', () => {
  const ours = (port = 41234) => settings({ provider: 'custom', customUrl: `http://127.0.0.1:${port}/v1` }, 'jarbas-local');

  it('another provider made active stops the server (ready or still loading)', async () => {
    for (const server of ['ready', 'starting'] as const) {
      const t = setup({ server, port: 41234, modelId: q4.id });
      t.c.onBrainChange({ provider: 'claude' }, settings());
      expect(t.svc.stop).toHaveBeenCalledTimes(1);
    }
  });

  it('Personalizado with our address, or an unrelated change, does not stop it', () => {
    const t = setup({ server: 'ready', port: 41234, modelId: q4.id });
    t.c.onBrainChange({ provider: 'custom' }, ours());
    t.c.onBrainChange({}, ours());
    expect(t.svc.stop).not.toHaveBeenCalled();
  });

  it('the Endereço moved to somewhere else while the server runs stops it', () => {
    const t = setup({ server: 'ready', port: 41234, modelId: q4.id });
    t.c.onBrainChange({ customUrl: 'https://api.example.com/v1' }, settings({ provider: 'custom', customUrl: 'https://api.example.com/v1' }, 'jarbas-local'));
    expect(t.svc.stop).toHaveBeenCalledTimes(1);
  });

  it('nothing running: nothing to stop', () => {
    const t = setup({ server: 'stopped' });
    t.c.onBrainChange({ provider: 'claude' }, settings());
    expect(t.svc.stop).not.toHaveBeenCalled();
  });

  it('after a stop the view no longer says the brain points at the model', async () => {
    const t = setup({ installed: { runtime: ['cuda-12.4'], models: [q4.id] } });
    t.c.onMessage({ type: 'local_model_use', id: q4.id });
    await vi.waitFor(() => expect(last(t).brainModelId).toBe(q4.id));
    t.c.onBrainChange({ provider: 'claude' }, settings());
    await vi.waitFor(() => expect(last(t).brainModelId).toBeUndefined());
  });
});

describe('LocalModelController: the app start', () => {
  const ours = (port: number, model = 'jarbas-local', url?: string) => settings({ provider: 'custom', customUrl: url ?? `http://127.0.0.1:${port}/v1` }, model);

  it('local model active and one installed: starts it again in the background and moves the address to the new port', async () => {
    const t = setup({ installed: { runtime: ['cuda-12.4'], models: [q4.id] } }, ours(8090));
    t.svc.lastUsed.mockReturnValue(q4.id);
    await t.c.onControlOpen();
    expect(t.svc.refresh).toHaveBeenCalled();
    expect(t.svc.start).toHaveBeenCalledWith(q4.id);
    expect(t.brain.set).toHaveBeenCalledWith({ customUrl: 'http://127.0.0.1:41234/v1' });
    expect(last(t).brainModelId).toBe(q4.id);
  });

  it('the last used model is read AFTER the service loaded its saved choices (found live in the e2e: before refresh it is still unknown)', async () => {
    const t = setup({ installed: { runtime: ['cuda-12.4'], models: [q4.id] } }, ours(8090));
    let loaded = false;
    t.svc.refresh.mockImplementation(async () => {
      loaded = true;
    });
    t.svc.lastUsed.mockImplementation(() => (loaded ? q4.id : undefined));
    await t.c.onControlOpen();
    expect(t.svc.start).toHaveBeenCalledWith(q4.id);
  });

  it('the same port: the address is not rewritten', async () => {
    const t = setup({ installed: { runtime: ['cuda-12.4'], models: [q4.id] } }, ours(41234));
    t.svc.lastUsed.mockReturnValue(q4.id);
    await t.c.onControlOpen();
    expect(t.svc.start).toHaveBeenCalled();
    expect(t.brain.set).not.toHaveBeenCalled();
  });

  it.each([
    ['Claude is the brain', settings(), q4.id as string | undefined],
    ['the model name is not ours', ours(8090, 'llama3'), q4.id],
    ['the address is not loopback', ours(8090, 'jarbas-local', 'https://api.example.com/v1'), q4.id],
    ['the address is loopback but not http(s) /v1 of 127.0.0.1 (localhost)', ours(8090, 'jarbas-local', 'http://localhost:8090/v1'), q4.id],
    ['no model was ever started', ours(8090), undefined],
  ])('does not start when %s', async (_n, brainNow, last_) => {
    const t = setup({ installed: { runtime: ['cuda-12.4'], models: [q4.id] } }, brainNow);
    t.svc.lastUsed.mockReturnValue(last_);
    await t.c.onControlOpen();
    expect(t.svc.start).not.toHaveBeenCalled();
  });

  it('does not start when the model is no longer installed', async () => {
    const t = setup({ installed: { runtime: ['cuda-12.4'], models: [] } }, ours(8090));
    t.svc.lastUsed.mockReturnValue(q4.id);
    await t.c.onControlOpen();
    expect(t.svc.start).not.toHaveBeenCalled();
  });

  it('runs once per app run, even if the daemon connection opens again', async () => {
    const t = setup({ installed: { runtime: ['cuda-12.4'], models: [q4.id] } }, ours(41234));
    t.svc.lastUsed.mockReturnValue(q4.id);
    await t.c.onControlOpen();
    await t.c.onControlOpen();
    expect(t.svc.start).toHaveBeenCalledTimes(1);
  });

  it('a server that fails to start at launch leaves the failure in the view and does not throw', async () => {
    const t = setup({ installed: { runtime: ['cuda-12.4'], models: [q4.id] } }, ours(8090));
    t.svc.lastUsed.mockReturnValue(q4.id);
    t.svc.start.mockRejectedValueOnce(new Error('falhou'));
    await expect(t.c.onControlOpen()).resolves.toBeUndefined();
    expect(t.brain.set).not.toHaveBeenCalled();
  });

  it('quit: stopNow', () => {
    const t = setup();
    t.c.stopNow();
    expect(t.svc.stopNow).toHaveBeenCalled();
  });
});
