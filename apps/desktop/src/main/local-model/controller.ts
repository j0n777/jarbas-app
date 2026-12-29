import type { BrainSettings } from '@jarbas/protocol';
import type { LocalModelRendererMessage, LocalModelView } from '../../shared/ipc';
import type { Log } from '../layout-store';
import { LLAMA_RUNTIME, modelUrl } from './catalog';
import { LOCAL_MODEL_ALIAS, type LocalModelState, type LocalModelService } from './service';

/** What the controller needs of the service (the real class, or a double). */
export type ServiceLike = Pick<LocalModelService, 'state' | 'onChange' | 'refresh' | 'download' | 'cancelDownload' | 'remove' | 'start' | 'stop' | 'stopNow' | 'setIncludeUnfiltered' | 'lastUsed'>;

/** Main's own access to the API brain's settings (the Bridge's control client). */
export interface BrainPort {
  settings(): Promise<BrainSettings>;
  set(patch: { provider?: 'custom'; apiModel?: { provider: 'custom'; model: string }; customUrl?: string }): Promise<BrainSettings>;
}

export interface ControllerOptions {
  service: ServiceLike;
  brain: BrainPort;
  push(view: LocalModelView): void;
  log: Log;
}

const CANCELLED = /cancelado/i;
const managedUrl = (port: number): string => `http://127.0.0.1:${port}/v1`;

/** `http://127.0.0.1:<port>/v1` exactly as the controller writes it (never `localhost`, never another path). */
function managedPort(url: string): number | undefined {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || u.port === '' || u.username || u.password || u.search || u.hash) return undefined;
    if (u.pathname !== '/v1' && u.pathname !== '/v1/') return undefined;
    return Number(u.port);
  } catch {
    return undefined;
  }
}

const customModel = (s: BrainSettings): string => s.apis.find((a) => a.provider === 'custom')?.model ?? '';

/**
 * Glue between the renderer's "Modelo local" section, the LocalModelService and the brain settings: the renderer only ever sends catalog
 * ids and booleans; "Usar" starts the server and then makes Personalizado (pointing at 127.0.0.1) the active brain through the same
 * `set_brain_settings` the dialog uses; the server stops when another brain becomes active and starts again at app start when the
 * local model is still the active brain.
 */
export class LocalModelController {
  readonly #o: ControllerOptions;
  #error: string | undefined;
  #brainModelId: string | undefined;
  #bootDone = false;

  constructor(o: ControllerOptions) {
    this.#o = o;
    o.service.onChange(() => this.resend());
  }

  /** The view main pushes (and pushes again when a window reloads). */
  view(): LocalModelView {
    const st = this.#o.service.state();
    return toView(st, this.#brainModelId, this.#error);
  }

  resend(): void {
    this.#o.push(this.view());
  }

  onMessage(msg: LocalModelRendererMessage): void {
    void this.#handle(msg).catch((e: unknown) => this.#o.log('local model: action failed', { type: msg.type, error: e instanceof Error ? e.name : 'unknown' }));
  }

  async #handle(msg: LocalModelRendererMessage): Promise<void> {
    const svc = this.#o.service;
    switch (msg.type) {
      case 'local_model_cancel':
        return svc.cancelDownload();
      case 'local_model_refresh':
        if (this.#error !== undefined) {
          this.#error = undefined;
          this.resend();
        }
        return svc.refresh();
      case 'local_model_unfiltered':
        return svc.setIncludeUnfiltered(msg.on);
      case 'local_model_download':
        this.#error = undefined;
        return this.#attempt(() => svc.download(msg.id));
      case 'local_model_remove':
        this.#error = undefined;
        return this.#attempt(() => svc.remove(msg.id));
      case 'local_model_use':
        this.#error = undefined;
        return this.#use(msg.id);
    }
  }

  /** Runs a service action; its failure becomes the line the section shows. */
  async #attempt(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      this.#error = e instanceof Error ? e.message.slice(0, 500) : 'Falha desconhecida.';
      this.resend();
    }
  }

  async #use(id: string): Promise<void> {
    const svc = this.#o.service;
    let port: number;
    try {
      port = (await svc.start(id)).port;
    } catch (e) {
      // a failed start already shows its detail (server: failed); a cancelled one (stop, another model, another brain) is no error
      const msg = e instanceof Error ? e.message : '';
      if (svc.state().server !== 'failed' && !CANCELLED.test(msg)) this.#error = msg.slice(0, 500) || 'O modelo local não iniciou.';
      this.resend();
      return;
    }
    try {
      await this.#o.brain.set({ customUrl: managedUrl(port), apiModel: { provider: 'custom', model: LOCAL_MODEL_ALIAS }, provider: 'custom' });
      this.#brainModelId = id;
      this.resend();
    } catch (e) {
      await svc.stop();
      this.#error = `O modelo carregou, mas não foi possível trocar o cérebro: ${e instanceof Error ? e.message.slice(0, 200) : 'erro desconhecido'}.`;
      this.resend();
    }
  }

  /** A brain change the user made in the app: the managed server follows (another provider, or the address moved away, stops it). */
  onBrainChange(req: { provider?: string; customUrl?: string }, settings: BrainSettings): void {
    const server = this.#o.service.state().server;
    if (server !== 'ready' && server !== 'starting') return;
    const switchedAway = req.provider !== undefined && req.provider !== 'custom';
    const addressMoved = server === 'ready' && req.customUrl !== undefined && managedPort(settings.customUrl) !== this.#o.service.state().port;
    if (!switchedAway && !addressMoved) return;
    this.#brainModelId = undefined;
    void this.#o.service.stop().catch((e: unknown) => this.#o.log('local model: stop failed', { error: e instanceof Error ? e.name : 'unknown' }));
  }

  /**
   * The control connection opened: if the local model is the active brain (Personalizado on 127.0.0.1 with our model name) and the
   * model last used is still installed, the server starts again in the background; the port may differ, so the address follows.
   * Once per app run. Never throws.
   */
  async onControlOpen(): Promise<void> {
    if (this.#bootDone) return;
    this.#bootDone = true;
    const svc = this.#o.service;
    try {
      const brain = await this.#o.brain.settings();
      const oldPort = brain.provider === 'custom' ? managedPort(brain.customUrl) : undefined;
      if (oldPort === undefined || customModel(brain) !== LOCAL_MODEL_ALIAS) return;
      // refresh first: it loads the saved choices (lastUsed) and scans what is installed
      await svc.refresh();
      const id = svc.lastUsed();
      if (id === undefined || !svc.state().installed.models.includes(id)) return;
      const { port } = await svc.start(id);
      if (port !== oldPort) await this.#o.brain.set({ customUrl: managedUrl(port) });
      this.#brainModelId = id;
      this.resend();
    } catch (e) {
      this.#o.log('local model: start at launch failed', { error: e instanceof Error ? e.name : 'unknown' });
    }
  }

  stopNow(): void {
    this.#o.service.stopNow();
  }
}

export function toView(st: LocalModelState, brainModelId: string | undefined, error: string | undefined): LocalModelView {
  const runtimeBytes = (flavor: 'cuda-12.4' | 'vulkan' | 'cpu'): number => (flavor === 'cuda-12.4' ? LLAMA_RUNTIME.assets['cuda-12.4'].bytes + LLAMA_RUNTIME.assets['cudart-12.4'].bytes : LLAMA_RUNTIME.assets[flavor].bytes);
  const gpu = st.hardware?.gpus.slice().sort((a, b) => (b.vramTotalMb ?? 0) - (a.vramTotalMb ?? 0))[0];
  const view: LocalModelView = {
    ...(st.hardware
      ? {
          hardware: {
            ...(gpu ? { gpu: gpu.name.slice(0, 120) } : {}),
            ...(gpu?.vramTotalMb !== undefined ? { vramTotalMb: gpu.vramTotalMb } : {}),
            ...(gpu?.vramFreeMb !== undefined ? { vramFreeMb: gpu.vramFreeMb } : {}),
            ramTotalMb: st.hardware.ramTotalMb,
            ramFreeMb: st.hardware.ramFreeMb,
          },
        }
      : {}),
    cards: st.recommendations.slice(0, 3).map((r) => ({
      tag: r.tag,
      id: r.model.id,
      label: r.model.label,
      params: r.model.params,
      modelBytes: r.model.bytes,
      runtimeBytes: st.installed.runtime.includes(r.runtime) ? 0 : runtimeBytes(r.runtime),
      fit: r.fit,
      reason: r.reason,
      unfiltered: r.model.unfiltered,
      host: new URL(modelUrl(r.model)).hostname,
      installed: st.installed.models.includes(r.model.id),
    })),
    server: st.server,
    includeUnfiltered: st.includeUnfiltered,
    refreshing: st.refreshing,
  };
  if (st.download) view.download = st.download;
  if (st.serverDetail !== undefined) view.serverDetail = st.serverDetail.slice(0, 2000);
  if (st.modelId !== undefined) view.modelId = st.modelId;
  const err = error ?? st.error;
  if (err !== undefined) view.error = err.slice(0, 500);
  if (brainModelId !== undefined) view.brainModelId = brainModelId;
  return view;
}
