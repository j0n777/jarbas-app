import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { PcBar, type PcBarState } from '../../dock/PcBar';
import './pcbar.css';

declare global {
  interface Window {
    jarbasPc?: { on(cb: (s: unknown) => void): void; decide(id: string, click: boolean): void; stop(): void };
  }
}

/** Only well-formed states reach the bar (the preload passes main's value as is). */
function parse(s: unknown): PcBarState {
  if (typeof s !== 'object' || s === null) return { busy: false };
  const o = s as { busy?: unknown; confirm?: { id?: unknown; text?: unknown } };
  const c = o.confirm;
  const confirm = c && typeof c.id === 'string' && typeof c.text === 'string' ? { id: c.id, text: c.text } : undefined;
  return { busy: o.busy === true, ...(confirm ? { confirm } : {}) };
}

// The Computador bar window (both modes, above every window, never focused): what the Jarbas is doing on the desktop
// and the held final action, confirmed only by the user's own click.
function App() {
  const [pc, setPc] = useState<PcBarState>({ busy: false });
  useEffect(() => window.jarbasPc?.on((s) => setPc(parse(s))), []);
  const api = window.jarbasPc;
  if (!api) return null;
  return <PcBar pc={pc} onDecision={(id, click) => api.decide(id, click)} onStop={() => api.stop()} />;
}

const root = document.getElementById('pcbar');
if (root) createRoot(root).render(<App />);
