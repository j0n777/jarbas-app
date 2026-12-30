import type { AnswerDecision } from '@jarbas/protocol';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { visibleCommand } from '../dialogs/validate';
import { errMsg } from '../rpc';
import type { PermissionCardView as Card, RuleSuggestionView } from '../state/types';
import { RiskNote } from './ApprovalCard';
import { formatCountdown, type PermissionItem, type PermissionPhase } from './model';
import { useArmedConfirm } from './useArmedConfirm';

export const PERMISSION_OUTCOME_LABEL: Record<Exclude<PermissionPhase, 'pending'>, string> = {
  allow: 'liberado',
  deny: 'recusado',
  timeout: 'expirou (o prompt do terminal continua valendo)',
  cancelled: 'cancelado',
  expired: 'expirou',
};
/** The island's existing approval colours: allowed = green, refused = red, everything that lapsed = grey. */
const PHASE_CLASS: Record<Exclude<PermissionPhase, 'pending'>, string> = { allow: 'approved', deny: 'rejected', timeout: 'expired', cancelled: 'expired', expired: 'expired' };

/** One line of untrusted text with every control/invisible character shown as ⟨U+XXXX⟩. */
const lineOf = (text: string) => visibleCommand(text);

export interface PermissionCardViewProps {
  card: Card;
  phase: PermissionPhase;
  /** The session's display name (from the session list), when there is one. */
  sessionTitle?: string | undefined;
  /** The session's folder (sanitized). */
  sessionFolder?: string | undefined;
  now: number;
  clock: () => number;
  busy: boolean;
  error?: string | undefined;
  onDecide(decision: AnswerDecision): void;
  /** Changes whenever the list's layout may have changed: re-arms every button. */
  layoutEpoch: string;
  /** Only browser-generated (trusted) events can allow. Tests turn it off: jsdom events are never trusted. */
  trustedOnly: boolean;
  /** The session's preset, to name who is asking. */
  preset?: string | undefined;
}

/** The agent a card speaks for, by the session's preset. */
const agentName = (preset: string | undefined): string => (preset === 'codex' ? 'Codex' : preset === 'antigravity' ? 'Gemini (Antigravity)' : preset === 'opencode' ? 'OpenCode' : preset === 'claude' || preset === undefined ? 'Claude' : 'Agente');

/**
 * A Claude Code (or Codex) permission request. The command/input and the session's title are UNTRUSTED data from the session: React
 * text only, every invisible character made visible, one `│ ` line per line, a fixed label saying so. Every button that
 * lets something run follows the click-arming rules of useArmedConfirm when it has risk (and the two "Sempre" buttons, which
 * store a rule, always do); a request without risk lets "Permitir uma vez" through at once (click or Enter); "Recusar" is safe, so it is free (keyboard too). A request with risk
 * offers only "Permitir uma vez"/"Recusar": no "Sempre", and no voice or typed answer (the hint says so).
 */
export const PermissionCardView = memo(function PermissionCardView({
  card,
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
  preset,
}: PermissionCardViewProps) {
  const agent = agentName(preset);
  // The text box and the card's position belong to the first button; the other two share its "scrolled to the end" gate.
  // destructive, or not known to be harmless (careful): arming, scroll gate, no Enter
  const careful = card.risk === undefined && card.careful === true;
  const risky = card.risk !== undefined || careful;
  const once = useArmedConfirm({ layoutEpoch, clock, trustedOnly, busy, risky, onConfirm: () => onDecide('once') });
  // the two "Sempre" buttons store a rule that lets future commands run on their own: they keep the arming and the mouse-only click
  const exact = useArmedConfirm({ layoutEpoch, clock, trustedOnly, busy, onConfirm: () => !once.needsScroll && onDecide('always_exact') });
  const prefix = useArmedConfirm({ layoutEpoch, clock, trustedOnly, busy, onConfirm: () => !once.needsScroll && onDecide('always_prefix') });
  const pending = phase === 'pending';
  // never on a request with risk, never in the "Eu decido" style (the daemon refuses both as well)
  const learn = card.risk === undefined && card.style !== 'decide' ? card.learn : undefined;
  const lines = card.summary.split('\n');
  const title = sessionTitle ?? card.title;
  const hintId = `ji-hint-${card.id}`;
  const cls = pending ? 'is-pending' : `is-${PHASE_CLASS[phase]}`;
  const disabled = busy || once.needsScroll;
  return (
    <div ref={once.rootRef} className={`ji-approval ${cls}`} role="group" aria-label={`${agent} pede permissão`}>
      <div className="ji-approval-head">
        <span>
          {agent} pede permissão #{card.number}
        </span>
        {pending ? (
          <span className="ji-expiry">expira em {formatCountdown(card.expiresAt - now)}</span>
        ) : (
          <span className={`ji-outcome is-${PHASE_CLASS[phase]}`}>{PERMISSION_OUTCOME_LABEL[phase]}</span>
        )}
      </div>
      <div className="ji-approval-what">
        {card.tool}
        {title !== undefined && title !== '' && (
          <>
            {' · '}
            <b>{title}</b>
          </>
        )}
      </div>
      {sessionFolder !== undefined && sessionFolder !== '' && (
        <div className="ji-folder" title={sessionFolder}>
          pasta: <span>{sessionFolder}</span>
        </div>
      )}
      {card.risk && <RiskNote risk={card.risk} />}
      <div className="ji-untrusted">Comando vindo da sessão (não verificado)</div>
      <div ref={once.textRef} className="ji-code" aria-label="Texto exato" onScroll={once.onTextScroll}>
        {lines.map((line, i) => (
          <div key={i} className="ji-code-line">{`│ ${lineOf(line)}`}</div>
        ))}
      </div>
      {pending && once.needsScroll && <div className="ji-scroll-hint">role para ver tudo · {lines.length} linhas</div>}
      {pending && learn && <div className="ji-learn">“Sempre neste projeto” vale só para: {lineOf(learn.exact.label)}</div>}
      {error && pending && <div className="ji-error">Falhou: {error}</div>}
      {pending && (
        <div className="ji-approval-buttons">
          <button ref={once.buttonRef} type="button" className="ji-btn ji-yes" disabled={disabled} aria-describedby={hintId} {...once.buttonProps}>
            Permitir uma vez
          </button>
          {learn && (
            <button ref={exact.buttonRef} type="button" className="ji-btn ji-always" disabled={disabled} aria-describedby={hintId} {...exact.buttonProps}>
              Sempre neste projeto
            </button>
          )}
          {learn?.prefix && (
            <button ref={prefix.buttonRef} type="button" className="ji-btn ji-always" disabled={disabled} aria-describedby={hintId} {...prefix.buttonProps}>
              {`Sempre “${lineOf(learn.prefix.label)}”`}
            </button>
          )}
          <button type="button" className="ji-btn ji-no" disabled={busy} onClick={() => !busy && onDecide('deny')}>
            Recusar
          </button>
          <span id={hintId} className="ji-hint">
            {careful
              ? `Este pedido não é só leitura: clique com o mouse (sem Enter) ou digite “confirmo ${card.number}”`
              : risky
              ? 'Pedido destrutivo: só o clique do mouse confirma (nem voz, nem texto digitado, nem Enter)'
              : `Libere com clique ou Enter · ou diga/digite “sim” (ou “confirmo ${card.number}”)`}
          </span>
        </div>
      )}
    </div>
  );
});

export interface RuleSuggestionBarProps {
  suggestion: RuleSuggestionView;
  busy: boolean;
  error?: string | undefined;
  clock: () => number;
  layoutEpoch: string;
  trustedOnly: boolean;
  onAnswer(accept: boolean): void;
}

/** "You allowed X three times: leave it always allowed?" The text holds the command, so it is shown as untrusted text. */
export const RuleSuggestionBar = memo(function RuleSuggestionBar({ suggestion, busy, error, clock, layoutEpoch, trustedOnly, onAnswer }: RuleSuggestionBarProps) {
  const accept = useArmedConfirm({ layoutEpoch, clock, trustedOnly, busy, onConfirm: () => onAnswer(true) });
  return (
    <div ref={accept.rootRef} className="ji-suggest" role="group" aria-label="Sugestão de regra">
      <span>{lineOf(suggestion.text)}</span>
      {error && <div className="ji-error">Falhou: {error}</div>}
      <div className="ji-suggest-buttons">
        <button ref={accept.buttonRef} type="button" className="ji-btn ji-always" disabled={busy} {...accept.buttonProps}>
          Sempre neste projeto
        </button>
        <button type="button" className="ji-btn ji-no" disabled={busy} onClick={() => !busy && onAnswer(false)}>
          Agora não
        </button>
      </div>
    </div>
  );
});

export interface PermissionSectionProps {
  items: readonly PermissionItem[];
  suggestions: readonly RuleSuggestionView[];
  titleOf(sessionId: string): string | undefined;
  folderOf(sessionId: string): string | undefined;
  presetOf?: ((sessionId: string) => string | undefined) | undefined;
  now: number;
  clock: () => number;
  layoutEpoch: string;
  trustedOnly: boolean;
  answerCard?: ((requestId: string, decision: AnswerDecision) => Promise<unknown>) | undefined;
  answerSuggestion?: ((id: string, accept: boolean) => Promise<unknown>) | undefined;
}

/** The island's and the dock's block of Claude permission cards and rule offers, with their own in-flight/error state. */
export function PermissionSection({ items, suggestions, titleOf, folderOf, presetOf, now, clock, layoutEpoch, trustedOnly, answerCard, answerSuggestion }: PermissionSectionProps) {
  const [inflight, setInflight] = useState<ReadonlySet<string>>(() => new Set());
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  // forget what is no longer listed
  const listed = [...items.map((i) => i.card.id), ...suggestions.map((s) => `s:${s.id}`)].join('|');
  useEffect(() => {
    const live = new Set(listed === '' ? [] : listed.split('|'));
    setInflight((s) => ([...s].every((id) => live.has(id)) ? s : new Set([...s].filter((id) => live.has(id)))));
    setErrors((e) => (Object.keys(e).every((id) => live.has(id)) ? e : Object.fromEntries(Object.entries(e).filter(([id]) => live.has(id)))));
  }, [listed]);
  const run = useCallback((key: string, act: (() => Promise<unknown>) | undefined) => {
    if (!act) return;
    setInflight((s) => (s.has(key) ? s : new Set(s).add(key)));
    setErrors((e) => {
      if (!(key in e)) return e;
      const { [key]: _, ...rest } = e;
      return rest;
    });
    // On success the button stays disabled: the daemon's push removes the card with feedback.
    act().then(
      () => undefined,
      (e: unknown) => {
        if (!alive.current) return;
        setInflight((s) => {
          if (!s.has(key)) return s;
          const n = new Set(s);
          n.delete(key);
          return n;
        });
        setErrors((x) => ({ ...x, [key]: errMsg(e) }));
      },
    );
  }, []);
  return (
    <>
      {items.length > 0 && (
        <section className="ji-approvals" aria-label={items.some((it) => (presetOf?.(it.card.sessionId) ?? 'claude') !== 'claude') ? 'Pedidos de permissão das sessões' : 'Pedidos de permissão do Claude'}>
          {items.map((it) => (
            <PermissionCardView
              key={it.card.id}
              card={it.card}
              phase={it.phase}
              sessionTitle={titleOf(it.card.sessionId)}
              sessionFolder={folderOf(it.card.sessionId)}
              preset={presetOf?.(it.card.sessionId)}
              now={now}
              clock={clock}
              busy={inflight.has(it.card.id)}
              error={errors[it.card.id]}
              onDecide={(decision) => run(it.card.id, answerCard && (() => answerCard(it.card.id, decision)))}
              layoutEpoch={layoutEpoch}
              trustedOnly={trustedOnly}
            />
          ))}
        </section>
      )}
      {suggestions.length > 0 && (
        <section className="ji-approvals" aria-label="Sugestões de regra">
          {suggestions.map((s) => (
            <RuleSuggestionBar
              key={s.id}
              suggestion={s}
              busy={inflight.has(`s:${s.id}`)}
              error={errors[`s:${s.id}`]}
              clock={clock}
              layoutEpoch={layoutEpoch}
              trustedOnly={trustedOnly}
              onAnswer={(accept) => run(`s:${s.id}`, answerSuggestion && (() => answerSuggestion(s.id, accept)))}
            />
          ))}
        </section>
      )}
    </>
  );
}
