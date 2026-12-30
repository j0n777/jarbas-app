import { sanitize } from '@jarbas/client';
import { useEffect, useState } from 'react';
import { type CaptionLine, ERROR_STAGE_MS, type ReactorState, captionLabel, captionLine, reactorState } from '../dock/model';
import { ArcReactor } from '../hud-kit/ArcReactor';
import type { UiState } from '../state/types';
import { liveVoice } from '../voice/model';
import { useOrbPresence } from './hooks';
import { OrbStage } from './Orb';
import { orbActive, orbConfirm, orbMiniState } from './model';

const LIVE_MAX = 500;
/** The collapse animation (orb.css `jo-out`); the panel unmounts when it ends. */
export const ORB_OUT_MS = 220;

export interface OrbView {
  state: ReactorState;
  line: CaptionLine;
  /** The orb is expanded (active, or inside the idle grace with something to read). */
  expanded: boolean;
  notice?: string;
  level?: number;
  /** A card waits for a click: the small orb is amber (the same condition as the HUD core). */
  confirm?: boolean;
}

/** The orb's view of the store, for the system mode's dock (the canvas mode's Dock computes the same from its props). */
export function useOrbView(state: UiState): OrbView {
  const live = liveVoice(state.voice);
  const vError = live.error ? sanitize(live.error, LIVE_MAX) || undefined : undefined;
  const rs = reactorState(state.caption.status, { listening: live.listening, speaking: live.speaking, error: vError !== undefined, waiting: state.bridgeWaits.length > 0 });
  const line = captionLine(
    state.caption,
    rs,
    { heard: live.heard ? sanitize(live.heard, LIVE_MAX) : undefined, partial: live.partial ? sanitize(live.partial, LIVE_MAX) : undefined },
    vError,
  );
  const [errorFresh, setErrorFresh] = useState(false);
  useEffect(() => {
    if (rs !== 'error') {
      setErrorFresh(false);
      return;
    }
    setErrorFresh(true);
    const t = setTimeout(() => setErrorFresh(false), ERROR_STAGE_MS);
    return () => clearTimeout(t);
  }, [rs]);
  const active = orbActive(rs, errorFresh);
  const present = useOrbPresence(active);
  // after the activity the orb stays for the grace period only while there is a line to read (an error has its own timer)
  const expanded = active || (present && rs !== 'error' && line.who !== 'none');
  const notice = live.notice ? sanitize(live.notice, 100) || undefined : undefined;
  return { state: rs, line, expanded, confirm: orbConfirm(state, Date.now()), ...(notice ? { notice: captionLabel(rs, notice) } : {}), ...(live.level !== undefined ? { level: live.level } : {}) };
}

/** Stays mounted for `ms` after `show` turns off, so the exit animation can play. */
function useExit(show: boolean, ms: number): { mounted: boolean; closing: boolean } {
  const [mounted, setMounted] = useState(show);
  useEffect(() => {
    if (show) {
      setMounted(true);
      return;
    }
    const t = setTimeout(() => setMounted(false), ms);
    return () => clearTimeout(t);
  }, [show, ms]);
  return { mounted: show || mounted, closing: !show && mounted };
}

/** The small idle orb in the dock bar: a reactor at rest that opens the canvas (and the chat) when clicked. */
export function OrbMini({ view, onOpen }: { view: OrbView; onOpen(): void }) {
  if (view.expanded) return null;
  return (
    <button type="button" className="jk-orb-mini" aria-label="Abrir o canvas do Jarbas" title="Abrir o canvas" onClick={onOpen}>
      <span className="jk-orb-core" data-state={orbMiniState(view.state, view.confirm === true)}>
        <ArcReactor size={28} />
      </span>
    </button>
  );
}

/**
 * The expanded orb under the bar: the reactor with its spectrum and the transcript / reply, springing open when Jarbas
 * listens, thinks or speaks and shrinking back to the mini orb ~4 s after. It is in the flow (the dock window follows
 * its height, like the cards) and the window is transparent: the orb floats. Click opens the canvas.
 */
export function OrbPanel({ view, onOpen }: { view: OrbView; onOpen(): void }) {
  const { mounted, closing } = useExit(view.expanded, ORB_OUT_MS);
  if (!mounted) return null;
  return (
    <div className={closing ? 'jk-orb is-closing' : 'jk-orb'} data-ui="orb" {...(closing ? { inert: true } : {})}>
      <button type="button" className="jk-orb-btn" aria-label="Abrir o canvas do Jarbas" onClick={onOpen}>
        <OrbStage state={view.state} line={view.line} {...(view.notice ? { notice: view.notice } : {})} {...(view.level !== undefined ? { level: view.level } : {})} />
      </button>
    </div>
  );
}
