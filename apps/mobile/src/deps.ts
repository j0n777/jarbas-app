import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { createApi, type Api } from './api';

/** What the app takes from the browser, so tests can hand it fakes. */
export interface Deps {
  api: Api;
  webauthn: { register: typeof startRegistration; authenticate: typeof startAuthentication };
  events: (url: string) => { addEventListener: (type: string, fn: (e: Event) => void) => void; close: () => void };
  now: () => number;
}

export const browserDeps = (): Deps => ({
  api: createApi(),
  webauthn: { register: startRegistration, authenticate: startAuthentication },
  events: (url) => new EventSource(url),
  now: () => Date.now(),
});
