import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import type { UiEffect } from '../../state/types';
import { createIslandHost } from './host';
import { IslandApp } from './IslandApp';

/** What the island's store asks the daemon for (all in main's ISLAND_REQUEST_TYPES). */
const ISLAND_SYNC: ReadonlySet<UiEffect['type']> = new Set<UiEffect['type']>(['list_sessions', 'list_projects', 'list_brain_requests', 'list_permission_cards', 'list_memory_proposals', 'list_tasks']);

const host = createIslandHost(window.jarbas, { sync: ISLAND_SYNC });
const root = document.getElementById('root');
if (root) createRoot(root).render(<StrictMode><IslandApp host={host} /></StrictMode>);
