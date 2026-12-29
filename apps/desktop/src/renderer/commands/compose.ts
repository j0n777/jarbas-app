import { useEffect } from 'react';

/*
 * "Usar" (O que pedir, tutorial): puts a request into the Jarbas message box WITHOUT sending it. The box (the Dock's
 * Composer) exists only in the canvas window, where the dialogs live in the same page: a window event reaches the Dock, which
 * fills the draft, opens the panel and focuses the box. In system mode the dialogs window has no box (the conversation there
 * is by voice, and no other window has a text field), so the text goes to the clipboard instead. Nothing here ever sends.
 */

/** The window event the Dock listens to. */
export const COMPOSE_EVENT = 'jarbas:compose-prefill';
/** Longest text an example may carry into the box (they are short; this only bounds a bad caller). */
export const COMPOSE_MAX = 2000;

export interface ComposeActions {
  /** `box`: the text lands in the message box; `clipboard`: there is no box in this window, the text is copied. */
  readonly mode: 'box' | 'clipboard';
  /** Resolves true when the text reached the box or the clipboard. Never sends anything. */
  use(text: string): Promise<boolean>;
}

const clean = (text: string): string => text.replace(/\r\n?/g, '\n').slice(0, COMPOSE_MAX);

/** The Dialogs host skips giving the focus back to the previous element when the focus is on its way to the message box. */
let handoff = false;
let handoffTimer: ReturnType<typeof setTimeout> | undefined;
export function takeComposeHandoff(): boolean {
  const was = handoff;
  handoff = false;
  clearTimeout(handoffTimer);
  return was;
}

/** Canvas mode: the dialogs and the Dock share one page, so a window event is enough. */
export const boxCompose: ComposeActions = {
  mode: 'box',
  use(text) {
    const t = clean(text);
    if (t.trim() === '') return Promise.resolve(false);
    handoff = true;
    clearTimeout(handoffTimer);
    handoffTimer = setTimeout(() => {
      handoff = false;
    }, 1000);
    // after the caller closed its dialog: the modal's own focus trap must be gone before the box takes the focus
    setTimeout(() => window.dispatchEvent(new CustomEvent<string>(COMPOSE_EVENT, { detail: t })), 0);
    return Promise.resolve(true);
  },
};

async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // no async clipboard here (or no permission): the old way, from a throwaway field
    try {
      const el = document.createElement('textarea');
      el.value = text;
      el.setAttribute('readonly', '');
      el.style.position = 'fixed';
      el.style.opacity = '0';
      document.body.appendChild(el);
      el.select();
      const ok = typeof document.execCommand === 'function' && document.execCommand('copy');
      el.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

/** System mode (the dialogs window): no message box exists, so the text is copied for the user to paste or say. */
export const clipboardCompose: ComposeActions = {
  mode: 'clipboard',
  use(text) {
    const t = clean(text);
    return t.trim() === '' ? Promise.resolve(false) : copy(t);
  },
};

/** The Dock: calls `onText` with the (bounded) text of each "Usar". */
export function useComposePrefill(onText: (text: string) => void): void {
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<unknown>).detail;
      if (typeof d === 'string' && d.trim() !== '') onText(clean(d));
    };
    window.addEventListener(COMPOSE_EVENT, on);
    return () => window.removeEventListener(COMPOSE_EVENT, on);
  }, [onText]);
}

/** What the user is told after "Usar", by mode. */
export const COMPOSE_BOX_NOTE = 'O texto está na caixa de mensagem. Revise e envie quando quiser.';
export const COMPOSE_COPIED_NOTE = 'Copiado. No modo sistema não há caixa de texto: cole numa sessão ou diga o pedido em voz alta.';
export const COMPOSE_FAILED_NOTE = 'Não consegui copiar o texto.';
