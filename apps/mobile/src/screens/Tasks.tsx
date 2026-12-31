import { useState } from 'react';
import { TASK_MAX } from '../api';
import { ErrorLine, useAction } from '../ui';
import type { View } from './Shell';

const STATUS: Record<string, string> = { a_fazer: 'a fazer', em_andamento: 'em andamento', em_espera: 'em espera', concluida: 'concluída', cancelada: 'cancelada' };

export function Tasks({ deps, live, ready }: View) {
  const [title, setTitle] = useState('');
  const { busy, error, run } = useAction();
  const add = () =>
    run(async () => {
      await deps.api.addTask(title.trim());
      setTitle('');
    });
  const tasks = live.data?.tasks ?? [];
  return (
    <div className="list">
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <input aria-label="Nova tarefa" placeholder="Nova tarefa" maxLength={TASK_MAX} value={title} onChange={(e) => setTitle(e.target.value)} />
        <button type="submit" className="btn primary" disabled={!ready || busy || !title.trim()}>
          Anotar
        </button>
      </form>
      <ErrorLine text={error} />
      {!tasks.length && <p className="empty">{live.data ? 'Nenhuma tarefa.' : 'Carregando…'}</p>}
      <ul>
        {tasks.map((t) => (
          <li key={t.id} className="card">
            <span className={`status is-${t.status}`}>{STATUS[t.status] ?? t.status}</span>
            <span className="tasktitle">{t.title}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
