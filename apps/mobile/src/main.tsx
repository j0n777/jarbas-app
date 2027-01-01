import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { browserDeps } from './deps';
import { takePairCode } from './pair-code';
import './styles.css';

// Before anything renders or requests: the code leaves the address bar.
const code = takePairCode();
// A second QR read with the app already open only changes the fragment.
window.addEventListener('hashchange', () => {
  if (location.hash.startsWith('#p=')) location.reload();
});
if (import.meta.env.PROD && 'serviceWorker' in navigator) void navigator.serviceWorker.register('/sw.js');

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App deps={browserDeps()} pairCode={code} />
  </StrictMode>,
);
