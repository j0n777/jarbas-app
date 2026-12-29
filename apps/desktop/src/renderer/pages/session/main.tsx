import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createSessionHost } from './host';
import { SessionApp } from './SessionApp';

// Ask main for this session's recent output first (output:sync), then who we are (SessionApp's session:whoami); the
// store syncs only list_sessions, list_projects and get_autonomy (what main lets a session window ask).
const host = createSessionHost(window.jarbas);
const root = document.getElementById('root');
if (root) createRoot(root).render(<StrictMode><SessionApp host={host} /></StrictMode>);
