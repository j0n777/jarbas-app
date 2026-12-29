import { type ClientRequest, JarbasClient, type Push } from '@jarbas/client';

export type { ClientRequest, Push };

/** Console-facing wrapper over the shared client: single connection, no reconnection, multi-subscriber push/close. */
export class ControlClient {
  private readonly pushHandlers = new Set<(m: Push) => void>();
  private readonly closeHandlers = new Set<() => void>();
  private readonly inner: JarbasClient;

  private constructor(port: number, token: string) {
    this.inner = new JarbasClient({
      port,
      token,
      onPush: (m) => {
        if (m.type === 'response' || m.type === 'error_response') return;
        for (const h of [...this.pushHandlers]) h(m);
      },
      onState: (s) => {
        if (s === 'closed') for (const h of [...this.closeHandlers]) h();
      },
    });
  }

  static async connect(port: number, token: string): Promise<ControlClient> {
    const c = new ControlClient(port, token);
    await c.inner.connect();
    return c;
  }

  onPush(h: (m: Push) => void): () => void {
    this.pushHandlers.add(h);
    return () => this.pushHandlers.delete(h);
  }

  onClose(h: () => void): () => void {
    this.closeHandlers.add(h);
    return () => this.closeHandlers.delete(h);
  }

  request(req: ClientRequest, timeoutMs?: number): Promise<unknown> {
    return this.inner.request(req, timeoutMs);
  }

  close(): void {
    this.inner.close();
  }
}
