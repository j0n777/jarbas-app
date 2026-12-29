import type { UiEffect } from '../../state/types';
import type { JarbasApi } from '../../../shared/ipc';
import { type PageHost, createPageHost } from '../page-host';

/**
 * What a session window's store asks the daemon for, on open and on pushes (all in main's SESSION_REQUEST_TYPES): the
 * sessions (ready/gone, the badge; main keeps only this window's own), the projects and the autonomy levels (the chip:
 * a registered project's own level). Nothing else.
 */
export const SESSION_SYNC: ReadonlySet<UiEffect['type']> = new Set<UiEffect['type']>(['list_sessions', 'list_projects', 'get_autonomy']);

/** The session page's host: the recent output first (output:sync), then only SESSION_SYNC. */
export function createSessionHost(api: JarbasApi): PageHost {
  return createPageHost(api, { outputSync: true, sync: SESSION_SYNC });
}
