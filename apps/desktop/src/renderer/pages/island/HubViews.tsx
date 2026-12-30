import { sanitize } from '@jarbas/client';
import type { RoutinesState, Task } from '@jarbas/protocol';
import type { MouseEvent, ReactNode } from 'react';
import type { HudWorld } from '../../../shared/ipc';
import { isRealClick } from '../../real-click';
import { runningRoutineName } from '../../routines/model';
import type { SessionView } from '../../state/types';
import { Icon } from '../../ui/Icon';
import { activeTasks, agoLabel, clockLabel, nextRoutines, worldIndexLabel } from '../hud/model';
import { HEADLINE_MAX, TASK_ROWS, readyGreetings, sessionRows, tasksInProgress } from './model';

/* The hub's views. Every text from outside (titles, headlines, names) is sanitized and rendered as TEXT. */

const Empty = ({ children }: { children: ReactNode }) => <p className="ip-empty">{children}</p>;
const Extra = ({ n }: { n: number }) => (n > 0 ? <p className="ip-extra">+{n} no Jarbas</p> : null);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export interface NowProps {
  now: number;
  running: number;
  waiting: number;
  tasks: readonly Task[];
  routines: RoutinesState | undefined;
  muted: boolean;
  micEnabled: boolean;
  onMute(): void;
  onOpen(then?: 'menu' | 'hud'): void;
}

export function NowView(p: NowProps) {
  const { time, date } = clockLabel(new Date(p.now));
  const next = nextRoutines(p.routines, new Date(p.now), 1)[0];
  return (
    <div className="ip-now">
      <div className="ip-clockline">
        <span className="ip-time">{time}</span>
        <span className="ip-date">{date}</span>
      </div>
      <dl className="ip-stats">
        <div>
          <dt>Rodando</dt>
          <dd data-ui="stat-running">{p.running}</dd>
        </div>
        <div data-warn={p.waiting > 0 ? '' : undefined}>
          <dt>Aguardando</dt>
          <dd data-ui="stat-waiting">{p.waiting}</dd>
        </div>
        <div>
          <dt>Tarefas</dt>
          <dd data-ui="stat-tasks">{tasksInProgress(p.tasks)}</dd>
        </div>
        <div className="ip-stat-next">
          <dt>Próxima rotina</dt>
          <dd data-ui="stat-next">{next ? `${next.name} · ${next.when}` : 'nenhuma no relógio'}</dd>
        </div>
      </dl>
      <div className="ip-controls" role="group" aria-label="Controles rápidos">
        <button type="button" className="ip-btn" aria-pressed={p.muted} disabled={!p.micEnabled} onClick={p.onMute}>
          <Icon name="voice" />
          {p.muted ? 'Ativar mic' : 'Silenciar'}
        </button>
        <button type="button" className="ip-btn ip-open" onClick={() => p.onOpen()}>
          Abrir Jarbas
        </button>
        <button type="button" className="ip-btn" onClick={() => p.onOpen('hud')}>
          Painel
        </button>
        <button type="button" className="ip-btn" onClick={() => p.onOpen('menu')}>
          Menu
        </button>
      </div>
    </div>
  );
}

export function SessionsView({ sessions, now, onFocus }: { sessions: readonly SessionView[]; now: number; onFocus(id: string): void }) {
  const { rows, extra } = sessionRows(sessions);
  if (rows.length === 0) return <Empty>Nenhuma sessão ativa</Empty>;
  return (
    <>
      <ul className="ip-list">
        {rows.map((r) => (
          <li key={r.id}>
            <button type="button" className="ip-item" data-ui="island-session" onClick={() => onFocus(r.id)} title={`Abrir ${r.title}`}>
              <span className="ip-dot" data-dot={r.dot} aria-hidden="true" />
              <span className="ip-tag">{r.agent}</span>
              <span className="ip-text">{r.title}</span>
              <span className="ip-meta" data-dot={r.dot}>
                {r.dot === 'waiting' ? (
                  'aguardando'
                ) : (
                  <>
                    <span className="ip-sr">{r.state}, </span>
                    {agoLabel(r.at, now)}
                  </>
                )}
              </span>
            </button>
          </li>
        ))}
      </ul>
      <Extra n={extra} />
    </>
  );
}

export function TasksView({ tasks }: { tasks: readonly Task[] }) {
  const { rows, extra } = activeTasks(tasks, TASK_ROWS);
  if (rows.length === 0) return <Empty>Nenhuma tarefa ativa</Empty>;
  return (
    <>
      <ul className="ip-list">
        {rows.map((r) => (
          <li key={r.id} className="ip-item" data-ui="island-task">
            <span className="ip-dot" data-dot={r.status === 'em andamento' ? 'running' : 'stalled'} aria-hidden="true" />
            <span className="ip-text">{r.title}</span>
            <span className="ip-tag">{r.status}</span>
          </li>
        ))}
      </ul>
      <Extra n={extra} />
    </>
  );
}

const Gauge = ({ label, value }: { label: string; value: number | undefined }) =>
  value === undefined ? null : (
    <span className="ip-gauge">
      <span className="ip-label">{label}</span>
      <span className="ip-pips" aria-hidden="true">
        {[1, 2, 3, 4, 5].map((n) => (
          <i key={n} data-on={n <= value ? '' : undefined} />
        ))}
      </span>
      <b>{value}/5</b>
    </span>
  );

export function WorldView({ world, now }: { world: HudWorld | undefined; now: number }) {
  if (!world) return <Empty>Ainda sem dados do endtimes.live</Empty>;
  const index = worldIndexLabel(world);
  return (
    <>
      <div className="ip-indexes" role="group" aria-label={index ?? 'Sem índices'}>
        <Gauge label="Índice Ω" value={world.omega} />
        <Gauge label="Tensão" value={world.tension} />
        {world.stale && <span className="ip-stale">sem atualização</span>}
      </div>
      {world.headlines.length === 0 ? (
        <Empty>Sem manchetes por agora</Empty>
      ) : (
        <ul className="ip-news">
          {world.headlines.slice(0, HEADLINE_MAX).map((h, i) => (
            <li key={i} data-ui="island-headline">
              <span className="ip-headline">{sanitize(h.title, 140)}</span>
              <span className="ip-meta">
                {h.place ? `${sanitize(h.place, 30)} · ` : ''}
                {agoLabel(h.at, now)}
              </span>
            </li>
          ))}
        </ul>
      )}
      <p className="ip-extra">fonte: endtimes.live</p>
    </>
  );
}

export interface RoutinesViewProps {
  routines: RoutinesState | undefined;
  now: number;
  trustedOnly: boolean;
  onRun(id: string): void;
  onStop(): void;
}

export function RoutinesView({ routines, now, trustedOnly, onRun, onStop }: RoutinesViewProps) {
  const running = runningRoutineName(routines);
  const next = nextRoutines(routines, new Date(now), 3);
  const greetings = readyGreetings(routines);
  const play = (id: string, name: string) => (
    <button
      type="button"
      className="ip-play"
      aria-label={`Executar ${name} agora`}
      title="Executar agora"
      disabled={running !== undefined}
      onClick={(e: MouseEvent) => {
        if (isRealClick(e, trustedOnly)) onRun(id);
      }}
    >
      <Icon name="play" size={12} />
    </button>
  );
  return (
    <div className="ip-routines">
      {running !== undefined && (
        <div className="ip-running">
          <span className="ip-text" role="status">{`Rodando: ${sanitize(running, 50)}`}</span>
          <button type="button" className="ip-btn ip-stop" onClick={onStop}>
            Parar
          </button>
        </div>
      )}
      <div className="ip-cols">
        <section aria-label="Próximas rotinas">
          <h3 className="ip-label">Próximas</h3>
          {next.length === 0 ? (
            <Empty>Nenhuma no relógio</Empty>
          ) : (
            <ul className="ip-list">
              {next.map((r) => (
                <li key={r.id} className="ip-item" data-ui="island-next">
                  <span className="ip-stack">
                    <span className="ip-text">{r.name}</span>
                    <span className="ip-meta">{r.when}</span>
                  </span>
                  {play(r.id, r.name)}
                </li>
              ))}
            </ul>
          )}
        </section>
        <section aria-label="Saudações prontas">
          <h3 className="ip-label">Saudações</h3>
          {greetings.length === 0 ? (
            <Empty>Crie em Menu → Rotinas</Empty>
          ) : (
            <ul className="ip-list">
              {greetings.map((r) => (
                <li key={r.id} className="ip-item" data-ui="island-greeting">
                  <span className="ip-text">{r.name}</span>
                  {play(r.id, r.name)}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
