import { type KeyboardEvent, type MouseEvent, type PointerEvent, type UIEvent, useEffect, useLayoutEffect, useRef, useState } from 'react';

/**
 * A press on the confirm button must start at least this long after it was (re)armed: when it appeared and whenever
 * the list above it, its own position or the button's position on screen changed (it may have just moved under the
 * pointer — including a scroll of the panel, checked on the press itself).
 */
export const ARM_MS = 400;

export interface ArmedConfirmOptions {
  /** Changes whenever the list's layout may have changed: re-arms. */
  layoutEpoch: string;
  clock: () => number;
  /** Only browser-generated (trusted) events count. Tests turn it off: jsdom events are never trusted. */
  trustedOnly: boolean;
  busy: boolean;
  /**
   * The request has real risk (destructive, unreadable, untrusted memory). Only then the click-arming and the forced
   * scroll-to-end apply, and Enter/Space never confirm. Without risk (the default is `true`: callers must opt out) a trusted
   * click or the keyboard confirms at once.
   */
  risky?: boolean;
  onConfirm(): void;
}

/**
 * The 3A click-arming rules, shared by Jarbas requests and memory proposals. Confirm acts ONLY on a real pointer
 * click: a trusted primary `pointerdown` that starts ≥ ARM_MS after the button was (re)armed, then a trusted `click`
 * with `detail >= 1`, without the pointer leaving the button or losing capture in between. Enter/Space (a click with
 * `detail = 0`) never confirm, and their default action is prevented. When the text box overflows, the button stays
 * disabled until it was scrolled to the bottom. All of that is for `risky` requests only (the default): a request without
 * risk needs no waiting, no scrolling and also confirms from the keyboard (Lote D, "menos atrito").
 */
export function useArmedConfirm({ layoutEpoch, clock, trustedOnly, busy, risky = true, onConfirm }: ArmedConfirmOptions) {
  const rootRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const armedAt = useRef(clock());
  const lastEpoch = useRef(layoutEpoch);
  const lastTop = useRef<number | undefined>(undefined);
  /** Viewport top of the button when it was (re)armed: any move since then re-arms. */
  const armTop = useRef<number | undefined>(undefined);
  /** Time of the current trusted primary pointerdown on the button, if any. */
  const pressAt = useRef<number | undefined>(undefined);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [overflow, setOverflow] = useState(false);
  const [seenAll, setSeenAll] = useState(false);

  const buttonTop = () => buttonRef.current?.getBoundingClientRect().top;
  /** When the arm window ends the button must still be where it was (an animation or a scroll during it re-arms). */
  const watchArmWindow = () => {
    clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(() => {
      const now = buttonTop();
      if (now !== undefined && now !== armTop.current) rearm();
    }, ARM_MS);
  };
  const rearm = () => {
    armedAt.current = clock();
    pressAt.current = undefined;
    armTop.current = buttonTop();
    watchArmWindow();
  };
  useEffect(() => () => clearTimeout(settleTimer.current), []);

  // After every render: re-arm when the list changed or the card/button moved; measure whether the text overflows.
  useLayoutEffect(() => {
    const top = rootRef.current?.offsetTop ?? 0;
    const btnTop = buttonTop();
    if (lastTop.current === undefined) {
      armTop.current = btnTop;
      watchArmWindow();
    } else if (layoutEpoch !== lastEpoch.current || top !== lastTop.current || btnTop !== armTop.current) rearm();
    lastEpoch.current = layoutEpoch;
    lastTop.current = top;
    const el = textRef.current;
    if (el) {
      const o = el.scrollHeight > el.clientHeight + 1;
      if (o !== overflow) setOverflow(o);
    }
  });

  const needsScroll = risky && overflow && !seenAll;
  const trusted = (e: { nativeEvent: Event }) => !trustedOnly || e.nativeEvent.isTrusted;
  const disarm = () => {
    pressAt.current = undefined;
  };

  // No risk: no arming, no scroll gate, the keyboard works. Still only a browser-generated (trusted) event confirms.
  const freeProps = {
    onClick: (e: MouseEvent<HTMLButtonElement>) => {
      if (!trusted(e) || busy) return;
      onConfirm();
    },
  };

  const riskyProps = {
    onPointerDown: (e: PointerEvent<HTMLButtonElement>) => {
      // The button moved since it was armed without a re-render (the panel scrolled): re-arm and ignore this press.
      const top = e.currentTarget.getBoundingClientRect().top;
      if (armTop.current === undefined || top !== armTop.current) return rearm();
      pressAt.current = e.button === 0 && e.isPrimary !== false && trusted(e) ? clock() : undefined;
    },
    onPointerCancel: disarm,
    onPointerLeave: disarm,
    onLostPointerCapture: disarm,
    onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => {
      if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
        e.preventDefault();
        disarm();
      }
    },
    onKeyUp: (e: KeyboardEvent<HTMLButtonElement>) => {
      if (e.key === ' ' || e.key === 'Spacebar') e.preventDefault();
    },
    onClick: (e: MouseEvent<HTMLButtonElement>) => {
      const t = pressAt.current;
      pressAt.current = undefined;
      if (t === undefined || e.detail !== 1 || !trusted(e) || busy || needsScroll) return;
      if (t - armedAt.current < ARM_MS) return;
      onConfirm();
    },
  };

  const onTextScroll = (e: UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 2) setSeenAll(true);
  };

  return { rootRef, textRef, buttonRef, needsScroll, onTextScroll, buttonProps: risky ? riskyProps : freeProps };
}
