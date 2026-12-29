import { sanitize } from '@jarbas/client';
import { Project } from '@jarbas/protocol';
import { z } from 'zod';
import { type Rpc, errMsg } from '../rpc';
import type { UiAction } from '../state/types';

const Projects = z.array(Project);

/** Asks the daemon for the registered projects and stores them (the store sanitizes the display fields). */
export async function refreshProjects(rpc: Rpc, dispatch: (a: UiAction) => void): Promise<void> {
  const r = Projects.safeParse(await rpc.request({ type: 'list_projects' }));
  if (r.success) dispatch({ type: 'ui:projects_loaded', projects: r.data });
}

/** An error's text for display: one line, control/ANSI/bidi characters removed, bounded. */
export const errorText = (e: unknown): string => sanitize(errMsg(e, 500), 500);
