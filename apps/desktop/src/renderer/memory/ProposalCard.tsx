import type { MemoryProposal, ProposalOp } from '@jarbas/protocol';
import { memo, useId } from 'react';
import { useArmedConfirm } from '../island/useArmedConfirm';
import { CATEGORY_SINGULAR, formatDay, OUTCOME_TEXT, type ProposalPhase } from './model';
import './memory.css';

/** OWASP ASI06 provenance: `read_session` or `buscar_conversas` returned content in this conversation (never the opening pack alone). */
export const UNTRUSTED_CONTEXT_WARNING = '⚠ feita numa conversa que leu saídas de sessões ou o histórico — confira com atenção';

function Op({ op }: { op: ProposalOp }) {
  switch (op.tipo) {
    case 'adicionar':
      return (
        <div className="jm-op">
          <span className="jm-op-kind">Adicionar · {CATEGORY_SINGULAR[op.categoria]}</span>
          <div className="jm-new">{op.texto}</div>
        </div>
      );
    case 'substituir':
      return (
        <div className="jm-op">
          <span className="jm-op-kind">
            Substituir #{op.id} · {CATEGORY_SINGULAR[op.categoria]}
          </span>
          <del className="jm-old">{op.anterior.texto}</del>
          <div className="jm-new">{op.texto}</div>
        </div>
      );
    case 'remover':
      return (
        <div className="jm-op">
          <span className="jm-op-kind">
            Remover #{op.id} · {CATEGORY_SINGULAR[op.anterior.categoria]}
          </span>
          <del className="jm-old">{op.anterior.texto}</del>
        </div>
      );
  }
}

export interface ProposalCardProps {
  proposal: MemoryProposal;
  phase: ProposalPhase;
  clock: () => number;
  busy: boolean;
  error?: string;
  onDecide(approve: boolean): void;
  layoutEpoch: string;
  trustedOnly: boolean;
}

/**
 * A memory proposal: each operation (a replacement shows the old sentence struck through and the new one), the reason
 * and when it was proposed. Aprovar follows the same click-arming rules as the Jarbas requests (useArmedConfirm); the hint also
 * tells the typed alternative ("confirmo N"). Every text is React text from the sanitized store.
 */
export const ProposalCard = memo(function ProposalCard({ proposal: p, phase, clock, busy, error, onDecide, layoutEpoch, trustedOnly }: ProposalCardProps) {
  const hintId = useId();
  const armed = useArmedConfirm({ layoutEpoch, clock, trustedOnly, busy, risky: p.untrustedContext === true, onConfirm: () => onDecide(true) });
  return (
    <div ref={armed.rootRef} className={`jm-proposal is-${phase}`} role="group" aria-label={`Proposta de memória #${p.id}`} data-proposal={p.id}>
      <div className="jm-head">
        <span>Jarbas propõe memória #{p.id}</span>
        {phase !== 'pending' && <span className={`jm-outcome is-${phase}`}>{OUTCOME_TEXT[phase]}</span>}
      </div>
      <div className="jm-reason">Motivo: {p.reason}</div>
      {p.untrustedContext && (
        <div className="jm-untrusted" role="note">
          {UNTRUSTED_CONTEXT_WARNING}
        </div>
      )}
      <div ref={armed.textRef} className="jm-ops" aria-label="Operações propostas" onScroll={armed.onTextScroll}>
        {p.operations.map((op, i) => (
          <Op key={i} op={op} />
        ))}
      </div>
      <div className="jm-source">proposta em {formatDay(p.createdAt)}</div>
      {phase === 'pending' && armed.needsScroll && <div className="ji-scroll-hint">role para ver tudo</div>}
      {error && phase === 'pending' && <div className="ji-error">Falhou: {error}</div>}
      {phase === 'pending' && (
        <div className="ji-approval-buttons">
          <button ref={armed.buttonRef} type="button" className="ji-btn ji-yes" disabled={busy || armed.needsScroll} aria-describedby={hintId} {...armed.buttonProps}>
            Aprovar
          </button>
          <button type="button" className="ji-btn ji-no" disabled={busy} onClick={() => !busy && onDecide(false)}>
            Recusar
          </button>
          <span id={hintId} className="ji-hint">
            Aprovar com clique ou Enter · ou digite "confirmo {p.id}"
          </span>
        </div>
      )}
    </div>
  );
});
