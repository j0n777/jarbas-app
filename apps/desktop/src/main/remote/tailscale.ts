import { z } from 'zod';
import type { TailscaleState } from '../../shared/remote-ipc';
import type { Exec, ExecResult } from './types';

const Status = z.looseObject({
  BackendState: z.string(),
  Self: z.looseObject({ DNSName: z.string().optional() }).nullable().optional(),
  CertDomains: z.array(z.string()).nullable().optional(),
});
const Serve = z.looseObject({
  TCP: z.record(z.string(), z.unknown()).nullable().optional(),
  Web: z.record(z.string(), z.looseObject({ Handlers: z.record(z.string(), z.looseObject({ Proxy: z.string().optional() })).nullable().optional() })).nullable().optional(),
  AllowFunnel: z.record(z.string(), z.boolean()).nullable().optional(),
  Foreground: z.record(z.string(), z.unknown()).nullable().optional(),
});
type Serve = z.infer<typeof Serve>;

const HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net$/;
export const serveArgs = (port: number): string[] => ['serve', '--bg', '--https=443', `http://127.0.0.1:${port}`];
export const OFF_ARGS = ['serve', '--https=443', 'off'];
export const commandLine = (args: readonly string[]): string => `tailscale ${args.join(' ')}`;

export interface TailscaleStatus {
  state: TailscaleState;
  host?: string;
  /** HTTPS certificates are enabled for the tailnet. */
  https: boolean;
}

/** Who holds Serve's port 443: nobody, the Jarbas's own entry, or something of the user's. */
export type ServeOwner = 'free' | 'ours' | 'other';

/** Whether the config (or a foreground one inside it) uses port 443 at all. */
function uses443(s: Serve): boolean {
  if (s.TCP?.['443'] !== undefined) return true;
  if (Object.keys(s.Web ?? {}).some((k) => k.endsWith(':443'))) return true;
  if (Object.entries(s.AllowFunnel ?? {}).some(([k, on]) => on && k.endsWith(':443'))) return true;
  return Object.values(s.Foreground ?? {}).some((f) => {
    const inner = Serve.safeParse(f);
    return !inner.success || uses443(inner.data);
  });
}

export function serveOwner(raw: unknown, host: string, ports: readonly number[]): ServeOwner {
  const parsed = Serve.safeParse(raw);
  // unreadable: somebody's, never overwritten
  if (!parsed.success) return 'other';
  const s = parsed.data;
  if (!uses443(s)) return 'free';
  const web = Object.entries(s.Web ?? {}).filter(([k]) => k.endsWith(':443'));
  const handlers = web.length === 1 && web[0]![0] === `${host}:443` ? Object.entries(web[0]![1].Handlers ?? {}) : [];
  const funnel = Object.entries(s.AllowFunnel ?? {}).some(([k, on]) => on && k.endsWith(':443'));
  const foreground = Object.keys(s.Foreground ?? {}).length > 0;
  const mine = handlers.length === 1 && handlers[0]![0] === '/' && ports.some((p) => handlers[0]![1].Proxy === `http://127.0.0.1:${p}`);
  return mine && !funnel && !foreground ? 'ours' : 'other';
}

export class Tailscale {
  constructor(
    private readonly exe: () => string | undefined,
    private readonly exec: Exec,
  ) {}

  async #run(args: readonly string[], timeoutMs = 10_000): Promise<ExecResult> {
    const exe = this.exe();
    if (exe === undefined) return { code: 127, stdout: '', stderr: '' };
    try {
      return await this.exec(exe, args, timeoutMs);
    } catch {
      return { code: 1, stdout: '', stderr: '' };
    }
  }

  async status(): Promise<TailscaleStatus> {
    if (this.exe() === undefined) return { state: 'missing', https: false };
    const r = await this.#run(['status', '--json']);
    let parsed: z.infer<typeof Status>;
    try {
      parsed = Status.parse(JSON.parse(r.stdout));
    } catch {
      return { state: 'stopped', https: false };
    }
    if (parsed.BackendState === 'NeedsLogin' || parsed.BackendState === 'NeedsMachineAuth') return { state: 'logged_out', https: false };
    const host = parsed.Self?.DNSName?.replace(/\.$/, '').toLowerCase();
    if (parsed.BackendState !== 'Running' || host === undefined || !HOST.test(host)) return { state: 'stopped', https: false };
    return { state: 'ready', host, https: (parsed.CertDomains?.length ?? 0) > 0 };
  }

  async owner(host: string, ports: readonly number[]): Promise<ServeOwner> {
    const r = await this.#run(['serve', 'status', '--json']);
    if (r.code !== 0) return 'other';
    try {
      return serveOwner(JSON.parse(r.stdout.trim() || '{}'), host, ports);
    } catch {
      return 'other';
    }
  }

  serve(port: number): Promise<ExecResult> {
    return this.#run(serveArgs(port), 30_000);
  }

  off(): Promise<ExecResult> {
    return this.#run(OFF_ARGS);
  }
}
