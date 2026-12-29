import { sanitize } from '@jarbas/client';
import { Project } from '@jarbas/protocol';
import { useEffect, useId, useState } from 'react';
import { cwdLabel } from '../external/model';
import type { Rpc } from '../rpc';
import type { ProjectView, UiAction } from '../state/types';
import { Modal } from './Modal';
import { errorText, refreshProjects } from './projects';
import { NAME_MAX, daemonErrorPt, defaultProjectName, validateProjectName } from './validate';
import './work.css';

export interface RegisterProjectProps {
  /** Registered projects: the dialog opens on their list; with none it opens on the form. */
  projects: ProjectView[];
  rpc: Rpc;
  dispatch(action: UiAction): void;
  onClose(): void;
}

/**
 * Projetos: the list of registered projects ("Nova sessão" and "Regras" per row) and, behind "Adicionar projeto" (or at
 * once when there is none), the form to register one: the folder comes only from the native picker in main (`pick-folder` → dialog.showOpenDialog),
 * there is no typed path; name (proposed from the folder) → `register_project`. The daemon's refusals (filesystem
 * root, Jarbas data directory, missing folder…) are shown in PT-BR.
 */
export function RegisterProjectDialog({ projects, rpc, dispatch, onClose }: RegisterProjectProps) {
  // undefined: not chosen yet, so the form shows while there is no project
  const [adding, setAdding] = useState<boolean>();
  useEffect(() => {
    refreshProjects(rpc, dispatch).catch(() => {
      /* the list in the store is still usable */
    });
  }, [rpc, dispatch]);
  const [folder, setFolder] = useState<string | undefined>();
  const [name, setName] = useState('');
  const [nameEdited, setNameEdited] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [done, setDone] = useState<Project | undefined>();
  const nameId = useId();

  const choose = () => {
    if (picking || busy) return;
    setPicking(true);
    rpc.pickFolder('project').then(
      (p) => {
        setPicking(false);
        if (p === undefined) return;
        setAdding(true);
        setFolder(p);
        setError(undefined);
        if (!nameEdited) setName(defaultProjectName(p));
      },
      (e) => {
        setPicking(false);
        setError(`Não foi possível abrir o seletor de pastas: ${errorText(e)}`);
      },
    );
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!folder) return setError('Escolha uma pasta.');
    const invalid = validateProjectName(name);
    if (invalid) return setError(invalid);
    setError(undefined);
    setBusy(true);
    rpc.request({ type: 'register_project', root: folder, name: name.trim() }).then(
      (r) => {
        setBusy(false);
        const p = Project.safeParse(r);
        if (!p.success) return setError('Resposta inesperada do Jarbas ao registrar o projeto.');
        setDone(p.data);
        refreshProjects(rpc, dispatch).catch(() => {});
      },
      (err) => {
        setBusy(false);
        setError(`Não foi possível registrar: ${daemonErrorPt(errorText(err))}`);
      },
    );
  };

  if (done) {
    return (
      <Modal key="done" title="Registrar projeto" onClose={onClose}>
        <p className="jdlg-ok" role="status">
          Projeto registrado: <b>{sanitize(done.name, NAME_MAX)}</b>
        </p>
        <code className="jdlg-path">{sanitize(done.displayRoot, 1024)}</code>
        <div className="jdlg-buttons">
          <button type="button" className="jdlg-btn ghost" onClick={onClose}>
            Fechar
          </button>
          <button type="button" className="jdlg-btn" onClick={() => dispatch({ type: 'ui:open_dialog', kind: 'project_rules', projectRoot: done.root })}>
            Regras do projeto
          </button>
          <button
            type="button"
            className="jdlg-btn primary"
            data-autofocus
            onClick={() => dispatch({ type: 'ui:open_dialog', kind: 'new_session', projectRoot: done.root })}
          >
            Nova sessão neste projeto
          </button>
        </div>
      </Modal>
    );
  }

  if (!(adding ?? projects.length === 0)) {
    return (
      <Modal key="list" title="Projetos" onClose={onClose}>
        <ul className="jwk-projects" aria-label="Projetos">
          {projects.map((p) => (
            <li key={p.root} className="jdlg-card jwk-project">
              <div className="jwk-project-text">
                <b>{p.name}</b>
                <span className="jdlg-hint" title={p.displayRoot}>
                  {cwdLabel(p.displayRoot)}
                </span>
              </div>
              <button type="button" className="jdlg-btn" aria-label={`Nova sessão em ${p.name}`} onClick={() => dispatch({ type: 'ui:open_dialog', kind: 'new_session', projectRoot: p.root })}>
                Nova sessão
              </button>
              <button type="button" className="jdlg-btn ghost" aria-label={`Regras de ${p.name}`} onClick={() => dispatch({ type: 'ui:open_dialog', kind: 'project_rules', projectRoot: p.root })}>
                Regras
              </button>
            </li>
          ))}
        </ul>
        <div className="jdlg-buttons">
          <button type="button" className="jdlg-btn ghost" onClick={onClose}>
            Fechar
          </button>
          <button type="button" className="jdlg-btn primary" data-autofocus onClick={() => setAdding(true)}>
            Adicionar projeto
          </button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal key="form" title="Registrar projeto" onClose={onClose} busy={busy || picking}>
      <form className="jdlg-form" onSubmit={submit} noValidate>
        <div className="jdlg-field">
          <span className="jdlg-label">Pasta</span>
          <div className="jdlg-row">
            <button type="button" className={`jdlg-btn${folder ? '' : ' primary'}`} data-autofocus disabled={busy || picking} onClick={choose}>
              {picking ? 'Escolhendo…' : 'Escolher pasta…'}
            </button>
            {folder ? <code className="jdlg-path">{sanitize(folder, 1024)}</code> : <span className="jdlg-hint">nenhuma pasta escolhida</span>}
          </div>
        </div>
        {folder !== undefined && (
          <div className="jdlg-field">
            <label htmlFor={nameId}>Nome</label>
            <input
              id={nameId}
              value={name}
              maxLength={NAME_MAX * 2}
              disabled={busy}
              autoComplete="off"
              onChange={(e) => {
                setName(e.target.value);
                setNameEdited(true);
              }}
            />
          </div>
        )}
        {error && (
          <p className="jdlg-error" role="alert">
            {error}
          </p>
        )}
        <div className="jdlg-buttons">
          {projects.length > 0 && (
            <button type="button" className="jdlg-btn ghost jwk-back" disabled={busy} onClick={() => setAdding(false)}>
              ← Voltar
            </button>
          )}
          <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={onClose}>
            Cancelar
          </button>
          {folder !== undefined && (
            <button type="submit" className="jdlg-btn primary" disabled={busy || picking}>
              Registrar
            </button>
          )}
        </div>
      </form>
    </Modal>
  );
}
