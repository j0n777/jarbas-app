import { createServer, type Server } from 'node:http';
import { REMOTE_DEVICES_MAX } from '@jarbas/protocol';
import type { RemoteUiMessage, RemoteView } from '../../shared/remote-ipc';
import { DaemonLink } from './link';
import { Pairing } from './pairing';
import { Pusher } from './push';
import { createHandler } from './server';
import { Sessions } from './sessions';
import { loadStatic } from './static';
import { RemoteStore, STORE_UNAVAILABLE } from './store';
import { OFF_ARGS, Tailscale, type TailscaleStatus, commandLine, serveArgs } from './tailscale';
import type { GatewayDeps } from './types';

export const DEFAULT_PORTS: readonly number[] = Array.from({ length: 10 }, (_, i) => 47615 + i);

const NOT_READY: Readonly<Record<TailscaleStatus['state'], string>> = {
  missing: 'O Tailscale não está instalado neste computador.',
  stopped: 'O Tailscale está parado. Abra o Tailscale e tente de novo.',
  logged_out: 'Entre na sua conta do Tailscale e tente de novo.',
  ready: '',
};
export const SERVE_TAKEN = 'A porta 443 do Tailscale Serve já está em uso por outra coisa sua. O Jarbas não sobrescreve.';
const SERVE_FAILED = 'O Tailscale não aceitou o comando. Confira se o HTTPS está ligado no painel do Tailscale e rode o comando num terminal para ver o motivo.';
const NO_PORT = 'Nenhuma porta local livre para o acesso remoto.';

/**
 * The phone's gateway: off by default; a server on 127.0.0.1 only, published by Tailscale Serve to the user's tailnet.
 * Every method here runs from a click in the PC's "Celular" dialog, or restores what the user left on.
 */
export class RemoteGateway {
  readonly #store: RemoteStore;
  readonly #sessions: Sessions;
  readonly #pairing: Pairing;
  readonly #link: DaemonLink;
  readonly #pusher: Pusher;
  readonly #tailscale: Tailscale;
  #status: TailscaleStatus = { state: 'stopped', https: false };
  #server: Server | undefined;
  #handler: ReturnType<typeof createHandler> | undefined;
  #port: number | undefined;
  #qr: { data: string; expiresAt: number } | undefined;
  #error: string | undefined;
  #undo = false;
  #busy = false;
  #expiry: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly deps: GatewayDeps) {
    this.#store = new RemoteStore(deps.dataFile, deps.crypto, deps.log);
    this.#sessions = new Sessions(deps.now, deps.random);
    this.#pairing = new Pairing(deps.now, deps.random, () => deps.onChange());
    this.#link = new DaemonLink(deps, (event) => {
      this.#handler?.publish();
      deps.onChange();
      if (event) void this.#pusher.send(event);
    });
    this.#pusher = new Pusher(this.#store, deps);
    this.#tailscale = new Tailscale(deps.tailscaleExe, deps.exec);
  }

  get port(): number | undefined {
    return this.#port;
  }

  get #ports(): readonly number[] {
    return this.deps.ports ?? DEFAULT_PORTS;
  }

  /** At start: what the user left on comes back (the Serve entry persists in Tailscale by itself). */
  async init(): Promise<void> {
    this.#store.load();
    if (!this.#store.data.enabled) return;
    this.#status = await this.#tailscale.status();
    const host = this.#status.host ?? this.#store.data.host;
    if (host === undefined) return;
    if (!(await this.#listen(host))) this.#error = NO_PORT;
    // another port than the Serve entry's: the phone cannot reach it until "Ligar" again
    else if (this.#port !== this.#store.data.port) this.#error = 'A porta mudou: desligue e ligue o acesso remoto de novo.';
    if (this.#server) await this.#link.start();
    this.deps.onChange();
  }

  async #listen(host: string): Promise<boolean> {
    const saved = this.#store.data.port;
    for (const port of saved !== undefined && this.#ports.includes(saved) ? [saved, ...this.#ports.filter((p) => p !== saved)] : this.#ports) {
      const server = createServer({ headersTimeout: 10_000, requestTimeout: 30_000, maxHeaderSize: 8 * 1024 });
      server.maxConnections = 64;
      const ok = await new Promise<boolean>((resolve) => {
        server.once('error', () => resolve(false));
        // loopback only, never every interface
        server.listen({ port, host: '127.0.0.1', exclusive: true }, () => resolve(true));
      });
      if (!ok) continue;
      const address = server.address();
      this.#port = typeof address === 'object' && address ? address.port : port;
      this.#server = server;
      this.#handler = createHandler({
        deps: this.deps,
        host,
        port: this.#port,
        files: loadStatic(this.deps.staticDir),
        store: this.#store,
        sessions: this.#sessions,
        pairing: this.#pairing,
        link: this.#link,
        pusher: this.#pusher,
        changed: () => this.deps.onChange(),
      });
      server.on('request', this.#handler.handle);
      server.on('error', () => this.deps.log('remote: server error', {}));
      return true;
    }
    return false;
  }

  async #stopServer(): Promise<void> {
    this.#link.stop();
    this.#sessions.dropAll();
    this.#pairing.cancel();
    this.#qr = undefined;
    this.#handler?.close();
    this.#handler = undefined;
    const server = this.#server;
    this.#server = undefined;
    this.#port = undefined;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  async enable(): Promise<void> {
    if (this.#server) return;
    this.#error = undefined;
    this.#undo = false;
    if (!this.#store.available()) return void (this.#error = STORE_UNAVAILABLE);
    this.#status = await this.#tailscale.status();
    const host = this.#status.host;
    if (this.#status.state !== 'ready' || host === undefined) return void (this.#error = NOT_READY[this.#status.state]);
    if (!(await this.#listen(host))) return void (this.#error = NO_PORT);
    const port = this.#port!;
    const before = this.#store.data.port;
    const owner = await this.#tailscale.owner(host, before === undefined ? [port] : [port, before]);
    const failed = owner === 'other' ? SERVE_TAKEN : (await this.#tailscale.serve(port)).code !== 0 ? SERVE_FAILED : undefined;
    if (failed !== undefined) {
      this.#error = failed;
      return this.#stopServer();
    }
    // a name that changed makes the old passkeys useless
    if (this.#store.data.host !== undefined && this.#store.data.host !== host) this.#store.data.devices = [];
    Object.assign(this.#store.data, { enabled: true, port, host });
    this.#store.data.vapid ??= this.deps.generateVapid();
    await this.#store.save();
    await this.#link.start();
  }

  async disable(): Promise<void> {
    await this.#stopServer();
    this.#error = undefined;
    this.#store.data.enabled = false;
    await this.#store.save().catch(() => (this.#error = STORE_UNAVAILABLE));
    await this.deps.access.close().catch(() => this.deps.log('remote: could not close the daemon credential', {}));
    const { host, port } = this.#store.data;
    this.#undo = host !== undefined && port !== undefined && (await this.#tailscale.owner(host, [port])) === 'ours';
  }

  /** Removes the Jarbas's own Serve entry, and only it. */
  async unserve(): Promise<void> {
    const { host, port } = this.#store.data;
    if (this.#server || host === undefined || port === undefined) return;
    if ((await this.#tailscale.owner(host, [port])) !== 'ours') return void (this.#undo = false);
    this.#undo = (await this.#tailscale.off()).code !== 0;
  }

  async startPairing(): Promise<void> {
    const host = this.#store.data.host;
    if (!this.#server || host === undefined) return;
    if (this.#store.data.devices.length >= REMOTE_DEVICES_MAX) return void (this.#error = 'Limite de celulares atingido: remova um antes.');
    const { code, expiresAt } = this.#pairing.start();
    this.#qr = { data: await this.deps.qr(`https://${host}/#p=${code}`), expiresAt };
    if (this.#expiry) clearTimeout(this.#expiry);
    this.#expiry = setTimeout(() => this.deps.onChange(), expiresAt - this.deps.now() + 100);
    this.#expiry.unref?.();
  }

  cancelPairing(): void {
    this.#qr = undefined;
    this.#pairing.cancel();
  }

  async decidePairing(allow: boolean, check: string): Promise<void> {
    const paired = this.#pairing.decide(allow, check);
    if (!paired || this.#store.data.devices.length >= REMOTE_DEVICES_MAX) return;
    const t = this.deps.now();
    this.#store.data.devices.push({ id: this.deps.random(12).toString('base64url'), name: paired.name, ...paired.credential, createdAt: t, lastUsedAt: t });
    await this.#store.save();
  }

  /** Its sessions and streams end at once. */
  async removeDevice(id: string): Promise<void> {
    this.#store.data.devices = this.#store.data.devices.filter((d) => d.id !== id);
    this.#sessions.dropDevice(id);
    await this.#store.save();
  }

  async setRisk(on: boolean): Promise<void> {
    if (!this.#server) return;
    this.#link.model.risk = await this.deps.access.setRisk(on);
    // what each card may do on the phone follows the switch
    this.#link.relist('permissions');
    this.#link.relist('requests');
  }

  /** The dialog's click. One change of the switch at a time. */
  async handle(m: RemoteUiMessage): Promise<void> {
    try {
      switch (m.type) {
        case 'remote_get':
          if (!this.#server) this.#status = await this.#tailscale.status();
          break;
        case 'remote_enable':
        case 'remote_disable':
        case 'remote_unserve':
          if (this.#busy) return;
          this.#busy = true;
          try {
            this.deps.onChange();
            await (m.type === 'remote_enable' ? this.enable() : m.type === 'remote_disable' ? this.disable() : this.unserve());
          } finally {
            this.#busy = false;
          }
          break;
        case 'remote_pair_start':
          await this.startPairing();
          break;
        case 'remote_pair_cancel':
          this.cancelPairing();
          break;
        case 'remote_pair_decide':
          await this.decidePairing(m.allow, m.check);
          break;
        case 'remote_device_remove':
          await this.removeDevice(m.id);
          break;
        case 'remote_risk_set':
          await this.setRisk(m.on);
          break;
      }
    } catch (err) {
      this.deps.log('remote: action failed', { action: m.type, error: err instanceof Error ? err.name : 'unknown' });
      this.#error = 'Não deu certo. Tente de novo.';
    }
    this.deps.onChange();
  }

  view(): RemoteView {
    const pairing = this.#pairing.view();
    const port = this.#port ?? this.#ports[0]!;
    const { host } = this.#store.data;
    return {
      status: this.#busy && !this.#server ? 'starting' : this.#server ? 'on' : 'off',
      tailscale: { state: this.#status.state, ...(this.#status.host !== undefined ? { name: this.#status.host } : {}), https: this.#status.https },
      command: commandLine(serveArgs(port)),
      ...(this.#server && host !== undefined ? { url: `https://${host}` } : {}),
      daemon: this.#link.up,
      risk: this.#link.model.risk,
      ...(this.#error !== undefined ? { error: this.#error } : {}),
      ...(this.#undo ? { undo: commandLine(OFF_ARGS) } : {}),
      ...(pairing?.step === 'confirm' ? { pairing } : pairing && this.#qr ? { pairing: { step: 'qr' as const, qr: this.#qr.data, expiresAt: pairing.expiresAt } } : {}),
      devices: this.#store.data.devices.map((d) => ({ id: d.id, name: d.name, createdAt: d.createdAt, lastUsedAt: d.lastUsedAt, push: d.push !== undefined })),
    };
  }

  /** The daemon's control connection opened (again): a new credential. */
  onDaemonConnected(): void {
    if (this.#server) void this.#link.start();
  }

  onDaemonDisconnected(): void {
    if (this.#server) this.#link.stop();
  }

  /** Quit: the server goes; what the user chose stays saved. */
  async close(): Promise<void> {
    if (this.#expiry) clearTimeout(this.#expiry);
    await this.#stopServer();
  }
}
