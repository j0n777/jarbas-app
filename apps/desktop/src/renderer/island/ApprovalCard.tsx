import { memo } from 'react';
import type { BrainRequestView } from '../state/types';
import { type ApprovalPhase, formatCountdown, summaryLines } from './model';
import { useArmedConfirm } from './useArmedConfirm';

export { ARM_MS } from './useArmedConfirm';

export const ACTION_LABEL: Record<BrainRequestView['action'], string> = {
  send_to_session: 'Enviar texto à sessão',
  stop_session: 'Parar a sessão',
  spawn_session: 'Abrir uma sessão',
  resume_session: 'Retomar uma sessão',
  hermes_ask: 'Mandar ao Hermes',
  grok_send: 'Mandar ao Grok Bot',
  muse_ask: 'Mandar ao Muse',
  run_command: 'Executar no PC',
  open_link: 'Abrir um link',
  mcp_tool: 'Usar uma conexão',
  run_skill: 'Rodar uma skill',
  connect_mcp: 'Conectar um serviço',
};

export const OUTCOME_LABEL: Record<Exclude<ApprovalPhase, 'pending'>, string> = {
  approved: 'aprovado',
  rejected: 'recusado',
  expired: 'expirou',
};

/**
 * The "⚠ destrutivo" note: the kind label, then what the command does and what can happen — the classifier's own
 * sentences (`does` / `may`, deterministic, written by the daemon, never by the brain). Without them (an older daemon)
 * the (sanitized) reasons are shown instead; a reason made only of control characters sanitizes to '' and is dropped.
 * Plain React text throughout.
 */
export function RiskNote({ risk }: { risk: NonNullable<BrainRequestView['risk']> }) {
  const label = risk.kind === 'unparseable' ? '⚠ destrutivo (comando ilegível)' : risk.kind === 'conexao' ? '⚠ liga um serviço novo ao Jarbas' : '⚠ destrutivo';
  const reasons = risk.reasons.filter((r) => r !== '');
  const described = risk.does !== undefined || risk.may !== undefined;
  return (
    <div className="ji-risk" role="note">
      <span className="ji-risk-title">{label}</span>
      {risk.does !== undefined && (
        <div className="ji-risk-line">
          <b>O que faz:</b> {risk.does}
        </div>
      )}
      {risk.may !== undefined && (
        <div className="ji-risk-line">
          <b>O que pode acontecer:</b> {risk.may}
        </div>
      )}
      {!described && reasons.length > 0 && <span>{`: ${reasons.join('; ')}`}</span>}
    </div>
  );
}

export interface ApprovalCardProps {
  request: BrainRequestView;
  phase: ApprovalPhase;
  /** Display name of the target session (sanitized), when there is one. */
  sessionTitle?: string;
  /** The target session's folder (sanitized), shown with the session on a request with risk. */
  sessionFolder?: string;
  now: number;
  clock: () => number;
  busy: boolean;
  error?: string;
  onDecide(approve: boolean): void;
  /** Changes whenever the approval list's layout may have changed (ids/phases): re-arms the card. */
  layoutEpoch: string;
  /** Only browser-generated (trusted) events can confirm. Tests turn it off: jsdom events are never trusted. */
  trustedOnly: boolean;
}

/**
 * A Jarbas confirmation request: action, session, the exact text (monospace, one `│ ` prefixed line per line of the
 * summary, React text only) and an expiry countdown. A request WITH risk follows the click-arming rules of
 * useArmedConfirm (mouse click only, armed after 400 ms, scrolled to the end; keyboard never confirms). One without risk
 * confirms at once from a click or Enter, and by saying/typing "sim" when it is the only one open. Recusar is safe, so
 * it also works from the keyboard.
 */
export const ApprovalCard = memo(function ApprovalCard({
  request,
  phase,
  sessionTitle,
  sessionFolder,
  now,
  clock,
  busy,
  error,
  onDecide,
  layoutEpoch,
  trustedOnly,
}: ApprovalCardProps) {
  const armed = useArmedConfirm({ layoutEpoch, clock, trustedOnly, busy, risky: request.risk !== undefined || request.careful === true || request.reviewOnly === true, onConfirm: () => onDecide(true) });
  const hintId = `ji-hint-${request.id}`;
  const lines = summaryLines(request.summary);
  const bodyLines = request.body === undefined ? 0 : summaryLines(request.body).length;
  const pending = phase === 'pending';
  return (
    <div ref={armed.rootRef} className={`ji-approval is-${phase}`} role="group" aria-label="Jarbas pede confirmação">
      <div className="ji-approval-head">
        <span>Jarbas pede confirmação{request.number !== undefined ? ` #${request.number}` : ''}</span>
        {pending ? <span className="ji-expiry">expira em {formatCountdown(request.expiresAt - now)}</span> : <span className={`ji-outcome is-${phase}`}>{OUTCOME_LABEL[phase]}</span>}
      </div>
      <div className="ji-approval-what">
        {ACTION_LABEL[request.action] ?? request.action}
        {request.sessionId !== undefined && (
          <>
            {' · '}
            <b>{sessionTitle ?? request.sessionId.slice(0, 8)}</b>
          </>
        )}
      </div>
      {sessionFolder !== undefined && sessionFolder !== '' && (
        <div className="ji-folder" title={sessionFolder}>
          pasta: <span>{sessionFolder}</span>
        </div>
      )}
      {request.risk && <RiskNote risk={request.risk} />}
      {request.objetivo !== undefined && request.objetivo !== '' && (
        <div className="ji-objective">
          <b>Segundo o Jarbas:</b> {request.objetivo}
        </div>
      )}
      {/* with a body, the summary is only the header and the scroll-to-end gate applies to the body */}
      <div
        ref={request.body === undefined ? armed.textRef : undefined}
        className="ji-code"
        aria-label={request.body === undefined ? 'Texto exato' : 'Destino'}
        onScroll={request.body === undefined ? armed.onTextScroll : undefined}
      >
        {lines.map((line, i) => (
          <div key={i} className="ji-code-line">{`│ ${line}`}</div>
        ))}
      </div>
      {request.body !== undefined && (
        <>
          <div ref={armed.textRef} className="ji-code ji-body" aria-label="Texto exato" tabIndex={0} onScroll={armed.onTextScroll}>
            {request.body}
          </div>
          <div className="ji-body-count">
            {bodyLines} {bodyLines === 1 ? 'linha' : 'linhas'} · {request.body.length} caracteres
          </div>
        </>
      )}
      {pending && armed.needsScroll && <div className="ji-scroll-hint">role para ver tudo · {request.body === undefined ? lines.length : bodyLines} linhas</div>}
      {error && pending && <div className="ji-error">Falhou: {error}</div>}
      {pending && (
        <div className="ji-approval-buttons">
          <button ref={armed.buttonRef} type="button" className="ji-btn ji-yes" disabled={busy || armed.needsScroll} aria-describedby={hintId} {...armed.buttonProps}>
            Confirmar
          </button>
          <button type="button" className="ji-btn ji-no" disabled={busy} onClick={() => !busy && onDecide(false)}>
            Recusar
          </button>
          <span id={hintId} className="ji-hint">
            {request.risk
              ? `${request.risk.kind === 'conexao' ? 'Pedido de conexão' : 'Pedido destrutivo'}: só o clique do mouse confirma (nem voz, nem texto digitado, nem Enter)`
              : request.reviewOnly === true
                ? 'Texto longo: revise por inteiro; só o clique do mouse confirma (nem voz, nem texto digitado, nem Enter)'
              : request.careful === true
                ? `Este pedido não é só leitura: clique com o mouse (sem Enter)${request.number !== undefined ? ` ou digite “confirmo ${request.number}”` : ''}`
              : `Confirme com clique ou Enter${request.number !== undefined ? ` · ou diga/digite “sim” (ou “confirmo ${request.number}”)` : ''}`}
          </span>
        </div>
      )}
    </div>
  );
});
