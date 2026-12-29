import { sanitize } from '@jarbas/client';
import { SOUL_MAX } from '@jarbas/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { MemoryActions } from '../memory/actions';
import '../memory/memory.css';
import { errMsg } from '../rpc';
import type { DialogKind } from '../state/types';
import './mind.css';
import { Modal } from './Modal';
import { DialogTabsContext, useDialogTabs } from './tabs';

export interface SoulDialogProps {
  actions: Pick<MemoryActions, 'getSoul' | 'setSoul'>;
  onClose(): void;
}

/** "Alma do Jarbas" (spec 3M §1.2): style and tone, editable only here; it never changes the security rules. */
export function SoulDialog({ actions, onClose }: SoulDialogProps) {
  const [text, setText] = useState('');
  /** 'failed': the stored Alma is unknown, so nothing may be saved over it (an empty box would erase it). */
  const [load, setLoad] = useState<'loading' | 'loaded' | 'failed'>('loading');
  const loaded = load === 'loaded';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [saved, setSaved] = useState(false);
  /** What the daemon holds: "Salvar" and the question on the way out only exist when the box differs from it. */
  const [stored, setStored] = useState('');
  /** Esc / Fechar ('close') or another tab, with unsaved text waiting for "Descartar". */
  const [leaving, setLeaving] = useState<'close' | DialogKind>();
  const tabs = useDialogTabs();
  const keepEditing = useRef<HTMLButtonElement>(null);
  const dirty = load === 'loaded' && text !== stored;
  useEffect(() => {
    if (leaving !== undefined) keepEditing.current?.focus();
  }, [leaving]);
  useEffect(() => {
    if (!dirty) setLeaving(undefined);
  }, [dirty]);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const reload = useCallback(() => {
    setLoad('loading');
    setError(undefined);
    actions.getSoul().then(
      (t) => {
        if (!alive.current) return;
        setText(t);
        setStored(t);
        setLoad('loaded');
      },
      (e: unknown) => {
        if (!alive.current) return;
        setError(errMsg(e));
        setLoad('failed');
      },
    );
  }, [actions]);
  useEffect(reload, [reload]);

  const save = () => {
    if (!loaded || busy) return;
    setBusy(true);
    setError(undefined);
    actions.setSoul(text).then(
      (t) => {
        if (!alive.current) return;
        setBusy(false);
        setText(t);
        setStored(t);
        setSaved(true);
      },
      (e: unknown) => {
        if (!alive.current) return;
        setBusy(false);
        setError(errMsg(e));
      },
    );
  };

  // a second Esc while the question is open means "Continuar editando", the safe answer
  const requestClose = () => {
    if (!dirty) return onClose();
    setLeaving(leaving === undefined ? 'close' : undefined);
  };
  // the other tabs of the window close this one: they ask the same question
  const guardedTabs = tabs && { ...tabs, onSelect: (kind: DialogKind) => (dirty ? setLeaving(kind) : tabs.onSelect(kind)) };

  return (
    <DialogTabsContext.Provider value={guardedTabs}>
      <Modal title="Alma do Jarbas" onClose={requestClose} busy={busy}>
        <p className="mind-note">Como o Jarbas fala com você. Não muda as regras de segurança. Vale na próxima conversa.</p>
        <div className="mind-soul">
          <textarea
            data-autofocus
            aria-label="Alma do Jarbas"
            placeholder={load === 'loading' ? 'Carregando…' : load === 'loaded' ? 'Ex.: me chame de chefe; respostas curtas e diretas.' : ''}
            value={text}
            disabled={!loaded}
            readOnly={busy}
            maxLength={SOUL_MAX}
            onChange={(e) => {
              setText(e.target.value);
              setSaved(false);
            }}
          />
          <div className="mind-row">
            <span className="mind-count">
              {text.length}/{SOUL_MAX}
            </span>
            {load === 'loading' && (
              <span className="mind-note" role="status">
                Carregando…
              </span>
            )}
            {saved && (
              <span className="jm-saved" role="status">
                salvo
              </span>
            )}
          </div>
        </div>
        {error && (
          <div className="jm-error" role="alert">
            {sanitize(error, 300)}
            {load === 'failed' && (
              <>
                {' '}
                <button type="button" className="jdlg-btn" onClick={reload}>
                  Tentar de novo
                </button>
              </>
            )}
          </div>
        )}
        {leaving !== undefined && (
          <div className="jdlg-confirm" role="group" aria-label="Descartar as alterações?">
            <p>Descartar o texto que você não salvou?</p>
            <div className="jdlg-buttons">
              <button ref={keepEditing} type="button" className="jdlg-btn ghost" onClick={() => setLeaving(undefined)}>
                Continuar editando
              </button>
              <button type="button" className="jdlg-btn" onClick={() => (leaving === 'close' ? onClose() : tabs?.onSelect(leaving))}>
                Descartar
              </button>
            </div>
          </div>
        )}
        <div className="jdlg-buttons">
          <button type="button" className="jdlg-btn ghost" onClick={requestClose}>
            Fechar
          </button>
          <button type="button" className="jdlg-btn primary" disabled={busy || !dirty || text.length > SOUL_MAX} onClick={save}>
            Salvar
          </button>
        </div>
      </Modal>
    </DialogTabsContext.Provider>
  );
}
