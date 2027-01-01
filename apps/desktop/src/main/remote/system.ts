import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { toDataURL } from 'qrcode';
import { generateVAPIDKeys, sendNotification } from 'web-push';
import type { Exec, GatewayDeps } from './types';

/* The real program, network and images behind the gateway's injected parts. */
const PUSH_SUBJECT = 'https://github.com/j0n777/jarbas-app';

export function tailscaleExe(env: NodeJS.ProcessEnv = process.env, exists: (file: string) => boolean = existsSync): string | undefined {
  // absolute folders only: never a program from the current directory
  const inPath = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter((d) => path.isAbsolute(d));
  return ['C:\\Program Files\\Tailscale', ...inPath].map((d) => path.join(d, 'tailscale.exe')).find(exists);
}

export const exec: Exec = (file, args, timeoutMs) =>
  new Promise((resolve) => {
    execFile(file, [...args], { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr });
    });
  });

export const sendPush: GatewayDeps['sendPush'] = async (target, payload, vapid) => {
  // the library posts once with node:https, which never follows a redirect
  await sendNotification({ endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } }, payload, {
    vapidDetails: { subject: PUSH_SUBJECT, ...vapid },
    TTL: 600,
    timeout: 10_000,
  });
};

export const generateVapid: GatewayDeps['generateVapid'] = () => generateVAPIDKeys();
export const qr: GatewayDeps['qr'] = (text) => toDataURL(text, { errorCorrectionLevel: 'M', margin: 2, width: 512 });
