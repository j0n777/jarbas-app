import type { IpcMainEvent } from 'electron';
import { AudioToMain } from '../../shared/audio-ipc';
import { isRendererUrl } from '../config';
import type { Log } from '../layout-store';

/**
 * App-wide Chromium switch (ledger R5): the hidden audio window never gets a user gesture, and without this its
 * AudioContexts (capture and playback) stay suspended.
 */
export const AUTOPLAY_POLICY_SWITCH = ['autoplay-policy', 'no-user-gesture-required'] as const;

/** `will-frame-navigate`: only these pages may load in a frame. */
export function isAllowedFrameUrl(url: string, pages: readonly string[]): boolean {
  return pages.some((p) => isRendererUrl(url, p));
}

/** Waits for `p` at most `ms` (the quit path never hangs on a slow child). */
export function settleWithin(p: Promise<unknown> | undefined, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    Promise.resolve(p)
      .catch(() => {})
      .finally(() => {
        clearTimeout(t);
        resolve();
      });
  });
}

/**
 * One message on the audio channel: accepted only from the hidden window's own main frame (AudioWindow.isAudioSender)
 * and only when it matches the strict schema. True when it was delivered.
 */
export function routeAudioMessage(
  event: IpcMainEvent,
  raw: unknown,
  o: { isAudioSender(e: IpcMainEvent): boolean; onAudio(msg: AudioToMain): void; log: Log },
): boolean {
  if (!o.isAudioSender(event)) {
    o.log('ipc: audio message from an unexpected sender ignored');
    return false;
  }
  const parsed = AudioToMain.safeParse(raw);
  if (!parsed.success) {
    o.log('ipc: invalid audio message ignored', { type: typeof raw === 'object' && raw !== null ? String((raw as { type?: unknown }).type).slice(0, 40) : typeof raw });
    return false;
  }
  o.onAudio(parsed.data);
  return true;
}

/** The TEST ONLY e2e hook (Playwright's app.evaluate): synthetic audio into the hidden window and the voice state. */
export interface VoiceTestHook {
  inject(samples: number[]): void;
  state(): unknown;
}

/** Installed on globalThis only under the fake-voice gate (JARBAS_TEST_VOICE=fake + a temporary data dir); else removed. */
export function installVoiceTestHook(allowed: boolean, hook: VoiceTestHook, target: Record<string, unknown> = globalThis as unknown as Record<string, unknown>): boolean {
  if (!allowed) {
    delete target.__jarbasVoiceTest;
    return false;
  }
  target.__jarbasVoiceTest = hook;
  return true;
}
