import { sanitize } from '@jarbas/client';
import { type BackupState, RESTORE_WORD } from '@jarbas/protocol';
import { type MouseEvent, useEffect, useId, useRef, useState } from 'react';
import type { BackupActions } from '../backup/actions';
import { ASIDE_CONFIRM, ASIDE_DANGER, BACKUP_CODE_LABEL, NO_STATE, RESTORE_WARNING, activeSessionsLabel, asidesAreCurrent, backupStatus, countsLabel, lastFailed, wordMatches } from '../backup/model';
import { isRealClick } from '../real-click';
import type { UiState } from '../state/types';
import { Modal } from './Modal';
import './work.css';

/** A click main never answers with a new backup_state stops holding the dialog after this. */
const SETTLE_MS = 4_000;

export interface BackupDialogProps {
  state: UiState;
  actions: BackupActions;
  onClose(): void;
  /** Only browser-generated (trusted) clicks restore; tests turn it off (jsdom events are never trusted). */
  trustedOnly?: boolean;
}

/**
 * Backup (spec 3S-1 §3): "Fazer backup agora" (main opens the folder picker), the recordings checkbox, "Restaurar de uma
 * pasta…" → main validates and sends a pending plan → the counts, the typed word `restaurar` and a real click send
 * restore_confirm with the plan's id (the confirmation also says how many live sessions end); the daily toggle and its
 * folder; the aside folders of earlier restores: deleting them always takes two real clicks (the first arms the
 * confirmation; after a `rollback_incomplete` / interrupted restore they hold the user's current files: a hard warning,
 * and the second click sends confirm: true). The dialog shows only what backup_state says (never an optimistic value)
 * and is held while a click waits for main's answer. No path is ever typed here: folders come from the native picker.
 */
export function BackupDialog({ state, actions, onClose, trustedOnly = true }: BackupDialogProps) {
  const ids = { recordings: useId(), auto: useId(), word: useId() };
  const b = state.backup;
  const [recordings, setRecordings] = useState(false);
  const [word, setWord] = useState('');
  /**
   * The backup_state a click is waiting past (the Routines.tsx pattern). The dialog is held only while it is still the
   * one shown, so main's answer frees it in the very render that shows it (a passive effect runs later).
   */
  const [heldOn, setHeldOn] = useState<BackupState | undefined>();
  const heldRef = useRef<BackupState | undefined>(undefined);
  /** The first "Apagar cópias antigas" click only shows the confirmation (nothing is sent); the second sends. */
  const [armDelete, setArmDelete] = useState(false);
  const settle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const release = () => {
    clearTimeout(settle.current);
    heldRef.current = undefined;
    setHeldOn(undefined);
  };
  // a new backup_state is main's answer: the hold is over (a click taken on this very state still waits for its own)
  useEffect(() => {
    if (heldRef.current !== undefined && heldRef.current === b) return;
    release();
  }, [b]);
  useEffect(() => () => clearTimeout(settle.current), []);
  const pendingId = b?.pending?.id;
  useEffect(() => {
    setWord('');
  }, [pendingId]);
  const current = b !== undefined && asidesAreCurrent(b);
  const asides = b?.asides ?? 0;
  // the confirmation describes these asides: it goes away with them
  useEffect(() => {
    if (asides === 0) setArmDelete(false);
  }, [asides]);

  if (!b) {
    return (
      <Modal title="Backup" onClose={onClose}>
        <p className="jdlg-empty">{NO_STATE}</p>
        <div className="jdlg-buttons">
          <button type="button" className="jdlg-btn ghost" onClick={onClose} data-autofocus>
            Fechar
          </button>
        </div>
      </Modal>
    );
  }
  const busy = (heldOn !== undefined && heldOn === b) || b.busy !== undefined;
  const hold = () => {
    heldRef.current = b;
    setHeldOn(b);
    clearTimeout(settle.current);
    settle.current = setTimeout(release, SETTLE_MS);
  };
  const send = (fn: () => void) => {
    if (busy) return;
    hold();
    fn();
  };
  const confirm = (e: MouseEvent<HTMLButtonElement>) => {
    const p = b.pending;
    if (!p || !wordMatches(word) || !isRealClick(e, trustedOnly)) return;
    send(() => actions.restoreConfirm(p.id, RESTORE_WORD));
  };
  // deleting the asides is always two real clicks: the first arms the confirmation, the second sends — with
  // confirm: true after a rollback_incomplete / interrupted restore (they hold the current files)
  const deleteAsides = (e: MouseEvent<HTMLButtonElement>) => {
    if (busy || !isRealClick(e, trustedOnly)) return;
    setArmDelete(true);
  };
  const deleteConfirmed = (e: MouseEvent<HTMLButtonElement>) => {
    if (!armDelete || !isRealClick(e, trustedOnly)) return;
    send(() => (current ? actions.asideDelete(true) : actions.asideDelete()));
  };
  const auto = b.auto;
  const asidesText = `${b.asides} ${b.asides === 1 ? 'cópia antiga' : 'cópias antigas'} de antes de restaurar.`;

  return (
    <Modal title="Backup" onClose={onClose} busy={busy} className="jdlg-wide">
      <p className="jdlg-hint">Guarde uma cópia do Jarbas numa pasta. Senhas e chaves não entram.</p>
      <p className={lastFailed(b) ? 'jdlg-error' : 'jwk-status'} data-ui="backup-status">
        {backupStatus(b)}
      </p>
      {b.error !== undefined && (
        <div role="alert" className="jdlg-error">
          {BACKUP_CODE_LABEL[b.error]}
        </div>
      )}
      <div className="jdlg-field">
        <label className="jdlg-check" htmlFor={ids.recordings}>
          <input id={ids.recordings} type="checkbox" checked={recordings} disabled={busy} onChange={(e) => setRecordings(e.target.checked)} />
          Também guardar gravações da minha voz
        </label>
        <button type="button" className="jdlg-btn primary jwk-start" disabled={busy} data-autofocus onClick={() => send(() => actions.run(recordings))}>
          Fazer backup agora
        </button>
        <button type="button" className="jwk-link" disabled={busy || b.pending !== undefined} onClick={() => send(() => actions.restorePick())}>
          Restaurar de uma pasta…
        </button>
      </div>
      <details className="jdlg-more">
        <summary>O que vai na cópia</summary>
        <div className="jdlg-more-body">
          <ul className="jdlg-list">
            <li>Sessões, tarefas, memória, histórico e auditoria</li>
            <li>O modelo e as preferências da sua voz</li>
            <li>Rotinas e posição das janelas</li>
          </ul>
        </div>
      </details>
      {b.pending && (
        <div className="jdlg-risk" role="group" aria-label="Confirmar restauração">
          <p>⚠ {RESTORE_WARNING}</p>
          <p>{`Backup de ${new Date(b.pending.backupAt).toLocaleString('pt-BR')} (app ${b.pending.appVersion}) · ${countsLabel(b.pending.counts)}${b.pending.recordings ? ' · com gravações da palavra' : ''}`}</p>
          {(b.pending.activeSessions ?? 0) > 0 && <p data-ui="backup-active-sessions">{activeSessionsLabel(b.pending.activeSessions ?? 0)}</p>}
          <p className="jdlg-hint">{sanitize(b.pending.folder, 300)}</p>
          <label className="jdlg-label" htmlFor={ids.word}>
            Digite restaurar para confirmar
          </label>
          <input id={ids.word} value={word} autoComplete="off" spellCheck={false} disabled={busy} onChange={(e) => setWord(e.target.value)} />
          <div className="jdlg-buttons">
            <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={() => send(() => actions.restoreCancel())}>
              Cancelar restauração
            </button>
            <button type="button" className="jdlg-btn danger" disabled={busy || !wordMatches(word)} onClick={confirm}>
              Restaurar
            </button>
          </div>
          <span className="jdlg-hint">Restaurar só com clique do mouse: o Jarbas para, troca os dados e volta.</span>
        </div>
      )}
      <div className="jdlg-field">
        <label className="jdlg-check" htmlFor={ids.auto}>
          <input id={ids.auto} type="checkbox" checked={auto.enabled} disabled={busy} onChange={(e) => send(() => actions.autoSet(e.target.checked))} />
          Backup automático diário (mantém os 7 últimos)
        </label>
        <span className="jdlg-hint">
          {auto.folder !== undefined
            ? `pasta: ${sanitize(auto.folder, 300)}${auto.lastRunAt !== undefined ? ` · último: ${new Date(auto.lastRunAt).toLocaleString('pt-BR')}` : ''}`
            : 'nenhuma pasta escolhida ainda'}
        </span>
        <button type="button" className="jdlg-btn ghost jwk-start" disabled={busy} onClick={() => send(() => actions.autoFolder())}>
          {auto.folder !== undefined ? 'Trocar pasta…' : 'Escolher pasta…'}
        </button>
      </div>
      {b.asides > 0 && (
        <div className="jdlg-field">
          <span className="jdlg-hint">{current ? `${asidesText} Atenção: elas contêm os seus arquivos atuais.` : asidesText}</span>
          <details className="jdlg-more">
            <summary>Detalhes</summary>
            <div className="jdlg-more-body">
              <span className="jdlg-hint">São as pastas restore-aside, na pasta de dados e no perfil do Jarbas.</span>
            </div>
          </details>
          {armDelete ? (
            <div className="jdlg-risk" role="group" aria-label="Apagar cópias antigas">
              <p>⚠ {current ? ASIDE_DANGER : ASIDE_CONFIRM}</p>
              <div className="jdlg-buttons">
                <button type="button" className="jdlg-btn ghost" disabled={busy} data-autofocus onClick={() => setArmDelete(false)}>
                  Manter cópias antigas
                </button>
                <button type="button" className="jdlg-btn danger" disabled={busy} onClick={deleteConfirmed}>
                  {`Apagar mesmo assim (${b.asides})`}
                </button>
              </div>
              <span className="jdlg-hint">Apagar só com clique do mouse.</span>
            </div>
          ) : (
            <button type="button" className="jdlg-btn ghost jwk-start" disabled={busy} onClick={deleteAsides}>
              {`Apagar cópias antigas (${b.asides})`}
            </button>
          )}
        </div>
      )}
      <div className="jdlg-buttons">
        <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={onClose}>
          Fechar
        </button>
      </div>
    </Modal>
  );
}
