import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createPageHost } from '../page-host';
import { DockApp } from './DockApp';

const host = createPageHost(window.jarbas);
const root = document.getElementById('root');
if (root) createRoot(root).render(<StrictMode><DockApp host={host} /></StrictMode>);
