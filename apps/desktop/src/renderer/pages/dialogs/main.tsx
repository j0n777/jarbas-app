import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createPageHost } from '../page-host';
import { DialogsApp } from './DialogsApp';

// the full re-list (no `sync`): the dialogs need the projects, tasks and memories; no output (no terminal here)
const host = createPageHost(window.jarbas);
const root = document.getElementById('root');
if (root) createRoot(root).render(<StrictMode><DialogsApp host={host} /></StrictMode>);
