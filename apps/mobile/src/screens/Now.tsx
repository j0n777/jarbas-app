import { Reactor, type Tone } from '../Reactor';
import { ErrorLine, useAction } from '../ui';
import { Say } from './Say';
import type { View } from './Shell';

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function Now(props: View & { onCards: () => void }) {
  const { deps, live, ready, onCards } = props;
  const { busy, error, run } = useAction();
  const d = live.data;
  const cards = ready ? d!.cards.length : 0;
  const [tone, text]: [Tone, string] = !ready
    ? ['muted', live.link === 'connecting' ? 'Atualizando…' : 'PC sem contato']
    : cards
      ? ['attention', cards === 1 ? 'Um pedido espera você' : `${cards} pedidos esperam você`]
      : d!.busy
        ? ['speaking', 'O Jarbas está trabalhando…']
        : ['idle', 'Tudo calmo'];
  const running = d?.sessions.filter((s) => s.status === 'running' || s.status === 'starting').length ?? 0;
  const open = d?.tasks.filter((t) => t.status !== 'concluida' && t.status !== 'cancelada').length ?? 0;
  return (
    <div className="now">
      <div className="hero">
        <Reactor tone={tone} size={168} />
        <p className="state" role="status">
          {text}
        </p>
        {ready && (
          <p className="summary">
            {plural(running, 'sessão rodando', 'sessões rodando')} · {plural(open, 'tarefa aberta', 'tarefas abertas')}
          </p>
        )}
        {cards > 0 && (
          <button type="button" className="btn warn" onClick={onCards}>
            Ver pedidos
          </button>
        )}
        {ready && d!.busy && (
          <button type="button" className="btn stop" disabled={busy} onClick={() => run(() => deps.api.stopBrain())}>
            Parar
          </button>
        )}
        <ErrorLine text={error} />
      </div>
      <Say {...props} />
    </div>
  );
}
