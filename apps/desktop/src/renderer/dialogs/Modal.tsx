import { type ReactNode, useEffect, useId, useLayoutEffect, useRef } from 'react';
import { PendingBanner } from './pending-cards';
import { useDialogKind, useDialogTabs } from './tabs';
import { Icon } from '../ui/Icon';
import '../ui/tokens.css';
import './dialogs.css';

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** In a radio group only one radio is a Tab stop: the checked one, or the first when none is checked. */
function isRadioStop(el: HTMLElement, root: HTMLElement): boolean {
  if (!(el instanceof HTMLInputElement) || el.type !== 'radio' || !el.name) return true;
  const group = [...root.querySelectorAll<HTMLInputElement>('input[type="radio"]')].filter((r) => r.name === el.name && !r.disabled);
  const checked = group.find((r) => r.checked);
  return checked ? checked === el : group[0] === el;
}

/** Tab stops inside `root`, in order: not disabled (also via a disabled fieldset), not inert/hidden or tabindex -1, one per radio group. */
export function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (el) =>
      !el.closest('[inert], [hidden]') &&
      el.getAttribute('tabindex') !== '-1' &&
      el.getAttribute('aria-hidden') !== 'true' &&
      !el.matches(':disabled') &&
      !el.closest('fieldset[disabled]') &&
      isRadioStop(el, root),
  );
}

const initialTarget = (el: HTMLElement): HTMLElement =>
  [...el.querySelectorAll<HTMLElement>('[data-autofocus]:not([disabled])')].find((t) => !t.closest('[hidden]')) ??
  focusables(el).find((t) => !t.hasAttribute('data-modal-close')) ??
  el;
/** Only the topmost modal manages the focus. */
const topmost = (el: HTMLElement) => {
  const modals = document.querySelectorAll('[aria-modal="true"]');
  return modals[modals.length - 1] === el;
};
const isLost = () => document.activeElement === null || document.activeElement === document.body;

export interface ModalProps {
  title: string;
  /** Esc / Cancelar. Absent: the dialog cannot be dismissed (pairing). */
  onClose?: () => void;
  /** A request is in flight: Esc does nothing. */
  busy?: boolean;
  /** Extra class for the panel. */
  className?: string;
  /** The content draws its own header (title and close button); the title only names the dialog. */
  bare?: boolean;
  children: ReactNode;
}

/**
 * Modal dialog: `role="dialog"` + `aria-modal`, labelled by its title, focus moved inside on open (first
 * `[data-autofocus]` or first focusable), Tab/Shift+Tab wrap inside, focus that lands outside is pulled back, Esc
 * closes unless busy. Focus return on close is the host's job (it knows what was focused before the first dialog).
 * Lives in its own fixed layer (`data-ui="dialog"`), outside the canvas, so pan/zoom and Space never see it.
 */
export function Modal({ title, onClose, busy = false, className, bare = false, children }: ModalProps) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const tabs = useDialogTabs();
  const kind = useDialogKind();

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    initialTarget(el).focus();
  }, []);

  useEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      const el = ref.current;
      if (!el || (e.target instanceof Node && el.contains(e.target))) return;
      if (topmost(el)) (focusables(el)[0] ?? el).focus();
    };
    document.addEventListener('focusin', onFocusIn);
    return () => document.removeEventListener('focusin', onFocusIn);
  }, []);

  // The focused control was removed or disabled (e.g. a view swapped after a request): the focus fell to <body>.
  // Put it back inside, so Esc and Tab keep working.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !isLost()) return;
    if (topmost(el)) initialTarget(el).focus();
  });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onFocusOut = (e: FocusEvent) => {
      if (e.relatedTarget !== null) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (ref.current && isLost() && topmost(ref.current)) initialTarget(ref.current).focus();
      }, 0);
    };
    el.addEventListener('focusout', onFocusOut);
    return () => {
      clearTimeout(timer);
      el.removeEventListener('focusout', onFocusOut);
    };
  }, []);

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      // Never reaches the dock / island / terminals behind the dialog.
      e.stopPropagation();
      e.preventDefault();
      if (!busy && onClose) onClose();
      return;
    }
    if (e.key !== 'Tab') return;
    const el = ref.current;
    if (!el) return;
    const list = focusables(el);
    if (list.length === 0) {
      e.preventDefault();
      el.focus();
      return;
    }
    const first = list[0]!;
    const last = list[list.length - 1]!;
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === el)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <div className="jdlg-backdrop" data-ui="dialog">
      <div
        ref={ref}
        className={`jdlg${tabs ? ' has-tabs' : ''}${className ? ` ${className}` : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={busy || undefined}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        {bare ? (
          <h2 id={titleId} hidden>
            {title}
          </h2>
        ) : (
          <header className="jdlg-header">
            {kind && (
              <span className="jdlg-icon">
                <Icon name={kind} />
              </span>
            )}
            <h2 id={titleId} className="jdlg-title">
              {title}
            </h2>
            {onClose && (
              <button type="button" className="jdlg-close" data-modal-close aria-label="Fechar janela" title="Fechar (Esc)" disabled={busy} onClick={onClose}>
                <Icon name="close" />
              </button>
            )}
          </header>
        )}
        {tabs && (
          <div role="tablist" aria-label="Seções" className="jdlg-tabs">
            {tabs.tabs.map((t) => (
              <button
                key={t.kind}
                type="button"
                role="tab"
                aria-selected={t.kind === tabs.current}
                className="jdlg-tab"
                disabled={busy}
                onClick={() => t.kind !== tabs.current && tabs.onSelect(t.kind)}
              >
                {t.label}
              </button>
            ))}
          </div>
        )}
        <div className="jdlg-body">
          <PendingBanner />
          {children}
        </div>
      </div>
    </div>
  );
}
