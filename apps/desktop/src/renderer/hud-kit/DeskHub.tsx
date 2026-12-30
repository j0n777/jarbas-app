import { type MouseEvent as ReactMouseEvent, type ReactNode, useLayoutEffect, useRef } from 'react';
import type { JarbasApi } from '../../shared/ipc';
import { type HubTab, type IslandTone, TONE_LABEL } from '../pages/island/model';
import { NowView, RoutinesView, WorldView } from '../pages/island/HubViews';
import type { UiState } from '../state/types';
import { Icon, type IconName } from '../ui/Icon';
import { ArcReactor } from './ArcReactor';
import { Hub } from './Hub';
import { useWorld } from './useWorld';

/** A routine's play button ignores clicks this long after the hub opens: it can open under a click meant for something else. */
export const PLAY_ARM_MS = 400;

/** One quick control of the Agora view. */
export function HubButton({ icon, label, pressed, disabled, onClick }: { icon?: IconName; label: string; pressed?: boolean; disabled?: boolean; onClick(e: ReactMouseEvent): void }) {
  return (
    <button type="button" className="ip-btn" aria-pressed={pressed} disabled={disabled} onClick={onClick}>
      {icon && <Icon name={icon} />}
      {label}
    </button>
  );
}

function LiveWorld({ api, hidden, now }: { api: JarbasApi | undefined; hidden: boolean; now: number }) {
  return <WorldView world={useWorld(api, hidden)} now={now} />;
}

export interface DeskHubProps {
  state: UiState;
  tab: HubTab;
  onTab(next: HubTab): void;
  tone: IslandTone;
  now: number;
  counts: { running: number; waiting: number };
  controls: ReactNode;
  /** The host's own session and task lists (with everything they can do there). */
  sessions: ReactNode;
  tasks: ReactNode;
  /** Absent (tests): no world feed, no routine run. */
  api?: JarbasApi | undefined;
  hidden: boolean;
  trustedOnly: boolean;
  clock(): number;
}

/** The canvas island's and the dock's hub: the island mode's column, tabs and views. */
export function DeskHub({ state, tab, onTab, tone, now, counts, controls, sessions, tasks, api, hidden, trustedOnly, clock }: DeskHubProps) {
  const openedAt = useRef(0);
  useLayoutEffect(() => {
    openedAt.current = clock();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Hub
      tab={tab}
      onTab={onTab}
      rail={
        <>
          <span className="ip-core" aria-hidden="true">
            <ArcReactor size={68} />
          </span>
          <span className="ip-label" data-ui="island-state">
            {TONE_LABEL[tone]}
          </span>
        </>
      }
    >
      {tab === 'agora' && (
        <NowView now={now} running={counts.running} waiting={counts.waiting} tasks={state.tasks} routines={state.routines} controls={<div className="ip-controls" role="group" aria-label="Controles rápidos">{controls}</div>} />
      )}
      {tab === 'sessoes' && sessions}
      {tab === 'tarefas' && tasks}
      {tab === 'mundo' && <LiveWorld api={api} hidden={hidden} now={now} />}
      {tab === 'rotinas' && (
        <RoutinesView
          routines={state.routines}
          now={now}
          trustedOnly={trustedOnly}
          onRun={(id) => {
            if (clock() - openedAt.current >= PLAY_ARM_MS) api?.send({ type: 'routines_run', id });
          }}
          onStop={() => api?.send({ type: 'routines_stop' })}
        />
      )}
    </Hub>
  );
}
