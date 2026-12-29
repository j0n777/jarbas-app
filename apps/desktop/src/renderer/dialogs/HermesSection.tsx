import { sanitize, sanitizeBlock } from '@jarbas/client';
import { type BridgeAvailability, type HermesProfiles, type HermesSessions } from '@jarbas/protocol';
import { type MouseEvent, useCallback, useEffect, useId, useRef, useState } from 'react';
import type { BridgeActions } from '../bridges/actions';
import { isUserActivation } from '../real-click';
import { BridgeProblem, ERROR_MAX, fail, PendingWait, ReplyBox, TextField, textFits, useBridgeWait } from './bridge-parts';

type Profile = HermesProfiles['profiles'][number];
type Session = HermesSessions['sessions'][number];

const LABEL_MAX = 80;
const NEW = 'nova';
const PREVIOUS = 'anterior';

const profileName = (p: Profile) => sanitize(p.label, LABEL_MAX) || p.name;
/** The name shown plus the id, unless the name already carries it. */
const profileWithId = (p: Profile) => (profileName(p) === p.name || profileName(p).endsWith(`(${p.name})`) ? profileName(p) : `${profileName(p)} (${p.name})`);
const sessionName = (s: Session) => `${sanitize(s.label, LABEL_MAX) || 'sem título'} (${s.id})`;

/**
 * The Hermes bridge: profile, session, the user's own text and the answer. "Enviar" is the confirmation (the user typed
 * the text and reads where it goes). The text, the answer and the names live in this component's memory only.
 */
export function HermesSection({ actions, onBusy, trustedOnly }: { actions: BridgeActions; onBusy(busy: boolean): void; trustedOnly: boolean }) {
  const ids = { profile: useId(), session: useId(), target: useId() };
  const [availability, setAvailability] = useState<BridgeAvailability | undefined>();
  const [profiles, setProfiles] = useState<Profile[] | undefined>();
  const [profile, setProfile] = useState('');
  const [sessions, setSessions] = useState<Session[]>([]);
  const [session, setSession] = useState(NEW);
  const [text, setText] = useState('');
  const [answer, setAnswer] = useState<{ reply: string; from: string; continued: boolean } | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [listError, setListError] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  const [offerNew, setOfferNew] = useState(false);
  /** This dialog's own question in flight (when it was sent). */
  const [sentAt, setSentAt] = useState<number | undefined>();
  /** Synchronous guard: a second activation before the re-render sends nothing. */
  const inFlight = useRef(false);
  const sessionsFor = useRef('');

  const { wait, keep, cancel: cancelWait, cancelled } = useBridgeWait(actions, 'hermes', inFlight, (state) =>
    setNotice(state === 'done' ? 'A pergunta anterior foi respondida. A resposta ficou na sessão do Hermes: use "Continuar a anterior".' : 'A pergunta anterior terminou sem resposta.'),
  );

  const load = useCallback(async () => {
    setListError(undefined);
    setAvailability(undefined);
    try {
      const { hermes } = await actions.state();
      setAvailability(hermes);
      if (!hermes.available) return;
      const list = await actions.profiles();
      setProfiles(list);
      setProfile((p) => (list.some((x) => x.name === p) ? p : (list[0]?.name ?? '')));
    } catch (e) {
      setListError(fail(e));
    }
  }, [actions]);
  useEffect(() => void load(), [load]);

  useEffect(() => {
    sessionsFor.current = profile;
    setSessions([]);
    setSession(NEW);
    setOfferNew(false);
    if (!profile) return;
    actions.sessions(profile).then(
      // an answer for a profile no longer picked is dropped
      (list) => sessionsFor.current === profile && setSessions((added) => [...added, ...list.filter((s) => !added.some((a) => a.id === s.id))]),
      (e) => sessionsFor.current === profile && setListError(fail(e)),
    );
  }, [actions, profile]);

  const asking = sentAt !== undefined;
  const waiting = asking || wait !== undefined;
  useEffect(() => onBusy(asking), [asking, onBusy]);

  const current = profiles?.find((p) => p.name === profile);
  const picked = sessions.find((s) => s.id === session);
  const where = session === NEW ? 'em uma conversa nova' : session === PREVIOUS ? 'na conversa anterior' : `na sessão ${picked ? sessionName(picked) : session}`;
  const canSend = current !== undefined && textFits(text) && !waiting;

  const send = async (e: MouseEvent) => {
    if (!current || !canSend || inFlight.current || !isUserActivation(e, trustedOnly)) return;
    inFlight.current = true;
    cancelled.current = false;
    const sent = { profile: current.name, session, from: profileName(current) };
    setSentAt(Date.now());
    setError(undefined);
    setNotice(undefined);
    setAnswer(undefined);
    setOfferNew(false);
    try {
      const r = await actions.ask(sent.profile, text, sent.session);
      setAnswer({ reply: sanitizeBlock(r.reply), from: sent.from, continued: r.continued });
      // the next question continues this conversation
      const next = r.sessionId;
      if (next !== undefined) setSessions((list) => (list.some((s) => s.id === next) ? list : [{ id: next, label: 'Sessão da última pergunta' }, ...list]));
      setSession(next ?? PREVIOUS);
      setText('');
    } catch (err) {
      // the typed text stays
      if (cancelled.current) setNotice('Pergunta cancelada.');
      else {
        setError(fail(err));
        setOfferNew(sent.session !== NEW);
      }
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

  const unavailable = availability !== undefined && !availability.available;
  return (
    <section className="jdlg-form" aria-label="Hermes">
      {availability === undefined && !listError && <p role="status">Verificando o Hermes…</p>}
      {(unavailable || listError) && (
        <BridgeProblem
          title={unavailable ? 'O Hermes não está pronto' : 'Não consegui falar com o Hermes'}
          cause={listError ?? sanitize(availability?.reason ?? 'o Hermes não está disponível neste computador', ERROR_MAX)}
          next="Confira se o Hermes está instalado e atualizado neste computador e clique em Verificar de novo. Se continuar, feche e abra o Jarbas."
          onRetry={() => void load()}
        />
      )}
      {availability?.available && !listError && profiles?.length === 0 && (
        <BridgeProblem title="Nenhum perfil do Hermes encontrado" next="Crie um perfil no Hermes e clique em Verificar de novo." onRetry={() => void load()} />
      )}
      {availability?.available && profiles !== undefined && profiles.length > 0 && (
        <>
          <div className="jdlg-field">
            <label htmlFor={ids.profile}>Perfil</label>
            <select id={ids.profile} value={profile} disabled={waiting} onChange={(e) => setProfile(e.target.value)}>
              {profiles.map((p) => (
                <option key={p.name} value={p.name}>
                  {profileName(p)}
                  {p.model ? ` · ${sanitize(p.model, LABEL_MAX)}` : ''}
                </option>
              ))}
            </select>
          </div>
          <div className="jdlg-field">
            <label htmlFor={ids.session}>Sessão</label>
            <select id={ids.session} value={session} disabled={waiting} onChange={(e) => setSession(e.target.value)}>
              <option value={NEW}>Conversa nova</option>
              <option value={PREVIOUS}>Continuar a anterior</option>
              {sessions.map((s) => (
                <option key={s.id} value={s.id}>
                  {sessionName(s)}
                </option>
              ))}
            </select>
          </div>
          <TextField label="Pergunta" value={text} readOnly={waiting} describedBy={ids.target} onChange={setText} />
          <p id={ids.target} className="jdlg-hint">
            Ao clicar em Enviar, o texto vai para o Hermes, perfil {current ? profileWithId(current) : profile}, {where}.
          </p>
        </>
      )}
      {waiting && <PendingWait message="Pergunta enviada ao Hermes; a resposta ainda não chegou." wait={wait} sentAt={sentAt} onCancel={() => void cancel()} />}
      {error && (
        <p className="jdlg-error" role="alert">
          {error}
        </p>
      )}
      {offerNew && (
        <div className="jdlg-buttons">
          <button
            type="button"
            className="jdlg-btn"
            onClick={() => {
              setSession(NEW);
              setOfferNew(false);
              setError(undefined);
            }}
          >
            Usar conversa nova
          </button>
        </div>
      )}
      {notice && (
        <p className="jdlg-hint" role="status">
          {notice}
        </p>
      )}
      {answer && (
        <ReplyBox label="Resposta do Hermes (texto de fora)" reply={answer.reply}>
          <span className="jdlg-hint">
            Perfil {answer.from}
            {answer.continued ? ', continuando a conversa' : ', conversa nova'}.
          </span>
        </ReplyBox>
      )}
      {availability?.available && profiles !== undefined && profiles.length > 0 && (
        <div className="jdlg-buttons">
          <button type="button" className="jdlg-btn primary" disabled={!canSend} onClick={(e) => void send(e)}>
            Enviar
          </button>
        </div>
      )}
      {availability?.available && availability.version !== undefined && <p className="jdlg-hint">Versão {sanitize(availability.version, 40)}</p>}
    </section>
  );
}
