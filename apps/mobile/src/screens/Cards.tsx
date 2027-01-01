import { useEffect, useState } from 'react';
import type { RemoteCard } from '@jarbas/protocol';
import { ErrorLine, time, useAction } from '../ui';
import type { View } from './Shell';

const pcOnlyReason = (c: RemoteCard) =>
  c.truncated
    ? 'O pedido não coube inteiro na tela do celular.'
    : c.risk
      ? 'Pode apagar ou alterar coisas, e aprovar isso pelo celular está desligado.'
      : 'Esse tipo de pedido só pode ser aprovado no computador.';

function Card({ card, deps, ready }: { card: RemoteCard } & Pick<View, 'deps' | 'ready'>) {
  const { busy, error, run } = useAction();
  const [now, setNow] = useState(deps.now);
  useEffect(() => {
    if (card.expiresAt === undefined) return;
    const t = setInterval(() => setNow(deps.now()), 1000);
    return () => clearInterval(t);
  }, [card.expiresAt, deps]);
  const expired = card.expiresAt !== undefined && card.expiresAt <= now;
  const approvable = card.canApprove && !card.truncated;
  // The passkey assertion answers a challenge the PC made for exactly this card.
  const approve = () =>
    run(async () => {
      const { id, kind } = card;
      const optionsJSON = await deps.api.approveStart(id, kind);
      await deps.api.approveFinish(id, kind, await deps.webauthn.authenticate({ optionsJSON }));
    });
  const label = `Pedido ${card.number ?? ''}`.trim();
  return (
    <article className={card.risk ? 'card risk' : 'card'} aria-label={label}>
      <p className="cardhead">
        <span>{label}</span>
        <span>{card.agent}</span>
      </p>
      {card.risk && <p className="riskline">⚠ Atenção: pode apagar ou alterar coisas</p>}
      <h2>{card.title}</h2>
      <pre className="command" tabIndex={0} aria-label="Pedido completo">
        {card.body}
      </pre>
      {card.truncated && <p className="riskline">O texto acima está cortado.</p>}
      {card.expiresAt !== undefined && <p className="hint">{expired ? 'Este pedido venceu.' : `Vale até ${time(card.expiresAt)}`}</p>}
      {!approvable && !expired && (
        <p className="pconly">
          <strong>Esse só no PC.</strong> {pcOnlyReason(card)}
        </p>
      )}
      <div className="row">
        <button type="button" className="btn stop" disabled={!ready || expired || busy} onClick={() => run(() => deps.api.deny(card.id, card.kind))}>
          Recusar
        </button>
        {approvable && (
          <button type="button" className="btn primary" disabled={!ready || expired || busy} onClick={approve}>
            Permitir uma vez
          </button>
        )}
      </div>
      <ErrorLine text={error} />
    </article>
  );
}

export function Cards({ deps, live, ready }: View) {
  // Old cards are never shown as answerable: without contact there are no cards at all.
  if (!ready) return <p className="empty">Os pedidos aparecem quando o computador voltar.</p>;
  if (!live.data!.cards.length) return <p className="empty">Nenhum pedido esperando.</p>;
  return (
    <div className="list">
      {live.data!.cards.map((c) => (
        <Card key={`${c.kind}:${c.id}:${c.body}`} card={c} deps={deps} ready={ready} />
      ))}
    </div>
  );
}
