import { type FormEvent, useEffect, useId, useState } from 'react';
import type { Rpc } from '../rpc';
import type { ProjectView, SessionView, UiAction } from '../state/types';
import { Modal } from './Modal';
import { errorText, refreshProjects } from './projects';
import { PRESETS, type PresetId, TITLE_MAX, daemonErrorPt, spawnRoot, validateInitialPrompt, validateTitle } from './validate';
import './work.css';

export interface NewSessionProps {
  /** Registered projects (from list_projects, display fields sanitized; `root` untouched). */
  projects: ProjectView[];
  /** Sessions in the store: a spawn that ended in `error` shows that session's last error. */
  sessions: Record<string, SessionView>;
  rpc: Rpc;
  dispatch(action: UiAction): void;
  onClose(): void;
  /** Canonical root of the project to preselect. */
  projectRoot?: string;
  /** Platform override for the cwd rule (tests); default: detected. */
  windows?: boolean;
}

const labelOf = (id: string) => PRESETS.find((p) => p.id === id)?.label ?? id;
/** Shown at once; the other types are one click away. */
const COMMON: readonly PresetId[] = ['claude', 'shell'];

/** The project of the last session created here, preselected next time. */
const LAST_PROJECT = 'jarbas.lastProject';
function lastProject(): string | undefined {
  try {
    return localStorage.getItem(LAST_PROJECT) ?? undefined;
  } catch {
    return undefined; // no storage: the first project
  }
}
function rememberProject(root: string): void {
  try {
    localStorage.setItem(LAST_PROJECT, root);
  } catch {
    /* a convenience only */
  }
}

/**
 * Nova sessão: project (registered only, chosen by its canonical `root`; the cwd follows the brain's rule in
 * `spawnRoot`; there is no path field), preset, an optional first request and, under "Mais opções", the title
 * and the isolated branch → `spawn_session`. The daemon does not say which presets it offers, so all of them are
 * listed and a refusal (or a session that fails at start, e.g. claude unavailable) is shown here in PT-BR.
 */
export function NewSessionDialog({ projects, sessions, rpc, dispatch, onClose, projectRoot, windows }: NewSessionProps) {
  /** The caller's project, else the last one used, else the first. */
  const preferred = () => [projectRoot, lastProject()].find((r) => r !== undefined && projects.some((p) => p.root === r)) ?? projects[0]?.root;
  const [root, setRoot] = useState<string>(() => preferred() ?? '');
  const [preset, setPreset] = useState<PresetId>('claude');
  const [title, setTitle] = useState<string | undefined>(undefined); // undefined: not edited, the default is shown
  const [prompt, setPrompt] = useState('');
  // "Ramo isolado": a git worktree of the project; offered only for a git project, off by default
  const [isolate, setIsolate] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [failedId, setFailedId] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const ids = { project: useId(), title: useId(), prompt: useId(), isolate: useId() };

  useEffect(() => {
    refreshProjects(rpc, dispatch).catch(() => {
      /* the list in the store is still usable */
    });
  }, [rpc, dispatch]);

  // Keep the selection valid when the list changes (e.g. the refresh above, or the caller's project shows up).
  useEffect(() => {
    if (projects.some((p) => p.root === root)) return;
    const want = preferred();
    if (want !== undefined) setRoot(want);
  }, [projects, root, projectRoot]);

  const project = projects.find((p) => p.root === root);
  const isGit = project?.git === true;
  const defaultTitle = project ? `${labelOf(preset)} · ${project.name}`.slice(0, TITLE_MAX) : labelOf(preset);
  const titleValue = title ?? defaultTitle;

  const failed = failedId ? sessions[failedId] : undefined;
  const failedText = failedId
    ? failed?.lastError
      ? `A sessão não iniciou: ${daemonErrorPt(failed.lastError)}`
      : 'A sessão não iniciou. Veja a janela dela para o motivo.'
    : undefined;
  const shownError = error ?? failedText;

  // the same check as at the click, while typing: the reason is under the field before it
  const promptProblem = validateInitialPrompt(preset, prompt);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setFailedId(undefined);
    if (!project) return setError('Escolha um projeto registrado.');
    const invalid = validateTitle(titleValue);
    if (invalid) return setError(invalid);
    if (promptProblem) return;
    setError(undefined);
    setBusy(true);
    const spec = {
      kind: 'pty' as const,
      preset,
      projectRoot: spawnRoot(project, windows),
      title: titleValue.trim(),
      ...(prompt.trim().length > 0 ? { initialPrompt: prompt } : {}),
      ...(isolate && isGit ? { isolate: true as const } : {}),
    };
    rpc.request({ type: 'spawn_session', spec, ...(title !== undefined ? { titleTyped: true as const } : {}) }).then(
      (r) => {
        const info = r as { id?: unknown; status?: unknown } | null;
        if (info && info.status === 'error' && typeof info.id === 'string') {
          setFailedId(info.id);
          setBusy(false);
          return;
        }
        rememberProject(project.root);
        onClose();
      },
      (err) => {
        setError(`Não foi possível criar a sessão: ${daemonErrorPt(errorText(err))}`);
        setBusy(false);
      },
    );
  };

  const presetOption = (p: (typeof PRESETS)[number]) => (
    <label key={p.id} className={`jdlg-preset${preset === p.id ? ' is-on' : ''}`}>
      <input
        type="radio"
        name="preset"
        value={p.id}
        checked={preset === p.id}
        onChange={() => {
          setPreset(p.id);
          setError(undefined);
        }}
      />
      <span className="jdlg-preset-name">{p.label}</span>
      <span className="jdlg-hint">{p.hint}</span>
    </label>
  );

  return (
    <Modal title="Nova sessão" onClose={onClose} busy={busy}>
      <form className="jdlg-form" onSubmit={submit} noValidate>
        {projects.length === 0 ? (
          <div className="jdlg-empty">
            <p>Nenhum projeto registrado. Registre uma pasta para criar sessões nela.</p>
            <button type="button" className="jdlg-btn" data-autofocus onClick={() => dispatch({ type: 'ui:open_dialog', kind: 'register_project' })}>
              Registrar projeto
            </button>
          </div>
        ) : (
          <div className="jdlg-field">
            <label htmlFor={ids.project}>Projeto</label>
            <select id={ids.project} value={root} disabled={busy} onChange={(e) => setRoot(e.target.value)} data-autofocus>
              {projects.map((p) => (
                <option key={p.root} value={p.root}>
                  {p.name} — {p.displayRoot}
                </option>
              ))}
            </select>
          </div>
        )}

        <fieldset className="jdlg-field jdlg-presets" disabled={busy}>
          <legend>Tipo</legend>
          {PRESETS.filter((p) => COMMON.includes(p.id)).map(presetOption)}
          <details className="jdlg-more jwk-others">
            <summary>Outros</summary>
            <div className="jdlg-more-body jdlg-presets">{PRESETS.filter((p) => !COMMON.includes(p.id)).map(presetOption)}</div>
          </details>
        </fieldset>

        <div className="jdlg-field">
          <label htmlFor={ids.prompt}>O que fazer? (opcional)</label>
          <textarea
            id={ids.prompt}
            rows={3}
            value={prompt}
            disabled={busy}
            spellCheck={false}
            aria-invalid={promptProblem !== undefined}
            onChange={(e) => {
              setPrompt(e.target.value);
              setError(undefined);
            }}
            onKeyDown={(e) => {
              // Claude Code takes one line: Enter creates the session
              if (preset !== 'claude' || e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
              e.preventDefault();
              e.currentTarget.form?.requestSubmit();
            }}
          />
          {promptProblem !== undefined ? (
            <span className="jdlg-error" role="alert">
              {promptProblem}
            </span>
          ) : (
            <span className="jdlg-hint">
              {preset === 'claude'
                ? 'Uma frase curta. Pode deixar vazio.'
                : preset === 'antigravity'
                  ? 'Entregue ao Gemini (Antigravity) ao abrir a sessão.'
                  : preset === 'opencode'
                    ? 'Entregue ao OpenCode ao abrir a sessão.'
                    : 'Digitado no terminal quando a sessão começar.'}
            </span>
          )}
        </div>

        <details className="jdlg-more">
          <summary>Mais opções</summary>
          <div className="jdlg-more-body">
            <div className="jdlg-field">
              <label htmlFor={ids.title}>Título</label>
              <input id={ids.title} value={titleValue} maxLength={TITLE_MAX * 2} disabled={busy} autoComplete="off" onChange={(e) => setTitle(e.target.value)} />
            </div>
            {isGit && (
              <div className="jdlg-field">
                <label className="jdlg-check" htmlFor={ids.isolate}>
                  <input id={ids.isolate} type="checkbox" checked={isolate} disabled={busy} onChange={(e) => setIsolate(e.target.checked)} /> Ramo isolado (worktree)
                </label>
                <span className="jdlg-hint">A sessão trabalha numa cópia própria do projeto, num ramo novo do git, sem mexer na sua pasta.</span>
              </div>
            )}
          </div>
        </details>

        {shownError && (
          <p className="jdlg-error" role="alert">
            {shownError}
          </p>
        )}

        <div className="jdlg-buttons">
          <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={onClose}>
            Cancelar
          </button>
          <button type="submit" className="jdlg-btn primary" disabled={busy || projects.length === 0}>
            Criar sessão
          </button>
        </div>
      </form>
    </Modal>
  );
}
