import { sanitize } from '@jarbas/client';
import { type MouseEvent, useEffect, useReducer, useSyncExternalStore } from 'react';
import type { RemoteUiMessage, RemoteView, TailscaleState } from '../../shared/remote-ipc';
import { isRealClick, isUserActivation } from '../real-click';
import type { RemotePrefs } from '../remote/prefs';
import { Modal } from './Modal';

export const TAILSCALE_TEXT: Record<TailscaleState, string> = {
  missing: 'Tailscale não instalado. Instale em tailscale.com neste computador e no celular, com a mesma conta.',
  stopped: 'Tailscale parado. Abra o Tailscale e clique em "Atualizar".',
  logged_out: 'Tailscale sem conta conectada. Entre na sua conta e clique em "Atualizar".',
  ready: 'Tailscale pronto.',
};
export const PUBLIC_NAME_WARNING = 'O nome deste computador no Tailscale passa a constar num registro público de certificados. Outra VPN ligada ao mesmo tempo pode entrar em conflito com o Tailscale.';
export const RISK_WARNING = 'Com isto ligado, quem estiver com o seu celular desbloqueado pode aprovar comandos que apagam ou alteram coisas neste computador, sem você ver a tela dele.';

const clock = (ms: number) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const date = (at: number) => new Date(at).toLocaleDateString('pt-BR');

/**
 * Menu → Capacidades → Celular: turning the phone access on and off, pairing and removing phones. Every action is the
 * user's own click here (main has no other path to them: not the voice, not the brain).
 */
export function RemoteDialog({ prefs, onClose, trustedOnly = true, now = Date.now }: { prefs: RemotePrefs; onClose(): void; trustedOnly?: boolean; now?: () => number }) {
  const s = useSyncExternalStore(prefs.subscribe, prefs.getState);
  const [, tick] = useReducer((n: number) => n + 1, 0);
  const counting = s?.pairing !== undefined;

  useEffect(() => {
    prefs.send({ type: 'remote_get' });
    // a QR no longer on screen is worth nothing: the pairing ends with the dialog
    return () => prefs.send({ type: 'remote_pair_cancel' });
  }, [prefs]);
  useEffect(() => {
    if (!counting) return;
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [counting]);

  /** A real first click only (never a script, never the second click of a double click). */
  const click = (msg: RemoteUiMessage) => (e: MouseEvent) => {
    if (isRealClick(e, trustedOnly)) prefs.send(msg);
  };

  return (
    <Modal title="Celular" onClose={onClose}>
      <p className="jdlg-hint">
        Acompanhe e comande o Jarbas pelo seu celular, na sua rede Tailscale (nada fica aberto para a internet).
        <br />
        O celular entra com a digital ou o rosto dele, e só entra se você permitir aqui.
        <br />
        O computador precisa estar ligado, com o Jarbas aberto.
      </p>
      {s ? <Body s={s} click={click} trustedOnly={trustedOnly} now={now} prefs={prefs} /> : <p className="jdlg-hint">Carregando…</p>}
      <div className="jdlg-buttons">
        <button type="button" className="jdlg-btn ghost" onClick={onClose} data-autofocus>
          Fechar
        </button>
      </div>
    </Modal>
  );
}

function Body({ s, click, trustedOnly, now, prefs }: { s: RemoteView; click(msg: RemoteUiMessage): (e: MouseEvent) => void; trustedOnly: boolean; now(): number; prefs: RemotePrefs }) {
  const ready = s.tailscale.state === 'ready';
  const p = s.pairing;
  return (
    <>
      {s.error !== undefined && (
        <p className="jdlg-error" role="alert">
          {s.error}
        </p>
      )}
      {s.status !== 'on' ? (
        <>
          <p className={`jdlg-hint${ready ? '' : ' is-warn'}`}>{TAILSCALE_TEXT[s.tailscale.state]}</p>
          {ready && !s.tailscale.https && <p className="jdlg-hint is-warn">O HTTPS precisa estar ligado no painel do Tailscale (DNS → HTTPS Certificates).</p>}
          <p className="jdlg-hint">
            "Ligar" roda este comando: <code>{s.command}</code>
          </p>
          <p className="jdlg-hint is-warn">{PUBLIC_NAME_WARNING}</p>
          {s.undo !== undefined && (
            <div className="jdlg-field jr-remote-part">
              <p className="jdlg-hint">
                O endereço ainda está publicado no Tailscale. Para desfazer: <code>{s.undo}</code>
              </p>
              <button type="button" className="jdlg-btn" onClick={click({ type: 'remote_unserve' })}>
                Desfazer no Tailscale
              </button>
            </div>
          )}
          <div className="jdlg-row">
            <button type="button" className="jdlg-btn primary" disabled={!ready || s.status === 'starting'} onClick={click({ type: 'remote_enable' })}>
              {s.status === 'starting' ? 'Ligando…' : 'Ligar'}
            </button>
            <button type="button" className="jdlg-btn" onClick={click({ type: 'remote_get' })}>
              Atualizar
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="jdlg-hint">
            Ligado em <b>{s.url}</b>
          </p>
          {!s.daemon && <p className="jdlg-hint is-warn">Sem conexão com o Jarbas no momento; o celular vê o computador como indisponível.</p>}
          {p?.step === 'qr' && (
            <div className="jdlg-field jr-remote-part">
              <p>Aponte a câmera do celular para o código.</p>
              <img src={p.qr} alt="Código QR para parear o celular" width={240} height={240} />
              <p className="jdlg-hint">expira em {clock(p.expiresAt - now())}</p>
              <button type="button" className="jdlg-btn" onClick={click({ type: 'remote_pair_cancel' })}>
                Cancelar
              </button>
            </div>
          )}
          {p?.step === 'confirm' && (
            <div className="jdlg-field" role="alert">
              <p>
                <b>{sanitize(p.name, 40)}</b> quer entrar. Confira se o celular mostra o número <b>{p.check}</b>.
              </p>
              <div className="jdlg-row">
                <button type="button" className="jdlg-btn primary" onClick={click({ type: 'remote_pair_decide', allow: true, check: p.check })}>
                  Permitir
                </button>
                <button type="button" className="jdlg-btn danger" onClick={click({ type: 'remote_pair_decide', allow: false, check: p.check })}>
                  Recusar
                </button>
              </div>
            </div>
          )}
          {!p && (
            <div className="jdlg-row">
              <button type="button" className="jdlg-btn primary" onClick={click({ type: 'remote_pair_start' })}>
                Parear um celular
              </button>
            </div>
          )}
          <label className="jdlg-check">
            <input
              type="checkbox"
              checked={s.risk}
              onChange={() => {}}
              onClick={(e) => {
                if (isUserActivation(e, trustedOnly)) prefs.send({ type: 'remote_risk_set', on: !s.risk });
              }}
            />
            Aprovar pedidos destrutivos pelo celular
          </label>
          <p className="jdlg-hint is-warn">{RISK_WARNING}</p>
          <div className="jdlg-row">
            <button type="button" className="jdlg-btn danger" onClick={click({ type: 'remote_disable' })}>
              Desligar acesso remoto
            </button>
          </div>
        </>
      )}
      {s.devices.length > 0 && (
        <div className="jdlg-field">
          <span className="jdlg-label">Celulares</span>
          <ul className="jdlg-list jr-phones">
            {s.devices.map((d) => (
              <li key={d.id}>
                <span>
                  {sanitize(d.name, 40)} · pareado em {date(d.createdAt)} · último uso {date(d.lastUsedAt)}
                </span>
                <button type="button" className="jdlg-btn" onClick={click({ type: 'remote_device_remove', id: d.id })} aria-label={`Remover ${sanitize(d.name, 40)}`}>
                  Remover
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}
