import { sanitize, sanitizeBlock } from '@jarbas/client';
import type { MuseStatusView } from '@jarbas/protocol';
import { type MouseEvent, useCallback, useEffect, useId, useRef, useState } from 'react';
import type { BridgeActions } from '../bridges/actions';
import { isUserActivation } from '../real-click';
import { BridgeProblem, ERROR_MAX, fail, PendingWait, ReplyBox, TextField, textFits, useBridgeWait } from './bridge-parts';

/** 'atual' asks for nothing special: the only choice that works with a muse-assistant that has no conversation option. */
type Conversation = 'atual' | 'nova' | 'anterior';

const loginText = (s: MuseStatusView): string =>
  s.loggedIn === true ? 'Conectado à sua conta.' : s.loggedIn === false ? 'Não conectado à sua conta.' : 'Não deu para saber se está conectado.';

/** The Muse bridge: experimental, through the muse-assistant the user installed and signed in to. Off until turned on here. */
export function MuseSection({ actions, onBusy, trustedOnly }: { actions: BridgeActions; onBusy(busy: boolean): void; trustedOnly: boolean }) {
  const ids = { conversation: useId() };
  const [status, setStatus] = useState<MuseStatusView | undefined>();
  const [checking, setChecking] = useState(true);
  const [text, setText] = useState('');
  const [conversation, setConversation] = useState<Conversation>('atual');
  /** The talk the last answer of this opening belongs to. */
  const [thread, setThread] = useState<string | undefined>();
  const [answer, setAnswer] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  const [sentAt, setSentAt] = useState<number | undefined>();
  const inFlight = useRef(false);
  /** "Configuração": open while something is missing, or once the user touched it in this opening. */
  const [openSetup, setOpenSetup] = useState<boolean>();
  const { wait, keep, cancel: cancelWait, cancelled } = useBridgeWait(actions, 'muse', inFlight, (state) =>
    setNotice(state === 'done' ? 'A pergunta anterior foi respondida, mas a resposta não veio para esta janela.' : 'A pergunta anterior terminou sem resposta.'),
  );

  const check = useCallback(async (run: () => Promise<MuseStatusView>) => {
    setChecking(true);
    setError(undefined);
    try {
      setStatus(await run());
    } catch (e) {
      setError(fail(e));
    } finally {
      setChecking(false);
    }
  }, []);
  useEffect(() => void check(actions.museStatus), [actions, check]);

  const asking = sentAt !== undefined;
  const waiting = asking || wait !== undefined;
  useEffect(() => onBusy(asking), [asking, onBusy]);

  const ready = status?.enabled === true && status.available && status.loggedIn !== false;
  const canSend = ready && !checking && textFits(text) && !waiting;

  const send = async (e: MouseEvent) => {
    if (!canSend || inFlight.current || !isUserActivation(e, trustedOnly)) return;
    inFlight.current = true;
    cancelled.current = false;
    const previous = conversation === 'anterior' ? thread : undefined;
    setSentAt(Date.now());
    setError(undefined);
    setNotice(undefined);
    setAnswer(undefined);
    try {
      const r = await actions.museAsk(text, previous !== undefined ? { thread: previous } : conversation === 'nova' ? { newThread: true } : {});
      setAnswer(sanitizeBlock(r.reply));
      setThread(r.thread);
      setConversation(r.thread !== undefined ? 'anterior' : 'atual');
      setText('');
    } catch (err) {
      // the typed text stays
      if (cancelled.current) setNotice('Pergunta cancelada; o Muse pode já ter recebido o texto.');
      else setError(fail(err));
    } finally {
      inFlight.current = false;
      keep(undefined);
      setSentAt(undefined);
    }
  };

  const cancel = async () => {
    setError(undefined);
    setError(await cancelWait());
  };

  const setupOpen = openSetup ?? !ready;
  const toggle = status && (
    <label className="jdlg-check">
      <input
        type="checkbox"
        role="switch"
        checked={status.enabled}
        disabled={checking || waiting}
        onChange={(e) => {
          setOpenSetup(true);
          void check(() => actions.museEnable(e.target.checked));
        }}
      />
      Ponte com o Muse ligada
    </label>
  );
  return (
    <section className="jdlg-form" aria-label="Muse">
      <p className="jdlg-warning">
        Ponte experimental, não oficial: usa o muse-assistant, um programa da comunidade que você instala e conecta. Pode parar de funcionar; confira se os termos do Muse permitem.
      </p>
      {checking && <p role="status">Verificando o muse-assistant…</p>}
      {!checking && status === undefined && (
        <BridgeProblem title="Não consegui verificar o Muse" cause={error} next="Clique em Verificar de novo. Se continuar, feche e abra o Jarbas." onRetry={() => void check(actions.museStatus)} />
      )}
      {!checking && status?.enabled && !ready && (
        <BridgeProblem
          title="O Muse não está pronto"
          cause={sanitize(status.reason ?? (status.available ? 'o muse-assistant não está conectado à sua conta' : 'o muse-assistant não foi encontrado ou não respondeu'), ERROR_MAX)}
          next={status.available ? 'Conecte o muse-assistant à sua conta e clique em Verificar de novo.' : 'Instale o muse-assistant, conecte-o à sua conta e clique em Verificar de novo.'}
          onRetry={() => void check(actions.museStatus)}
        />
      )}
      {status && (
        <details className="jdlg-more" open={setupOpen}>
          <summary
            onClick={(e) => {
              e.preventDefault();
              setOpenSetup(!setupOpen);
            }}
          >
            Configuração
          </summary>
          <div className="jdlg-more-body">
            {toggle}
            {!status.enabled && <p className="jdlg-hint">Desligada: ligue a ponte para verificar o programa e enviar.</p>}
            {ready && (
              <div className="mind-row">
                <span className="jdlg-hint">{`Programa encontrado. ${loginText(status)}`}</span>
                <button type="button" className="jdlg-btn" disabled={waiting || checking} onClick={() => void check(actions.museStatus)}>
                  Verificar de novo
                </button>
              </div>
            )}
          </div>
        </details>
      )}
      {ready && (
        <>
          <div className="jdlg-field">
            <label htmlFor={ids.conversation}>Conversa</label>
            <select id={ids.conversation} value={conversation} disabled={waiting} onChange={(e) => setConversation(e.target.value as Conversation)}>
              <option value="atual">Conversa atual do Muse</option>
              <option value="nova">Conversa nova</option>
              <option value="anterior" disabled={thread === undefined}>
                Continuar a desta janela
              </option>
            </select>
          </div>
          <TextField label="Pergunta" value={text} readOnly={waiting} onChange={setText} />
          <p className="jdlg-hint">Ao clicar em Enviar, o texto sai deste computador para o Muse.</p>
        </>
      )}
      {waiting && <PendingWait message="Pergunta enviada ao Muse; a resposta ainda não chegou." wait={wait} sentAt={sentAt} onCancel={() => void cancel()} />}
      {status && error && (
        <p className="jdlg-error" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="jdlg-hint" role="status">
          {notice}
        </p>
      )}
      {answer !== undefined && <ReplyBox label="Resposta do Muse (texto de fora)" reply={answer} />}
      {ready && (
        <div className="jdlg-buttons">
          <button type="button" className="jdlg-btn primary" disabled={!canSend} onClick={(e) => void send(e)}>
            Enviar
          </button>
        </div>
      )}
    </section>
  );
}
