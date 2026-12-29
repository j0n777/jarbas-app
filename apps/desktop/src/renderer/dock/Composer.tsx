import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { errMsg } from '../rpc';

/** The protocol's `brain_say.text` limit. */
export const MAX_SAY = 20_000;
/** The field never holds more than this (a huge paste is cut here; over MAX_SAY it cannot be sent anyway). */
export const MAX_DRAFT = 2 * MAX_SAY;
/** The counter appears when the text gets this close to the limit. */
const COUNTER_FROM = MAX_SAY - 2000;

export interface ComposerProps {
  /** Draft text (owned by the Dock, so collapsing the panel keeps it). */
  value: string;
  onChange(value: string): void;
  /** Enter / Enviar. */
  onSubmit(): void;
  sending: boolean;
  /** Shown briefly after a successful send. */
  sent: boolean;
  /** Send error or validation message. */
  error?: string;
  /** `new_conversation`: closing turn and a new conversation (the history stays). */
  onNewConversation(): Promise<unknown>;
  /** `brain_stop`. */
  onStop(): Promise<unknown>;
  /** True while the brain is working (only then is there a "Parar"). */
  thinking: boolean;
}

const fmt = (n: number) => n.toLocaleString('pt-BR');

/**
 * Text field to talk to Jarbas: Enter sends (raw text, as typed), Shift+Enter is a new line. The Dock owns the draft
 * and the send (so the user line is recorded even if the panel closes meanwhile); this is the view plus the inline
 * "Nova conversa" confirmation and "Parar".
 */
export const Composer = forwardRef<HTMLTextAreaElement, ComposerProps>(function Composer(
  { value, onChange, onSubmit, sending, sent, error, onNewConversation, onStop, thinking },
  ref,
) {
  const [askNew, setAskNew] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | undefined>();
  const alive = useRef(true);
  const input = useRef<HTMLTextAreaElement>(null);
  useImperativeHandle(ref, () => input.current as HTMLTextAreaElement, []);
  const wasSending = useRef(sending);

  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );
  // A disabled field loses focus: give it back once the send is over, so the user can keep typing.
  useEffect(() => {
    if (wasSending.current && !sending) input.current?.focus();
    wasSending.current = sending;
  }, [sending]);

  const act = (fn: () => Promise<unknown>, after?: () => void) => {
    setBusy(true);
    setActionError(undefined);
    fn().then(
      () => {
        if (!alive.current) return;
        setBusy(false);
        after?.();
      },
      (e: unknown) => {
        if (!alive.current) return;
        setBusy(false);
        setActionError(`Falhou: ${errMsg(e)}`);
      },
    );
  };

  const shownError = error ?? actionError;

  return (
    <div className="jd-composer">
      <div className="jd-input-row">
        <textarea
          ref={input}
          className="jd-input"
          rows={2}
          value={value}
          disabled={sending}
          maxLength={MAX_DRAFT}
          placeholder="Fale com o Jarbas… (Enter envia · Shift+Enter nova linha)"
          aria-label="Mensagem para o Jarbas"
          onChange={(e) => onChange(e.target.value.slice(0, MAX_DRAFT))}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            onSubmit();
          }}
        />
        <button type="button" className="jd-send" disabled={sending || value.trim().length === 0} onClick={onSubmit}>
          Enviar
        </button>
      </div>
      <div className="jd-bar">
        <span className="jd-state" role="status">
          {sending ? 'Enviando…' : sent && !shownError ? 'Enviado' : ''}
        </span>
        {value.length > COUNTER_FROM && (
          <span className={value.length > MAX_SAY ? 'jd-count jd-over' : 'jd-count'}>
            {fmt(value.length)} / {fmt(MAX_SAY)}
          </span>
        )}
        {shownError && <span className="jd-error">{shownError}</span>}
        <span className="jd-spacer" />
        {askNew ? (
          <span className="jd-confirm">
            <span>Encerrar esta conversa? O Jarbas guarda um resumo e começa outra.</span>
            <button type="button" className="jd-btn jd-danger" disabled={busy} onClick={() => act(onNewConversation, () => setAskNew(false))}>
              Começar nova conversa
            </button>
            <button type="button" className="jd-btn" disabled={busy} onClick={() => setAskNew(false)}>
              Cancelar
            </button>
          </span>
        ) : (
          <button type="button" className="jd-btn" disabled={busy} onClick={() => setAskNew(true)}>
            Nova conversa
          </button>
        )}
        {thinking && (
          <button type="button" className="jd-btn" disabled={busy} title="Parar o que o Jarbas está fazendo" onClick={() => act(onStop)}>
            Parar
          </button>
        )}
      </div>
    </div>
  );
});
