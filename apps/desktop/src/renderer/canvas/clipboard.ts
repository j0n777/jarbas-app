/**
 * Copy to the system clipboard from the renderer. The app denies every web permission, so `navigator.clipboard` is not
 * relied on: a hidden textarea and `execCommand('copy')` work inside a user gesture (a key press or a click) without one.
 */
export function copyText(text: string, doc: Document = document): boolean {
  if (text.length === 0) return false;
  const ta = doc.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;pointer-events:none';
  const prev = doc.activeElement as HTMLElement | null;
  doc.body.appendChild(ta);
  ta.focus({ preventScroll: true });
  ta.select();
  let ok = false;
  try {
    ok = doc.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  prev?.focus?.();
  return ok;
}

/** Paste into whatever has the focus (xterm's textarea: its paste handler sends the text to the pty). */
export function pasteIntoFocused(doc: Document = document): boolean {
  try {
    return doc.execCommand('paste');
  } catch {
    return false;
  }
}
