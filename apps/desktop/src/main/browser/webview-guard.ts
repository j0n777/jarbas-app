import { isWebUrl } from '../../shared/web-address';

/*
 * The Navegador pane's <webview> is the one place the app loads the open web. This is the whole policy for it (pure; the
 * wiring is in index.ts): what a guest may be attached with, and which addresses it may go to.
 */

/** The guest's own persistent session: the user logs in once (Instagram...), never shared with the app's pages. */
export const WEB_PARTITION = 'persist:jarbas-web';

/** The part of `webPreferences` the guard touches (Electron's object is modified in place). */
export interface GuestPreferences {
  preload?: string | undefined;
  preloadURL?: string | undefined;
  nodeIntegration?: boolean | undefined;
  nodeIntegrationInSubFrames?: boolean | undefined;
  nodeIntegrationInWorker?: boolean | undefined;
  contextIsolation?: boolean | undefined;
  webviewTag?: boolean | undefined;
  sandbox?: boolean | undefined;
  webSecurity?: boolean | undefined;
  allowRunningInsecureContent?: boolean | undefined;
}

/**
 * `will-attach-webview`: forces the partition, drops every preload, turns Node off and the page's own isolation on, and
 * refuses a src that is not http(s). Returns false when the attach must be cancelled.
 */
export function hardenWebview(webPreferences: GuestPreferences, params: Record<string, string>): boolean {
  if (params.src !== undefined && params.src !== '' && !isWebUrl(params.src)) return false;
  delete webPreferences.preload;
  delete webPreferences.preloadURL;
  webPreferences.nodeIntegration = false;
  webPreferences.nodeIntegrationInSubFrames = false;
  webPreferences.nodeIntegrationInWorker = false;
  webPreferences.contextIsolation = true;
  webPreferences.webviewTag = false;
  webPreferences.sandbox = true;
  webPreferences.webSecurity = true;
  webPreferences.allowRunningInsecureContent = false;
  params.partition = WEB_PARTITION;
  // popups open in the same webview instead (setWindowOpenHandler on the guest)
  delete params.allowpopups;
  delete params.webpreferences;
  delete params.preload;
  return true;
}

/** Where a guest's `window.open` / target=_blank goes: the same webview when it is a web address, nowhere otherwise. */
export function popupTarget(url: string): string | undefined {
  return isWebUrl(url) ? url : undefined;
}
