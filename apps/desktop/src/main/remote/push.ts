import { z } from 'zod';
import type { RemoteStore } from './store';
import type { GatewayDeps } from './types';

const EVERY_MS = 20_000;
const HOSTS = ['fcm.googleapis.com', 'updates.push.services.mozilla.com'];
const SUFFIXES = ['.push.apple.com', '.notify.windows.com'];

/** Only the browsers' own push services, over https: the gateway never posts to an address the phone made up. */
export function pushEndpointAllowed(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '') return false;
  // the library parses with the legacy parser: nothing it could read another way
  if (/[^\x21-\x7e]|\\/.test(endpoint) || !endpoint.startsWith(`https://${url.hostname}/`)) return false;
  return HOSTS.includes(url.hostname) || SUFFIXES.some((s) => url.hostname.endsWith(s));
}

const b64 = (max: number) => z.string().min(8).max(max).regex(/^[A-Za-z0-9_+/=-]+$/);
/** `PushSubscription.toJSON()`. */
export const PushSubscriptionBody = z
  .object({
    endpoint: z.string().max(1024).refine(pushEndpointAllowed),
    expirationTime: z.number().nullable().optional(),
    keys: z.object({ p256dh: b64(200), auth: b64(100) }).strict(),
  })
  .strict();

/** Web Push with a fixed payload (a kind, nothing else), at most one per device every 20 s. */
export class Pusher {
  readonly #last = new Map<string, number>();
  constructor(
    private readonly store: RemoteStore,
    private readonly deps: Pick<GatewayDeps, 'sendPush' | 'now' | 'log'>,
  ) {}

  async send(kind: 'card' | 'done' | 'test', onlyDevice?: string): Promise<void> {
    const vapid = this.store.data.vapid;
    if (!vapid) return;
    const due = this.store.data.devices.filter((d) => {
      if (!d.push || (onlyDevice !== undefined && d.id !== onlyDevice)) return false;
      const last = this.#last.get(d.id);
      return last === undefined || this.deps.now() - last >= EVERY_MS;
    });
    await Promise.all(
      due.map(async (d) => {
        this.#last.set(d.id, this.deps.now());
        try {
          await this.deps.sendPush(d.push!, JSON.stringify({ kind }), vapid);
        } catch (err) {
          const status = (err as { statusCode?: unknown }).statusCode;
          this.deps.log('remote: push failed', { status: typeof status === 'number' ? status : 0 });
          // the browser dropped the subscription
          if (status === 404 || status === 410) {
            delete d.push;
            await this.store.save().catch(() => undefined);
          }
        }
      }),
    );
  }
}
