/**
 * Ctrl/Cmd+A scoped to the pane the user is in (Lote F): in a text field the browser's own select-all stays; in a
 * terminal the shell keeps Ctrl+A (readline: start of line; the terminal selects all with Ctrl+Shift+A or its context
 * menu); anywhere else it selects the contents of the nearest pane (a dialog, the conversation log, the island's
 * panel) instead of the whole page.
 */

/** The panes Ctrl+A selects the contents of: marked ones, dialogs, the conversation log and the island's panel. */
export const SELECT_SCOPE = '[data-select-scope], [role="dialog"], .jd-list, .ji-panel';

const asElement = (n: Node | null | undefined): Element | null => (n ? (n.nodeType === 1 ? (n as Element) : n.parentElement) : null);

const isEditable = (el: Element | null): boolean => {
  if (!el) return false;
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return true;
  if (el instanceof HTMLInputElement) return !['button', 'checkbox', 'radio', 'submit', 'reset', 'range', 'color', 'file', 'image'].includes(el.type);
  return (el as HTMLElement).isContentEditable === true;
};

export interface SelectAllKey {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

export const isSelectAllKey = (e: SelectAllKey): boolean => (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'a';

/** The pane to select: where the current selection starts (the user clicked a message), else around the key's target. */
export function selectScopeFor(target: EventTarget | null, doc: Document = document): Element | null {
  const anchor = asElement(doc.getSelection()?.anchorNode);
  const fromAnchor = anchor?.closest(SELECT_SCOPE) ?? null;
  if (fromAnchor) return fromAnchor;
  return asElement(target as Node | null)?.closest(SELECT_SCOPE) ?? null;
}

/** Handles the key; true when it selected a pane (the event is then cancelled). */
export function selectAllInScope(e: KeyboardEvent, doc: Document = document): boolean {
  if (!isSelectAllKey(e) || e.defaultPrevented) return false;
  const target = asElement(e.target as Node | null);
  if (isEditable(target) || target?.closest('.xterm')) return false;
  const scope = selectScopeFor(e.target, doc);
  const sel = doc.getSelection();
  if (!scope || !sel) return false;
  e.preventDefault();
  sel.selectAllChildren(scope);
  return true;
}

/** Installs the handler on `doc`; returns the cleanup. */
export function installSelectScope(doc: Document = document): () => void {
  const onKey = (e: KeyboardEvent) => void selectAllInScope(e, doc);
  doc.addEventListener('keydown', onKey);
  return () => doc.removeEventListener('keydown', onKey);
}
