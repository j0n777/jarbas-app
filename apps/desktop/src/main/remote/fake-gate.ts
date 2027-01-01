import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { type FakeGateDirs, isFakeVoiceAllowed } from '../voice/fake-gate';
import { qr } from './system';
import type { ExecResult, GatewayDeps } from './types';

/** The machine name the fake answers with. */
export const FAKE_HOST = 'escritorio.minha-rede.ts.net';

/** TEST ONLY switch (same rules as JARBAS_TEST_VOICE=fake): JARBAS_TEST_TAILSCALE=fake with a temporary data dir. */
export function isFakeTailscaleAllowed(env: NodeJS.ProcessEnv, dataDir: string, dirs: FakeGateDirs = {}): boolean {
  if (env.JARBAS_TEST_TAILSCALE !== 'fake') return false;
  return isFakeVoiceAllowed({ ...env, JARBAS_TEST_VOICE: 'fake' }, dataDir, dirs);
}

/**
 * The gateway's Tailscale parts (and an invented PC name, never the machine's) for the remote e2es: no program runs, every command goes to <dataDir>/fake-tailscale.log.
 * The text of the last QR stays in memory only (the test reads it from main, as a camera would read the screen).
 */
export function fakeTailscale(dataDir: string): Pick<GatewayDeps, 'tailscaleExe' | 'exec' | 'qr' | 'pcName'> {
  let proxy: string | undefined;
  const serveConfig = () => (proxy === undefined ? {} : { TCP: { '443': { HTTPS: true } }, Web: { [`${FAKE_HOST}:443`]: { Handlers: { '/': { Proxy: proxy } } } } });
  return {
    pcName: 'PC do escritório',
    tailscaleExe: () => 'fake-tailscale',
    exec: async (_file, args): Promise<ExecResult> => {
      mkdirSync(dataDir, { recursive: true });
      appendFileSync(path.join(dataDir, 'fake-tailscale.log'), `${JSON.stringify(args)}\n`);
      const ok = (stdout: unknown = ''): ExecResult => ({ code: 0, stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout), stderr: '' });
      if (args[0] === 'status') return ok({ BackendState: 'Running', Self: { DNSName: `${FAKE_HOST}.` }, CertDomains: [FAKE_HOST] });
      if (args[1] === 'status') return ok(serveConfig());
      proxy = args.at(-1) === 'off' ? undefined : args.at(-1);
      return ok();
    },
    qr: (text) => {
      (globalThis as { __jarbasRemoteQr?: string }).__jarbasRemoteQr = text;
      return qr(text);
    },
  };
}
