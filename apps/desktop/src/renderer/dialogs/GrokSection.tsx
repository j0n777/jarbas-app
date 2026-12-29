import { sanitize, sanitizeBlock } from '@jarbas/client';
import { BRIDGE_TEXT_MAX, BRAIN_API_KEY_MAX, GROK_URL_MAX, type GrokReplyView, type GrokSettingsPatch, type GrokStatusView } from '@jarbas/protocol';
import { type MouseEvent, useCallback, useEffect, useId, useRef, useState } from 'react';
import type { BridgeActions } from '../bridges/actions';
import { isRealClick, isUserActivation } from '../real-click';
import { BridgeProblem, fail, ReplyBox, TextField, textFits } from './bridge-parts';

/** The key rule of the protocol (printable ASCII, no spaces): a value it refuses never leaves this page. */
const KEY_RE = /^[\x21-\x7e]+$/;
const STATE_TEXT: Record<GrokReplyView['status'], string> = { waiting: 'sem resposta ainda', answered: 'respondida', expired: 'expirada' };

const returnPath = ({ callback }: GrokStatusView): string => {
  if (callback.listening) return `Retorno: escutando na porta ${callback.port}.`;
  if (callback.port !== undefined && callback.hasPublicBase) return `Retorno: montado na porta ${callback.port}, mas sem escutar (a ponte precisa estar ligada).`;
  return 'Retorno: não montado; a resposta fica só no chat do Grok Bot.';
};

/**
 * The Grok Bot bridge (its routine's webhook). The address and the key are write-only here: only the host and "chave
 * cadastrada" come back. An accepted send means a run started, not that it finished.
 */
export function GrokSection({ actions, onBusy, trustedOnly }: { actions: BridgeActions; onBusy(busy: boolean): void; trustedOnly: boolean }) {
  const ids = { url: useId(), urlHint: useId(), key: useId(), port: useId(), base: useId() };
  const [status, setStatus] = useState<GrokStatusView | undefined>();
  const [url, setUrl] = useState('');
  const [port, setPort] = useState('');
  const [base, setBase] = useState('');
  const [hasTypedKey, setHasTypedKey] = useState(false);
  /** Uncontrolled: the key never enters React state nor a DOM attribute. */
  const keyRef = useRef<HTMLInputElement>(null);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [replies, setReplies] = useState<GrokReplyView[]>([]);
  const [shown, setShown] = useState<{ sentAt: number; text: string } | undefined>();
  /** "Configuração": open while something is missing, or once the user touched it in this opening. */
  const [openSetup, setOpenSetup] = useState<boolean>();
  const [confirmRemove, setConfirmRemove] = useState(false);

  const load = useCallback(async () => {
    try {
      setStatus(await actions.grokStatus());
    } catch (e) {
      setError(fail(e));
    }
  }, [actions]);
  const loadReplies = useCallback(async () => {
    try {
      setReplies(await actions.grokReplies());
    } catch {
      /* the list is extra: the status already says when the bridge is unavailable */
    }
  }, [actions]);

  useEffect(() => {
    const off = actions.onGrokReply((r) => setReplies((list) => (list.some((x) => x.requestId === r.requestId) ? list.map((x) => (x.requestId === r.requestId ? r : x)) : [...list, r])));
    void load();
    void loadReplies();
    return off;
  }, [actions, load, loadReplies]);
  useEffect(() => onBusy(sending), [sending, onBusy]);

  const save = async (run: () => Promise<GrokStatusView>, done: string): Promise<boolean> => {
    if (saving) return false;
    setSaving(true);
    setOpenSetup(true);
    setError(undefined);
    setNotice(undefined);
    try {
      setStatus(await run());
      setNotice(done);
      return true;
    } catch (e) {
      setError(fail(e));
      // a refused change may still have saved part of itself (a busy return port)
      await load();
      return false;
    } finally {
      setSaving(false);
    }
  };
  const patch = (p: GrokSettingsPatch, done: string) => save(() => actions.grokSet(p), done);

  const saveUrl = async () => {
    const value = url.trim();
    if (value.length > GROK_URL_MAX) return setError('Endereço longo demais.');
    const hadKey = status?.hasKey === true;
    if (await patch({ webhookUrl: value }, hadKey ? 'Endereço salvo.' : 'Endereço salvo. Agora cadastre a chave.')) setUrl('');
  };
  const saveKey = async () => {
    const value = keyRef.current?.value.trim() ?? '';
    if (value.length > BRAIN_API_KEY_MAX || !KEY_RE.test(value)) return setError('Chave inválida: cole a chave sem espaços nem quebras de linha.');
    if (await save(() => actions.grokSetKey(value), 'Chave cadastrada.')) {
      if (keyRef.current) keyRef.current.value = '';
      setHasTypedKey(false);
    }
  };
  const saveReturn = async () => {
    const n = Number(port.trim());
    const address = base.trim();
    if (!/^\d+$/.test(port.trim()) || n < 1024 || n > 65535) return setError('Porta inválida: use um número de 1024 a 65535.');
    if (address === '' || address.length > GROK_URL_MAX) return setError('Informe o endereço https público do retorno.');
    if (await patch({ callbackPort: n, callbackBase: address }, 'Retorno salvo.')) {
      setPort('');
      setBase('');
    }
  };

  const ready = status?.enabled === true && status.configured && status.hasKey;
  const canSend = ready && textFits(text) && !sending;
  const send = async (e: MouseEvent) => {
    if (!canSend || inFlight.current || !isUserActivation(e, trustedOnly)) return;
    inFlight.current = true;
    setSending(true);
    setError(undefined);
    setNotice(undefined);
    try {
      const r = await actions.grokSend(text);
      setText('');
      setNotice(
        `O Grok Bot aceitou o envio: a execução começou, o que não quer dizer que terminou. ${r.callback ? 'Se a rotina mandar a resposta de volta, ela aparece em "Respostas".' : 'A resposta aparece no chat do Grok Bot.'}`,
      );
      await loadReplies();
    } catch (err) {
      setError(fail(err));
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  };

  const read = async (r: GrokReplyView) => {
    setError(undefined);
    try {
      setShown({ sentAt: r.sentAt, text: sanitizeBlock(await actions.grokRead(r.requestId)) });
    } catch (e) {
      setError(fail(e));
    }
  };

  const at = (ms: number) => new Date(ms).toLocaleTimeString('pt-BR');
  const busy = saving || sending;
  const missing = !status ? '' : !status.configured ? 'Falta o endereço da rotina: salve-o em Configuração.' : !status.hasKey ? 'Falta a chave da rotina: salve-a em Configuração.' : 'Falta ligar a ponte em Configuração.';
  /** Removing a write-only key has no way back: a second real click confirms it. */
  const removeKey = (e: MouseEvent) => {
    if (!confirmRemove) return setConfirmRemove(true);
    if (!isRealClick(e, trustedOnly)) return;
    setConfirmRemove(false);
    void save(() => actions.grokSetKey(''), 'Chave removida.');
  };
  return (
    <section className="jdlg-form" aria-label="Grok Bot">
      {status === undefined && !error && <p role="status">Verificando a ponte…</p>}
      {status === undefined && error && (
        <BridgeProblem
          title="Não consegui verificar o Grok Bot"
          cause={error}
          next="Clique em Verificar de novo. Se continuar, feche e abra o Jarbas."
          onRetry={() => {
            setError(undefined);
            void load();
          }}
        />
      )}
      {status && (
        <>
          {ready ? (
            <>
              <TextField label="Mensagem" value={text} readOnly={sending} onChange={setText} />
              <p className="jdlg-hint">{`Ao clicar em Enviar, o texto (até ${BRIDGE_TEXT_MAX} caracteres) sai deste computador para ${sanitize(status.host ?? '', 253)}.`}</p>
            </>
          ) : (
            <p className="jdlg-warning">{missing}</p>
          )}
          <details className="jdlg-more" open={openSetup ?? !ready}>
            <summary
              onClick={(e) => {
                e.preventDefault();
                setOpenSetup(!(openSetup ?? !ready));
              }}
            >
              Configuração
            </summary>
            <div className="jdlg-more-body">
              <label className="jdlg-check">
                <input type="checkbox" role="switch" checked={status.enabled} disabled={busy} onChange={(e) => void patch({ enabled: e.target.checked }, e.target.checked ? 'Ponte ligada.' : 'Ponte desligada.')} />
                Ponte com o Grok Bot ligada
              </label>
              <div className="jdlg-field">
                <label htmlFor={ids.url}>Endereço da rotina</label>
                <p className="jdlg-hint">{status.configured ? `Cadastrado no servidor ${sanitize(status.host ?? '', 253)}.` : 'Nenhum endereço cadastrado.'}</p>
                <div className="jdlg-row">
                  <input id={ids.url} type="url" autoComplete="off" spellCheck={false} value={url} aria-describedby={ids.urlHint} onChange={(e) => setUrl(e.target.value)} />
                  <button type="button" className="jdlg-btn" disabled={busy || url.trim() === ''} onClick={() => void saveUrl()}>
                    Salvar endereço
                  </button>
                </div>
                <span id={ids.urlHint} className={status.hasKey && url.trim() !== '' ? 'jdlg-hint is-warn' : 'jdlg-hint'}>
                  Trocar o endereço apaga a chave cadastrada.
                </span>
              </div>
              <div className="jdlg-field">
                <label htmlFor={ids.key}>Chave da rotina</label>
                <p className="jdlg-hint">{status.hasKey ? 'Chave cadastrada.' : status.configured ? 'Nenhuma chave cadastrada.' : 'Salve o endereço antes da chave.'}</p>
                <div className="jdlg-row">
                  <input id={ids.key} ref={keyRef} type="password" autoComplete="off" spellCheck={false} disabled={!status.configured} onChange={(e) => setHasTypedKey(e.target.value.trim() !== '')} />
                  <button type="button" className="jdlg-btn" disabled={busy || !status.configured || !hasTypedKey} onClick={() => void saveKey()}>
                    Salvar chave
                  </button>
                  {status.hasKey && (
                    <button type="button" className="jdlg-btn danger mind-apart" disabled={busy} onClick={removeKey} onBlur={() => setConfirmRemove(false)}>
                      {confirmRemove ? 'Confirmar: apagar' : 'Remover chave'}
                    </button>
                  )}
                </div>
              </div>
              <details className="mind-details">
                <summary>Avançado: retorno da resposta (opcional)</summary>
                <div className="jdlg-form">
                  <p className="jdlg-hint">
                    Precisa de um endereço https público seu (um túnel) apontando para uma porta deste computador, e a instrução da rotina precisa mandar o Grok Bot enviar a resposta para o endereço de retorno. O
                    Jarbas não cria o túnel.
                  </p>
                  <p className="jdlg-hint">{returnPath(status)}</p>
                  <div className="jdlg-field">
                    <label htmlFor={ids.port}>Porta neste computador</label>
                    <input id={ids.port} inputMode="numeric" autoComplete="off" value={port} onChange={(e) => setPort(e.target.value)} />
                  </div>
                  <div className="jdlg-field">
                    <label htmlFor={ids.base}>Endereço https público</label>
                    <input id={ids.base} type="url" autoComplete="off" spellCheck={false} value={base} onChange={(e) => setBase(e.target.value)} />
                  </div>
                  <div className="jdlg-buttons">
                    {(status.callback.port !== undefined || status.callback.hasPublicBase) && (
                      <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={() => void patch({ callbackPort: null, callbackBase: null }, 'Retorno desmontado.')}>
                        Desmontar retorno
                      </button>
                    )}
                    <button type="button" className="jdlg-btn" disabled={busy || port.trim() === '' || base.trim() === ''} onClick={() => void saveReturn()}>
                      Salvar retorno
                    </button>
                  </div>
                </div>
              </details>
            </div>
          </details>
        </>
      )}
      {sending && (
        <p className="jdlg-pending" role="status">
          Enviando ao Grok Bot…
        </p>
      )}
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
      {replies.length > 0 && (
        <div className="jdlg-field">
          <span className="jdlg-label">Respostas</span>
          <ul className="jdlg-commands" aria-label="Respostas">
            {[...replies].reverse().map((r) => (
              <li key={r.requestId}>
                <code>
                  Envio das {at(r.sentAt)}: {STATE_TEXT[r.status]}
                  {r.status === 'answered' && r.chars !== undefined ? ` (${r.chars} caracteres)` : ''}
                </code>
                {r.status === 'answered' && (
                  <button type="button" className="jdlg-btn" onClick={() => void read(r)}>
                    Ver resposta
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {shown && (
        <ReplyBox label="Resposta do Grok Bot (texto de fora)" reply={shown.text}>
          <span className="jdlg-hint">Do envio das {at(shown.sentAt)}.</span>
        </ReplyBox>
      )}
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
