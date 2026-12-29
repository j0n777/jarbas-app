import { type ClientMessageInput, PROTOCOL_VERSION, ServerMessage } from '@jarbas/protocol';
import WebSocket from 'ws';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type ClientRequest = DistributiveOmit<ClientMessageInput, 'reqId'>;

export class TestClient {
  readonly messages: ServerMessage[] = [];
  readonly parseErrors: string[] = [];
  private readonly waiters = new Set<() => boolean>();
  private counter = 0;

  constructor(private readonly ws: WebSocket) {
    ws.on('message', (data) => {
      try {
        this.messages.push(ServerMessage.parse(JSON.parse(data.toString())));
      } catch (err) {
        this.parseErrors.push(err instanceof Error ? err.message : String(err));
      }
      for (const w of [...this.waiters]) w();
    });
  }

  waitFor(pred: (m: ServerMessage) => boolean, timeoutMs = 5000): Promise<ServerMessage> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(check);
        reject(new Error(`timed out waiting for message${this.parseErrors.length ? `; unparseable server messages: ${this.parseErrors.join(' | ')}` : ''}`));
      }, timeoutMs);
      const check = (): boolean => {
        const found = this.messages.find(pred);
        if (!found) return false;
        clearTimeout(timer);
        this.waiters.delete(check);
        resolve(found);
        return true;
      };
      if (!check()) this.waiters.add(check);
    });
  }

  async request(req: ClientRequest): Promise<unknown> {
    const reqId = `r${++this.counter}`;
    this.ws.send(JSON.stringify({ ...req, reqId }));
    const reply = await this.waitFor((m) => (m.type === 'response' || m.type === 'error_response') && m.reqId === reqId);
    if (reply.type === 'error_response') throw new Error(reply.error);
    if (reply.type !== 'response') throw new Error('unexpected reply');
    return reply.result;
  }

  sendRaw(text: string): void {
    this.ws.send(text);
  }

  get raw(): WebSocket {
    return this.ws;
  }

  close(): void {
    this.ws.close();
  }
}

export function connect(port: number, token: string, opts: { origin?: string; protocol?: string } = {}): Promise<TestClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { authorization: `Bearer ${token}`, 'x-jarbas-protocol': opts.protocol ?? String(PROTOCOL_VERSION) },
      ...(opts.origin ? { origin: opts.origin } : {}),
    });
    const client = new TestClient(ws);
    ws.once('open', () => resolve(client));
    ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.once('error', reject);
  });
}
