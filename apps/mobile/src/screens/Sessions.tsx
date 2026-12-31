import { useState } from 'react';
import type { RemoteSession } from '@jarbas/protocol';
import { TEXT_MAX } from '../api';
import { ErrorLine, time, useAction } from '../ui';
import type { View } from './Shell';

const STATUS: Record<string, string> = {
  starting: 'abrindo',
  running: 'rodando',
  waiting_user: 'esperando você',
  stalled: 'parada sem resposta',
  done: 'terminou',
  error: 'com erro',
  stopped: 'encerrada',
};
const OVER = ['done', 'error', 'stopped'];

function Session({ s, deps, ready }: { s: RemoteSession } & Pick<View, 'deps' | 'ready'>) {
  const [text, setText] = useState('');
  const [confirming, setConfirming] = useState(false);
  const { busy, error, run } = useAction();
  const send = () =>
    run(async () => {
      await deps.api.sendSession(s.id, text.trim());
      setText('');
    });
  return (
    <article className="card" aria-label={s.title}>
      <p className="cardhead">
        <span className={`status is-${s.status}`}>{STATUS[s.status] ?? s.status}</span>
        <span>
          {s.agent} · {time(s.updatedAt)}
        </span>
      </p>
      <h2>{s.title}</h2>
      {s.canWrite && (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          {/* a one-line input: the browser strips line breaks */}
          <input aria-label={`Mandar uma linha para ${s.title}`} placeholder="Mandar uma linha" maxLength={TEXT_MAX} value={text} onChange={(e) => setText(e.target.value)} enterKeyHint="send" />
          <button type="submit" className="btn" disabled={!ready || busy || !text.trim()}>
            Mandar
          </button>
        </form>
      )}
      {!OVER.includes(s.status) &&
        (confirming ? (
          <div className="row" role="group" aria-label="Confirmar encerramento">
            <button type="button" className="btn" onClick={() => setConfirming(false)}>
              Manter
            </button>
            <button
              type="button"
              className="btn stop"
              disabled={!ready || busy}
              onClick={() => run(() => deps.api.stopSession(s.id)).then(() => setConfirming(false))}
            >
              Encerrar mesmo
            </button>
          </div>
        ) : (
          <button type="button" className="btn stop" disabled={!ready} onClick={() => setConfirming(true)}>
            Encerrar sessão
          </button>
        ))}
      <ErrorLine text={error} />
    </article>
  );
}

export function Sessions({ deps, live, ready }: View) {
  const sessions = live.data?.sessions ?? [];
  if (!sessions.length) return <p className="empty">{live.data ? 'Nenhuma sessão aberta.' : 'Carregando…'}</p>;
  return (
    <div className="list">
      {sessions.map((s) => (
        <Session key={s.id} s={s} deps={deps} ready={ready} />
      ))}
    </div>
  );
}
