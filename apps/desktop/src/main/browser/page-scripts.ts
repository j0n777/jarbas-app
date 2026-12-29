/*
 * Small scripts main runs inside the page (Runtime.evaluate on the guest) to list the interactive elements and to
 * resolve a click target. They only read the DOM and return plain data; coordinates are CSS px of the viewport.
 * The page is untrusted: whatever it returns is validated by the controller before use.
 */

/** Shared helpers: the visible text/accessible name of an element (aria-label, labelledby, placeholder, value, text, title, alt). */
const HELPERS = `
const clean = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
const nameOf = (e) => {
  let n = clean(e.getAttribute('aria-label'));
  if (!n) {
    const ids = clean(e.getAttribute('aria-labelledby')).split(' ').filter(Boolean);
    if (ids.length) n = clean(ids.map((i) => { const r = document.getElementById(i); return r ? r.textContent : ''; }).join(' '));
  }
  if (!n && (e.tagName === 'INPUT' || e.tagName === 'TEXTAREA' || e.tagName === 'SELECT')) {
    const t = (e.getAttribute('type') || '').toLowerCase();
    n = clean(t === 'submit' || t === 'button' || t === 'reset' ? e.value : '') || clean(e.getAttribute('placeholder')) || clean(e.getAttribute('title'));
    if (!n && e.id) { const l = document.querySelector('label[for="' + CSS.escape(e.id) + '"]'); if (l) n = clean(l.textContent); }
    if (!n) n = clean(e.getAttribute('name'));
  }
  if (!n) n = clean(e.innerText || e.textContent);
  if (!n) n = clean(e.getAttribute('title'));
  if (!n) { const img = e.querySelector('img[alt], svg title'); if (img) n = clean(img.getAttribute ? (img.getAttribute('alt') || img.textContent) : img.textContent); }
  return n.slice(0, 200);
};
const roleOf = (e) => {
  const r = e.getAttribute('role');
  if (r) return r;
  switch (e.tagName) {
    case 'A': return 'link';
    case 'BUTTON': return 'button';
    case 'SELECT': return 'combobox';
    case 'TEXTAREA': return 'textbox';
    case 'SUMMARY': return 'button';
    case 'INPUT': {
      const t = (e.getAttribute('type') || 'text').toLowerCase();
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'submit' || t === 'button' || t === 'reset' || t === 'image') return 'button';
      return 'textbox';
    }
    default: return e.isContentEditable ? 'textbox' : 'clickable';
  }
};
`;

/** Lists up to `max` visible interactive elements (sorted top to bottom) and remembers them in window.__jarbasEls. */
export const elementsScript = (max: number): string => `(() => {
${HELPERS}
const SEL = 'a[href],button,input:not([type=hidden]),textarea,select,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=menuitem],[role=tab],[role=switch],[role=textbox],[role=combobox],[role=option],[contenteditable=""],[contenteditable="true"],[onclick],[tabindex]:not([tabindex="-1"])';
const vw = window.innerWidth, vh = window.innerHeight;
const found = [];
for (const e of document.querySelectorAll(SEL)) {
  if (e.disabled || e.getAttribute('aria-hidden') === 'true') continue;
  const r = e.getBoundingClientRect();
  if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.right < 0 || r.top > vh || r.left > vw) continue;
  const cs = getComputedStyle(e);
  if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) continue;
  const cx = Math.min(vw - 1, Math.max(0, r.left + r.width / 2));
  const cy = Math.min(vh - 1, Math.max(0, r.top + r.height / 2));
  const top = document.elementFromPoint(cx, cy);
  if (!top || !(e.contains(top) || top.contains(e))) continue;
  found.push({ e, r });
}
found.sort((a, b) => Math.round(a.r.top / 12) - Math.round(b.r.top / 12) || a.r.left - b.r.left);
const used = found.slice(0, ${Math.max(1, Math.floor(max))});
Object.defineProperty(window, '__jarbasEls', { value: used.map((f) => f.e), configurable: true, writable: true, enumerable: false });
return {
  w: vw,
  h: vh,
  els: used.map((f) => ({ papel: roleOf(f.e), nome: nameOf(f.e), x: f.r.left, y: f.r.top, w: f.r.width, h: f.r.height })),
};
})()`;

/** Resolves element `n` (1-based, from the last list) to its centre in CSS px and its name; scrolls it into view when it is outside. */
export const resolveScript = (n: number): string => `((n) => {
${HELPERS}
const e = window.__jarbasEls && window.__jarbasEls[n - 1];
if (!e || !e.isConnected) return null;
let r = e.getBoundingClientRect();
if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth) { e.scrollIntoView({ block: 'center', inline: 'center' }); r = e.getBoundingClientRect(); }
if (r.width < 1 || r.height < 1) return null;
return { x: r.left + r.width / 2, y: r.top + r.height / 2, name: nameOf(e) };
})(${Math.floor(n)})`;

/** The name of what is under a CSS point (its closest interactive ancestor, else the element itself). */
export const describeScript = (x: number, y: number): string => `((x, y) => {
${HELPERS}
const e = document.elementFromPoint(x, y);
if (!e) return null;
const t = e.closest('button,a,[role=button],[role=link],[role=menuitem],[role=tab],input,textarea,select,summary,[onclick],label') || e;
return { name: nameOf(t) };
})(${Number(x)}, ${Number(y)})`;

/**
 * The focused element (through open shadow roots and same-origin frames): whether it is a multi-line text box (a
 * textarea or contenteditable: comment and message boxes, where Enter sends) and its name.
 */
export const focusScript = `(() => {
${HELPERS}
let e = document.activeElement;
for (let i = 0; i < 8 && e; i++) {
  if (e.shadowRoot && e.shadowRoot.activeElement) { e = e.shadowRoot.activeElement; continue; }
  if (e.tagName === 'IFRAME') { try { const d = e.contentDocument; if (d && d.activeElement) { e = d.activeElement; continue; } } catch (x) {} }
  break;
}
if (!e || e === document.body) return { multiline: false, submits: false, name: '' };
const t = (e.getAttribute('type') || '').toLowerCase();
const button = e.tagName === 'BUTTON' || (e.tagName === 'INPUT' && (t === 'submit' || t === 'button' || t === 'image')) || e.getAttribute('role') === 'button';
const form = e.form || (e.closest && e.closest('form'));
const search = t === 'search' || (form && (form.getAttribute('role') === 'search' || form.querySelector('input[type=search]'))) || e.getAttribute('role') === 'searchbox' || e.getAttribute('role') === 'combobox';
return { multiline: e.tagName === 'TEXTAREA' || e.isContentEditable === true, submits: button || (!!form && !search), name: nameOf(e) };
})()`;

/** The viewport size in CSS px. */
export const viewportScript = '({ w: window.innerWidth, h: window.innerHeight })';
