import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { formatDay } from '../memory/model';
import type { ConversationItem } from '../state/types';
import { InlineText } from './inline-format';
import { END_REASON_LABEL, OPEN_BRAIN_LABEL, brainErrorHint, hintParts } from './model';

function Hint({ text }: { text: string }) {
  return (
    <>
      {hintParts(text).map((p, i) => (p.code ? <code key={i}>{p.text}</code> : <span key={i}>{p.text}</span>))}
    </>
  );
}

type UserItem = Extract<ConversationItem, { kind: 'user' }>;

/** A typed line that was rejected and can be sent again as it is (a spoken one keeps its own origin: never resent as typed). */
const isResendable = (i: ConversationItem): i is UserItem => i.kind === 'user' && i.failed === true && i.origin === undefined && i.local !== true;

/** Consecutive resendable failed lines (two or more) fold into one group; everything else stays as it is. */
type Row = { kind: 'item'; item: ConversationItem } | { kind: 'failed'; items: UserItem[] };
export function groupRows(items: readonly ConversationItem[]): Row[] {
  const rows: Row[] = [];
  let run: UserItem[] = [];
  const flush = () => {
    if (run.length >= 2) rows.push({ kind: 'failed', items: run });
    else for (const i of run) rows.push({ kind: 'item', item: i });
    run = [];
  };
  for (const it of items) {
    if (isResendable(it)) run.push(it);
    else {
      flush();
      rows.push({ kind: 'item', item: it });
    }
  }
  flush();
  return rows;
}

function FailedGroup({ items, onResend }: { items: UserItem[]; onResend?(items: UserItem[]): void }) {
  return (
    <div className="jd-failed-group" role="group" aria-label={`${items.length} mensagens não enviadas`}>
      <div className="jd-failed-head">
        <span>{`${items.length} mensagens não enviadas`}</span>
        {onResend && (
          <button type="button" className="jd-btn" onClick={() => onResend(items)}>
            Reenviar
          </button>
        )}
      </div>
      {items.map((i) => (
        <div key={i.id} className="jd-msg me jd-failed">
          {i.text}
        </div>
      ))}
    </div>
  );
}

function Item({ item, onOpenBrain }: { item: ConversationItem; onOpenBrain?(): void }) {
  switch (item.kind) {
    case 'user': {
      // A spoken line (Plan 3B) is the same bubble with a small mic glyph.
      const glyph =
        item.origin === 'voice' ? (
          <span className="jd-origin-voice" data-origin="voice" role="img" aria-label="dito por voz" title="dito por voz">
            🎙
          </span>
        ) : null;
      return item.failed ? (
        <div className="jd-msg me jd-failed">
          {glyph}
          {item.text}
          <span className="jd-failed-tag">não enviado</span>
        </div>
      ) : (
        <div className="jd-msg me">
          {glyph}
          {item.text}
        </div>
      );
    }
    case 'jarbas':
      return item.partial ? (
        <div className="jd-msg jb jd-partial" title="parcial">
          <InlineText text={item.text} />
        </div>
      ) : (
        <div className="jd-msg jb">
          <InlineText text={item.text} />
        </div>
      );
    case 'tool-note':
      return <div className="jd-tool">{`↳ ${item.text}`}</div>;
    case 'system':
      return <div className="jd-sys">{item.text}</div>;
    case 'error': {
      const h = brainErrorHint(item.text);
      return (
        <div className="jd-err" role="alert">
          <div className="jd-err-msg">{h.message}</div>
          <div className="jd-err-hint">
            <Hint text={h.hint} />
          </div>
          {h.action === 'open_brain' && onOpenBrain && (
            <button type="button" className="jd-btn" onClick={onOpenBrain}>
              {OPEN_BRAIN_LABEL}
            </button>
          )}
        </div>
      );
    }
    case 'divider':
      return (
        // The separator is its own empty element: a separator's children are presentational, so the summary (an
        // interactive <details>) sits next to it, not inside it.
        <div className="jd-divider">
          <hr className="jd-divider-line" aria-label={`Conversa encerrada em ${formatDay(item.at)}`} />
          <details className="jd-divider-summary">
            <summary>{`conversa encerrada · ${formatDay(item.at)} · ${END_REASON_LABEL[item.reason ?? 'manual']}`}</summary>
            <div className={item.text ? 'jd-summary-text' : 'jd-summary-text jd-muted'}>{item.text ? <InlineText text={item.text} /> : 'sem resumo'}</div>
          </details>
        </div>
      );
    default:
      return null;
  }
}

/** The one notice pinned at the top of the chat while sends fail for a configuration reason: what is wrong and the way to fix it. */
function PinnedNotice({ detail, onOpenBrain }: { detail: string; onOpenBrain?(): void }) {
  const h = brainErrorHint(detail);
  return (
    <div className="jd-err jd-pinned" role="alert" data-ui="send-block">
      <div className="jd-err-msg">{`Mensagem não enviada: ${h.message}`}</div>
      <div className="jd-err-hint">
        <Hint text={h.hint} />
      </div>
      {onOpenBrain && (
        <button type="button" className="jd-btn" onClick={onOpenBrain}>
          {OPEN_BRAIN_LABEL}
        </button>
      )}
    </div>
  );
}

/** Within this distance of the bottom, new items keep the list scrolled to the end. */
const STICK_PX = 40;
/** Within this distance of the top, older messages are loaded. */
const TOP_PX = 24;
/** How long after an older page arrived the log stays unannounced. */
const QUIET_MS = 500;

export interface ConversationPanelProps {
  items: readonly ConversationItem[];
  /** Older stored messages exist. */
  hasMore: boolean;
  loadingOlder: boolean;
  onReachTop(): void;
  error?: string;
  /** Opens the Cérebro dialog (the "Abrir Cérebro" action of an error). */
  onOpenBrain?(): void;
  /** The pinned notice: a send failed for a configuration reason (the daemon's fixed text). */
  sendBlock?: string;
  /** Sends the failed typed lines again, in order. */
  onResend?(items: { text: string }[]): void;
}

/**
 * The conversation history (stored messages from the daemon plus the live items). New items scroll it to the end only
 * when the user was near the bottom; reaching the top (or "carregar anteriores") loads older messages, keeping the
 * view where it was. Every text is React text.
 */
export function ConversationPanel({ items, hasMore, loadingOlder, onReachTop, error, onOpenBrain, sendBlock, onResend }: ConversationPanelProps) {
  const list = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const prevHeight = useRef(0);
  const firstId = items.length > 0 ? items[0]!.id : 0;
  const lastId = items.length > 0 ? items[items.length - 1]!.id : 0;
  const prevFirst = useRef(firstId);
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    if (firstId !== prevFirst.current && !atBottom.current) el.scrollTop += el.scrollHeight - prevHeight.current;
    else if (atBottom.current) el.scrollTop = el.scrollHeight;
    prevFirst.current = firstId;
    prevHeight.current = el.scrollHeight;
  }, [firstId, lastId]);
  // A live log would read every older page aloud as it is prepended: it is off while one loads and arrives.
  const [quiet, setQuiet] = useState(false);
  useEffect(() => {
    if (loadingOlder) return setQuiet(true);
    const t = setTimeout(() => setQuiet(false), QUIET_MS);
    return () => clearTimeout(t);
  }, [loadingOlder]);
  const onScroll = () => {
    const el = list.current;
    if (!el) return;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_PX;
    prevHeight.current = el.scrollHeight;
    if (el.scrollTop <= TOP_PX && hasMore && !loadingOlder) onReachTop();
  };
  return (
    <div className="jd-list" ref={list} onScroll={onScroll} role="log" aria-label="Histórico da conversa" aria-live={loadingOlder || quiet ? 'off' : 'polite'}>
      {hasMore && (
        <div className="jd-older">
          {loadingOlder ? (
            'carregando mensagens anteriores…'
          ) : (
            <button type="button" className="jd-btn" onClick={onReachTop}>
              carregar anteriores
            </button>
          )}
        </div>
      )}
      {sendBlock !== undefined && <PinnedNotice detail={sendBlock} {...(onOpenBrain ? { onOpenBrain } : {})} />}
      {error && <div className="jd-error">{error}</div>}
      {items.length === 0 && <div className="jd-sys">Nenhuma conversa ainda. Escreva abaixo para falar com o Jarbas.</div>}
      {groupRows(items).map((row) =>
        row.kind === 'failed' ? <FailedGroup key={`f${row.items[0]!.id}`} items={row.items} {...(onResend ? { onResend } : {})} /> : <Item key={row.item.id} item={row.item} {...(onOpenBrain ? { onOpenBrain } : {})} />,
      )}
    </div>
  );
}
