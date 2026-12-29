import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { HudApp } from './HudApp';
import { createHudHost } from './host';

const host = createHudHost(window.jarbas);
const root = document.getElementById('root');
if (root) createRoot(root).render(<StrictMode><HudApp host={host} /></StrictMode>);
