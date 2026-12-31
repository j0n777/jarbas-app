import { useEffect, useState } from 'react';
import { BoardPanel, type BoardPanelProps } from './BoardPanel';

export const RAIL_PX = 260;
/** From this width the list starts open; narrower, it starts folded (and at 620 px it is a full-width sheet). */
export const OPEN_FROM_PX = 1100;
export const SHEET_PX = 620;
const OPEN_KEY = 'jarbas.board.open';

export function initialOpen(width: number, saved: string | null): boolean {
  if (width <= SHEET_PX) return false;
  return saved === null ? width >= OPEN_FROM_PX : saved === '1';
}

const stored = () => {
  try {
    return localStorage.getItem(OPEN_KEY);
  } catch {
    return null;
  }
};

/** Keys typed in a terminal or a text field are theirs. */
const typing = (el: Element | null) =>
  el !== null && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' || el.tagName === 'SELECT' || (el as HTMLElement).isContentEditable || el.closest('.xterm') !== null);

/** The canvas's left "Sessões" sidebar: folded or open (remembered), Ctrl+B toggles it. */
export function BoardSidebar({ onOpenChange, ...panel }: Omit<BoardPanelProps, 'header'> & { onOpenChange?(open: boolean): void }) {
  const [open, setOpen] = useState(() => initialOpen(window.innerWidth, stored()));
  const set = (next: boolean) => {
    setOpen(next);
    // a sheet over a narrow window is a momentary thing: not remembered
    if (window.innerWidth <= SHEET_PX) return;
    try {
      localStorage.setItem(OPEN_KEY, next ? '1' : '0');
    } catch {
      /* not remembered */
    }
  };
  useEffect(() => onOpenChange?.(open), [open, onOpenChange]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'b') return;
      if (typing(document.activeElement) || document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      set(!open);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  const sheet = () => window.innerWidth <= SHEET_PX;

  if (!open)
    return (
      <button type="button" className="jbd-tab" data-ui="board" aria-expanded={false} title="Mostrar a lista de sessões (Ctrl+B)" onClick={() => set(true)}>
        Sessões
      </button>
    );
  return (
    <aside className="jbd-side" data-ui="board" aria-label="Sessões">
      <BoardPanel
        {...panel}
        reopens
        onOpenSession={(id) => {
          if (sheet()) set(false);
          panel.onOpenSession(id);
        }}
        header={
          <button type="button" className="jbd-fold" aria-label="Recolher a lista de sessões" title="Recolher (Ctrl+B)" onClick={() => set(false)}>
            ‹
          </button>
        }
      />
    </aside>
  );
}
