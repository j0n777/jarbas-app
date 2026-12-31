import { useEffect, useState } from 'react';

export const isIos = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const isStandalone = () =>
  (navigator as { standalone?: boolean }).standalone === true || window.matchMedia?.('(display-mode: standalone)').matches === true;

type InstallPrompt = Event & { prompt: () => Promise<unknown> };
// Chrome fires it once, early: keep it until a screen wants to offer it.
let pending: InstallPrompt | null = null;
const listeners = new Set<() => void>();
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  pending = e as InstallPrompt;
  listeners.forEach((l) => l());
});

export function useInstallPrompt(): (() => void) | null {
  const [prompt, setPrompt] = useState(pending);
  useEffect(() => {
    const l = () => setPrompt(pending);
    l();
    listeners.add(l);
    return () => void listeners.delete(l);
  }, []);
  if (!prompt) return null;
  return () => {
    pending = null;
    setPrompt(null);
    void prompt.prompt();
  };
}
