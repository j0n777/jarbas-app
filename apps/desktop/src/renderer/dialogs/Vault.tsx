import { sanitize } from '@jarbas/client';
import { type VaultSettings, type VaultSettingsPatch, VAULT_EXCLUDE_MAX } from '@jarbas/protocol';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { BrainActions } from '../brain/actions';
import { useBrainDestination } from '../brain/privacy';
import { errMsg } from '../rpc';
import type { UiAction, UiState } from '../state/types';
import type { VaultActions } from '../vault/actions';
import './mind.css';
import { Modal } from './Modal';

/** `destination`: where the active brain's conversation goes (see brainDestination). */
export const providerWarning = (destination: string): string =>
  `Notas lidas pelo Jarbas entram na conversa com o cérebro e vão para ${destination}. Deixe de fora as pastas que você não quer que ele leia.`;
const baseName = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
/** "há 3 min" from a timestamp; the daemon only gives the time of the last write. */
function ago(ts: number | null, now: number): string {
  if (ts === null) return 'ainda não gerado';
  const min = Math.max(0, Math.round((now - ts) / 60_000));
  if (min < 1) return 'há instantes';
  if (min < 60) return `há ${min} min`;
  const h = Math.round(min / 60);
  return h < 48 ? `há ${h} h` : `há ${Math.round(h / 24)} dias`;
}
export interface VaultDialogProps {
  state: Pick<UiState, 'vaultSettings' | 'vaultStatus'>;
  actions: VaultActions;
  dispatch(a: UiAction): void;
  onClose(): void;
  clock?: () => number;
  /** Kept for the tests' signature: nothing here needs a trusted click any more. */
  trustedOnly?: boolean;
  /** Reads the active brain for the provider warning; absent: the generic text. */
  brain?: Pick<BrainActions, 'settings' | 'routerSettings'>;
}

/**
 * Menu → Mente → Memória (aba Vault). The folder comes only from the native picker; until one is chosen only that choice is shown. Every text from the daemon is React text. Nothing here is a permission: the settings only shape what the Jarbas reads and keeps.
 */
export function VaultDialog({ state, actions, dispatch, onClose, clock = Date.now, brain }: VaultDialogProps) {
  const destination = useBrainDestination(brain);
  const s = state.vaultSettings;
  const status = state.vaultStatus;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [draft, setDraft] = useState('');
  const alive = useRef(true);
  const excludeId = useId();
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const load = useCallback(() => {
    actions.settings().then(
      (v) => alive.current && dispatch({ type: 'ui:vault_settings_loaded', settings: v }),
      (e: unknown) => alive.current && setError(errMsg(e)),
    );
    actions.status().then(
      (v) => alive.current && dispatch({ type: 'ui:vault_status_loaded', status: v }),
      () => {},
    );
  }, [actions, dispatch]);
  useEffect(load, [load]);

  /** One settings change; on failure the dialog keeps showing what the daemon holds (re-read). */
  const apply = (patch: VaultSettingsPatch) => {
    setBusy(true);
    setError(undefined);
    actions.set(patch).then(
      (v) => {
        if (!alive.current) return;
        setBusy(false);
        dispatch({ type: 'ui:vault_settings_loaded', settings: v });
      },
      (e: unknown) => {
        if (!alive.current) return;
        setBusy(false);
        setError(errMsg(e));
        load();
      },
    );
  };

  const choose = () => {
    if (busy) return;
    setError(undefined);
    actions.pickFolder().then(
      (folder) => {
        if (folder !== undefined && alive.current) apply({ folder });
      },
      (e: unknown) => alive.current && setError(errMsg(e)),
    );
  };
  const refresh = () => {
    setBusy(true);
    setError(undefined);
    actions.refreshMap().then(
      (v) => {
        if (!alive.current) return;
        setBusy(false);
        dispatch({ type: 'ui:vault_status_loaded', status: v });
      },
      (e: unknown) => {
        if (!alive.current) return;
        setBusy(false);
        setError(errMsg(e));
      },
    );
  };
  const addExclude = () => {
    const name = draft.trim();
    if (!s || name === '' || /[\\/]/.test(name) || s.exclude.some((e) => e.toLowerCase() === name.toLowerCase()) || s.exclude.length >= VAULT_EXCLUDE_MAX) return;
    setDraft('');
    apply({ exclude: [...s.exclude, name] });
  };
  const folderName = s?.folder ? sanitize(baseName(s.folder), 120) : undefined;
  const chosen = !!s?.folder;
  const missing = chosen && status?.state === 'pasta_ausente';
  return (
    <Modal title="Vault (Obsidian)" onClose={onClose} busy={busy} className="jdlg-wide">
      {!s ? (
        <p className="jdlg-empty">{error ? '' : 'Carregando…'}</p>
      ) : (
        <>
          <section aria-label="Pasta do vault" className="jdlg-field">
            {chosen ? (
              <div className="mind-row">
                <span>
                  <span className="jdlg-label">Pasta: </span>
                  <span className="jdlg-path" title={sanitize(s.folder!, 600)}>
                    {folderName}
                  </span>
                </span>
                <button type="button" className={`jdlg-btn${missing ? ' primary' : ''}`} disabled={busy} onClick={choose} data-autofocus>
                  Trocar pasta…
                </button>
              </div>
            ) : (
              <>
                <p>O Jarbas busca nas suas notas do Obsidian e guarda o que produz numa pasta própria. Comece escolhendo a pasta.</p>
                <div>
                  <button type="button" className="jdlg-btn primary" disabled={busy} onClick={choose} data-autofocus>
                    Escolher pasta…
                  </button>
                </div>
              </>
            )}
            {chosen && status && (
              <div aria-label="Situação do vault" role="group" className="jdlg-field">
                {missing ? (
                  <p className="jdlg-warning" role="note">
                    A pasta escolhida não existe mais. Escolha outra.
                  </p>
                ) : (
                  status.state === 'ok' && (
                    <>
                      <span className="mind-note">
                        {status.scanning ? 'Lendo as notas… ' : ''}
                        {status.notes === 1 ? '1 nota encontrada' : `${status.notes} notas encontradas`}
                        {status.truncated ? ' (parou no limite)' : ''}
                      </span>
                      <details className="mind-details">
                        <summary>Detalhes</summary>
                        <div className="mind-row">
                          <span className="mind-note">
                            Mapa (JARBAS.md): {ago(status.mapAt, clock())} · {status.mapChars} caracteres
                          </span>
                          <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={refresh}>
                            Atualizar mapa
                          </button>
                        </div>
                      </details>
                    </>
                  )
                )}
              </div>
            )}
            {chosen && status?.mapUserOwned && (
              <p className="jdlg-warning" role="note">
                <span aria-hidden="true">⚠ </span>
                <span>Já existe um JARBAS.md seu na pasta Jarbas do vault. O Jarbas não vai escrever nele; ele lê o seu texto como o mapa (até 6.000 caracteres).</span>
              </p>
            )}
          </section>

          {chosen && (
            <>
              <fieldset className="jdlg-field" disabled={busy}>
                <legend className="jdlg-label">O que o Jarbas pode ler</legend>
                <label className="jdlg-check">
                  <input type="radio" name="vault-scope" checked={s.scope === 'jarbas'} onChange={() => apply({ scope: 'jarbas' })} />
                  <span>Só a pasta Jarbas dentro do vault</span>
                </label>
                <label className="jdlg-check">
                  <input type="radio" name="vault-scope" checked={s.scope === 'vault'} onChange={() => apply({ scope: 'vault' })} />
                  <span>Vault inteiro, menos as pastas excluídas</span>
                </label>
                <span className="jdlg-hint">O Jarbas só cria notas novas na pasta Jarbas; nunca apaga nem reescreve uma nota sua.</span>
              </fieldset>

              <p className="jdlg-warning" role="note">
                <span aria-hidden="true">⚠ </span>
                <span>{providerWarning(destination)}</span>
              </p>

              <div className="jdlg-field">
                <label htmlFor={excludeId}>Pastas que o Jarbas não lê</label>
                <ul aria-label="Pastas excluídas" className="mind-list">
                  {s.exclude.map((name) => (
                    <li key={name} className="mind-row">
                      <span>{sanitize(name, 80)}</span>
                      <button type="button" className="jdlg-btn ghost" disabled={busy} aria-label={`Remover ${sanitize(name, 80)} da exclusão`} onClick={() => apply({ exclude: s.exclude.filter((x) => x !== name) })}>
                        Remover
                      </button>
                    </li>
                  ))}
                  {s.exclude.length === 0 && <li className="mind-note">Nenhuma.</li>}
                </ul>
                <div className="jdlg-row">
                  <input id={excludeId} value={draft} maxLength={80} placeholder="Nome da pasta, em qualquer nível" disabled={busy} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && addExclude()} />
                  <button type="button" className="jdlg-btn" disabled={busy || draft.trim() === '' || /[\\/]/.test(draft)} onClick={addExclude}>
                    Excluir pasta
                  </button>
                </div>
              </div>
            </>
          )}
        </>
      )}
      {error && (
        <p className="jdlg-error" role="alert">
          {sanitize(error, 300)}
        </p>
      )}
      <div className="jdlg-buttons">
        <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={onClose}>
          Fechar
        </button>
      </div>
    </Modal>
  );
}
