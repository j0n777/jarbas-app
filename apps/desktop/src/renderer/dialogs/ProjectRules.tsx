import type { PermissionStyle } from '@jarbas/protocol';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { STYLE_AUTONOMY_NOTE, STYLE_OPTIONS, isPermissionStyle } from '../permission/style';
import type { Rpc } from '../rpc';
import type { DialogKind, ProjectView } from '../state/types';
import { Modal } from './Modal';
import { errorText } from './projects';
import { DialogTabsContext, useDialogTabs } from './tabs';
import { COMMANDS_MAX, COMMAND_MAX, LEARNED_KIND_LABEL, LEARNED_ORIGIN_LABEL, RULES_WARNING, commandRisk, formatRuleDate, validateCommand, visibleCommand } from './validate';
import './work.css';

export interface ProjectRulesProps {
  projects: ProjectView[];
  rpc: Rpc;
  onClose(): void;
  /** Canonical root of the project to preselect. */
  projectRoot?: string;
}

const LearnedRow = z.object({ id: z.string().max(64), kind: z.string().max(32), value: z.string().max(COMMAND_MAX), createdAt: z.number(), origin: z.string().max(32) }).passthrough();
type LearnedRow = z.infer<typeof LearnedRow>;
// rules written before the learned ones existed come without `learned`
const Rules = z.object({ allowCommands: z.array(z.string().max(COMMAND_MAX)).max(COMMANDS_MAX), learned: z.array(LearnedRow).max(200).default([]) }).passthrough();

/**
 * Regras do projeto: the commands the permission gate lets through without asking (`get_rules` / `set_rules`), each
 * shown exactly (monospace; invisible characters made visible) and removable, with the fixed warning about test
 * runners/builds.
 */
export function ProjectRulesDialog({ projects, rpc, onClose, projectRoot }: ProjectRulesProps) {
  const [root, setRoot] = useState<string>(() => (projectRoot && projects.some((p) => p.root === projectRoot) ? projectRoot : (projects[0]?.root ?? '')));
  const [commands, setCommands] = useState<string[] | undefined>();
  /** What Jarbas learned from the permission cards: removed one by one, at once (not part of the manual list's Salvar). */
  const [learned, setLearned] = useState<LearnedRow[]>([]);
  const [removing, setRemoving] = useState<ReadonlySet<string>>(() => new Set());
  /** The usage style as the daemon holds it (absent until read; a failed read hides the selector). */
  const [style, setStyle] = useState<PermissionStyle | undefined>();
  const [styleBusy, setStyleBusy] = useState(false);
  const [styleSaved, setStyleSaved] = useState(false);
  /** The list as last loaded/saved, to know whether there are unsaved changes. */
  const [loaded, setLoaded] = useState<string[] | undefined>();
  /** A project switch waiting for "descartar" because of unsaved changes. */
  const [pendingRoot, setPendingRoot] = useState<string | undefined>();
  /** Esc / Cancelar ('close') or another tab, with unsaved changes waiting for "descartar". */
  const [leaving, setLeaving] = useState<'close' | DialogKind>();
  const tabs = useDialogTabs();
  const keepEditingRef = useRef<HTMLButtonElement>(null);
  const [riskOk, setRiskOk] = useState(false);
  /** Index of the command just removed: the focus goes to the Remover now at that index, the previous one or the add field. */
  const [removedAt, setRemovedAt] = useState<number | undefined>();
  const listRef = useRef<HTMLUListElement>(null);
  const addRef = useRef<HTMLInputElement>(null);
  const [loadError, setLoadError] = useState<string | undefined>();
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const ids = { project: useId(), add: useId(), list: useId() };

  useEffect(() => {
    if (!root) return;
    let live = true;
    setCommands(undefined);
    setLearned([]);
    setLoaded(undefined);
    setPendingRoot(undefined);
    setLoadError(undefined);
    setError(undefined);
    setDraft('');
    setRiskOk(false);
    rpc.request({ type: 'get_rules', projectRoot: root }).then(
      (r) => {
        if (!live) return;
        const p = Rules.safeParse(r);
        if (p.success) {
          setCommands(p.data.allowCommands);
          setLoaded(p.data.allowCommands);
          setLearned(p.data.learned);
        }
        else setLoadError('Não foi possível ler as regras: resposta inesperada do Jarbas.');
      },
      (e) => live && setLoadError(`Não foi possível ler as regras: ${errorText(e)}`),
    );
    return () => {
      live = false;
    };
  }, [root, rpc]);

  useEffect(() => {
    let live = true;
    rpc.request({ type: 'get_permission_style' }).then(
      (r) => live && isPermissionStyle(r) && setStyle(r),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [rpc]);

  const changeStyle = (next: PermissionStyle) => {
    if (styleBusy || next === style) return;
    const before = style;
    setStyle(next);
    setStyleBusy(true);
    setStyleSaved(false);
    setError(undefined);
    // the style only: whatever it is, the autonomy level is not touched here
    rpc.request({ type: 'set_permission_style', style: next }).then(
      () => {
        setStyleBusy(false);
        setStyleSaved(true);
      },
      (e) => {
        setStyleBusy(false);
        setStyle(before);
        setError(`Não foi possível mudar o estilo: ${errorText(e)}`);
      },
    );
  };

  const removeLearned = (row: LearnedRow) => {
    if (removing.has(row.id)) return;
    setRemoving((s) => new Set(s).add(row.id));
    setError(undefined);
    rpc.request({ type: 'remove_learned_rule', projectRoot: root, ruleId: row.id }).then(
      () => {
        setRemoving((s) => new Set([...s].filter((id) => id !== row.id)));
        setLearned((l) => l.filter((x) => x.id !== row.id));
      },
      (e) => {
        setRemoving((s) => new Set([...s].filter((id) => id !== row.id)));
        setError(`Não foi possível remover a regra: ${errorText(e)}`);
      },
    );
  };

  const risk = draft.trim().length > 0 ? commandRisk(draft) : undefined;
  // a command typed and not yet added counts as a change: it is never lost without a question
  const dirty = commands !== undefined && loaded !== undefined && (draft.trim().length > 0 || JSON.stringify(commands) !== JSON.stringify(loaded));

  /** The list with the typed command in it, or undefined when it is refused (the reason is shown). */
  const add = (): string[] | undefined => {
    if (!commands) return;
    const invalid = validateCommand(draft, commands);
    if (invalid) return void setError(invalid);
    if (risk && !riskOk) return void setError('Marque “Liberar mesmo assim” para liberar este comando.');
    setError(undefined);
    const next = [...commands, draft.trim()];
    setCommands(next);
    setDraft('');
    setRiskOk(false);
    return next;
  };
  const remove = (i: number) => {
    setCommands((cs) => cs?.filter((_, j) => j !== i));
    setRemovedAt(i);
  };
  useLayoutEffect(() => {
    if (removedAt === undefined) return;
    setRemovedAt(undefined);
    const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>('.jdlg-remove') ?? [];
    (buttons[removedAt] ?? buttons[removedAt - 1] ?? addRef.current)?.focus();
  }, [removedAt]);

  const chooseProject = (next: string) => {
    if (next === root) return;
    if (dirty) {
      setLeaving(undefined);
      setPendingRoot(next);
    } else setRoot(next);
  };

  // Esc and Cancelar close at once unless there are unsaved changes: then they ask first (a second Esc while the
  // question is open means "continuar editando", the safe answer).
  const requestClose = () => {
    if (!dirty) return onClose();
    if (leaving !== undefined) return setLeaving(undefined);
    setPendingRoot(undefined);
    setLeaving('close');
  };
  // the other tab of the window closes this dialog too: it asks the same question
  const guardedTabs = tabs && {
    ...tabs,
    onSelect: (kind: DialogKind) => {
      if (!dirty) return tabs.onSelect(kind);
      setPendingRoot(undefined);
      setLeaving(kind);
    },
  };
  useEffect(() => {
    if (leaving !== undefined) keepEditingRef.current?.focus();
  }, [leaving]);
  // the question goes away with the changes it is about (a project switch discards them, a reload replaces them)
  useEffect(() => {
    if (!dirty) setLeaving(undefined);
  }, [dirty]);

  const save = () => {
    if (!commands || busy) return;
    // a command still in the field goes in first, by the same checks as "Adicionar"
    const list = draft.trim().length > 0 ? add() : commands;
    if (!list) return;
    setBusy(true);
    setError(undefined);
    rpc.request({ type: 'set_rules', projectRoot: root, allowCommands: list }).then(
      () => {
        setLoaded(list);
        onClose();
      },
      (e) => {
        setBusy(false);
        setError(`Não foi possível salvar: ${errorText(e)}`);
      },
    );
  };

  const shownError = loadError ?? error;

  return (
    <DialogTabsContext.Provider value={guardedTabs}>
      <Modal title="Regras do projeto" onClose={requestClose} busy={busy} className="jdlg-wide">
        {projects.length === 0 ? (
          <p className="jdlg-empty">Nenhum projeto registrado.</p>
        ) : (
          <>
            <div className="jdlg-field">
              <label htmlFor={ids.project}>Projeto</label>
              <select id={ids.project} value={root} disabled={busy} onChange={(e) => chooseProject(e.target.value)} data-autofocus>
                {projects.map((p) => (
                  <option key={p.root} value={p.root}>
                    {p.name} — {p.displayRoot}
                  </option>
                ))}
              </select>
            </div>
            {pendingRoot !== undefined && (
              <div className="jdlg-confirm" role="group" aria-label="Alterações não salvas">
                <p>Há alterações não salvas nas regras deste projeto. Trocar de projeto descarta essas alterações.</p>
                <div className="jdlg-buttons">
                  <button type="button" className="jdlg-btn ghost" data-autofocus onClick={() => setPendingRoot(undefined)}>
                    Continuar editando
                  </button>
                  <button type="button" className="jdlg-btn" onClick={() => setRoot(pendingRoot)}>
                    Descartar e trocar
                  </button>
                </div>
              </div>
            )}
            {leaving !== undefined && (
              <div className="jdlg-confirm" role="group" aria-label="Descartar as alterações?">
                <p>Descartar as alterações?</p>
                <div className="jdlg-buttons">
                  <button ref={keepEditingRef} type="button" className="jdlg-btn ghost" onClick={() => setLeaving(undefined)}>
                    Continuar editando
                  </button>
                  <button type="button" className="jdlg-btn" onClick={() => (leaving === 'close' ? onClose() : tabs?.onSelect(leaving))}>
                    Descartar
                  </button>
                </div>
              </div>
            )}
            <div className="jdlg-field">
              <span className="jdlg-label" id={ids.list}>
                Comandos liberados
              </span>
              <span className="jdlg-hint">Cada um libera exatamente esse comando, ou ele seguido de espaço e argumentos, sem perguntar.</span>
              {commands === undefined && !loadError && <span className="jdlg-hint">carregando…</span>}
              <ul ref={listRef} className="jdlg-commands" aria-label="Comandos liberados">
                {(commands ?? []).map((c, i) => (
                  <li key={`${i}:${c}`}>
                    <code>{visibleCommand(c)}</code>
                    <button type="button" className="jdlg-remove" disabled={busy} aria-label={`Remover ${visibleCommand(c)}`} onClick={() => remove(i)}>
                      Remover
                    </button>
                  </li>
                ))}
              </ul>
              {commands?.length === 0 && <span className="jdlg-hint">Nenhum comando liberado: tudo que não for leitura pede confirmação.</span>}
            </div>
            <div className="jdlg-field">
              <label htmlFor={ids.add}>Novo comando</label>
              <div className="jdlg-row">
                <input
                  ref={addRef}
                  id={ids.add}
                  className="jdlg-mono"
                  value={draft}
                  maxLength={COMMAND_MAX * 2}
                  disabled={busy || commands === undefined}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="ex.: pnpm test"
                  onChange={(e) => {
                    setDraft(e.target.value);
                    setRiskOk(false);
                    setError(undefined);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      add();
                    }
                  }}
                />
                <button type="button" className="jdlg-btn" disabled={busy || commands === undefined} onClick={() => add()}>
                  Adicionar
                </button>
              </div>
              <p className="jdlg-warning" role="note">
                <span aria-hidden="true">⚠ </span>
                <span>{RULES_WARNING}</span>
              </p>
              {risk && (
                <div className="jdlg-risk">
                  <p>⚠ {risk}</p>
                  <label className="jdlg-check">
                    <input type="checkbox" checked={riskOk} disabled={busy} onChange={(e) => setRiskOk(e.target.checked)} />
                    Liberar mesmo assim
                  </label>
                </div>
              )}
            </div>
            <details className="jdlg-more">
              <summary>Regras aprendidas ({learned.length})</summary>
              <div className="jdlg-more-body">
                <span className="jdlg-hint">O que o Jarbas aprendeu dos seus cliques nos cartões de permissão. Remover vale na hora.</span>
                <ul className="jdlg-commands" aria-label="Regras aprendidas">
                  {learned.map((r) => (
                    <li key={r.id}>
                      <span className="jdlg-learned-kind">{LEARNED_KIND_LABEL[r.kind] ?? r.kind}</span>
                      <code>{visibleCommand(r.value)}</code>
                      <span className="jdlg-learned-meta">
                        {formatRuleDate(r.createdAt)} · {LEARNED_ORIGIN_LABEL[r.origin] ?? r.origin}
                      </span>
                      <button
                        type="button"
                        className="jdlg-remove"
                        disabled={busy || removing.has(r.id)}
                        aria-label={`Remover regra aprendida ${visibleCommand(r.value)}`}
                        onClick={() => removeLearned(r)}
                      >
                        Remover
                      </button>
                    </li>
                  ))}
                </ul>
                {commands !== undefined && learned.length === 0 && <span className="jdlg-hint">Nenhuma regra aprendida ainda.</span>}
              </div>
            </details>
            {style !== undefined && (
              <details className="jdlg-more">
                <summary>Estilo de uso</summary>
                <div className="jdlg-more-body">
                  <span className="jdlg-hint">Vale na hora, para todos os projetos.</span>
                  <select aria-label="Estilo de uso" value={style} disabled={busy || styleBusy} onChange={(e) => isPermissionStyle(e.target.value) && changeStyle(e.target.value)}>
                    {STYLE_OPTIONS.map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.title}
                      </option>
                    ))}
                  </select>
                  <span className="jdlg-hint">{STYLE_OPTIONS.find((o) => o.id === style)?.text}</span>
                  <span className="jdlg-hint">{STYLE_AUTONOMY_NOTE}</span>
                  {styleSaved && (
                    <span className="jdlg-ok" role="status">
                      Salvo
                    </span>
                  )}
                </div>
              </details>
            )}
          </>
        )}
        {shownError && (
          <p className="jdlg-error" role="alert">
            {shownError}
          </p>
        )}
        <div className="jdlg-buttons">
          <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={requestClose}>
            {dirty ? 'Cancelar' : 'Fechar'}
          </button>
          {dirty && (
            <button type="button" className="jdlg-btn primary" disabled={busy} onClick={save}>
              Salvar
            </button>
          )}
        </div>
      </Modal>
    </DialogTabsContext.Provider>
  );
}
