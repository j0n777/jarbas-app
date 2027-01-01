import { sanitize, sanitizeBlock } from '@jarbas/client';
import {
  EXTERNAL_PROVIDER_LABEL,
  EXTERNAL_TITLE_MAX,
  type ExternalCopyRequest,
  type ExternalProvider,
  ExternalProvider as ExternalProviderSchema,
  type ExternalRef,
  externalResumeCommand,
  type ExternalSession,
  type ExternalState,
  type ExternalIndexStatus,
  HANDOFF_SUMMARY_MAX,
  isClaudeChatUrl,
  SESSION_NAME_MAX,
} from '@jarbas/protocol';
import { type MouseEvent, useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ExternalActions } from '../external/actions';
import { ACTIVE_BADGE, ALIAS_BADGE, displayName, INDEX_BANNER, INDEX_ERROR_LABEL, RENAME_FAILED } from '../external/model';
import { EXTERNAL_CODE_LABEL, externalCode, filterSessions, LINK_REFUSED, flattenForPrompt, LOADING, matchProject, NO_CHAT_IMPORT, NO_MATCH, NO_SESSIONS, OPEN_PRESET_LABEL, OPEN_PRESETS, type OpenPreset, PROVIDER_REACH, reasonLabel, rowMeta, splitNotes, taskTitleFrom, whenLabel } from '../external/model';
import { isRealClick, isUserActivation } from '../real-click';
import { errMsg } from '../rpc';
import type { UiState } from '../state/types';
import { Modal } from './Modal';
import { isWindows, spawnRoot } from './validate';
import './work.css';

/** A "Importar exportação…" click main never answers with a new external_state (a cancelled picker) stops holding after this. */
const SETTLE_MS = 4_000;
/** The open tab's list refreshes this often (and when the window regains the focus). */
export const REFRESH_MS = 30_000;

export interface ExternalSessionsDialogProps {
  state: UiState;
  actions: ExternalActions;
  onClose(): void;
  /** Re-lists the registered projects on open (the project select); absent: the store's list as it is. */
  refreshProjects?(): Promise<void>;
  /** Only browser-generated (trusted) clicks continue, create a task or open a session; tests turn it off. */
  trustedOnly?: boolean;
  /** Opens on this session's details (a click in the "Sessões" list). */
  initial?: ExternalRef;
  /** Platform override for the project match (tests); default: detected. */
  windows?: boolean;
}

const PROVIDERS = ExternalProviderSchema.options;
const OPEN_IN_JARBAS = 'aberta no Jarbas';

/**
 * Sessões externas (spec 3S-2 §1), one step at a time. List: one tab per origin (its honest reach under it), a search
 * over title/folder. Session: "Continuar no Jarbas" (only when resumable: import_session by id) or "Resumir e
 * transferir…" (handoff_summary). Summary: the editable text → "Abrir sessão com <preset>" (the summary as the initial
 * prompt) or "Só criar tarefa" (the summary as notes). The claude.ai tab has "Importar exportação…" (main picks the
 * file). Nothing runs without a click (one request per click, the dialog held until its answer); no path is ever typed
 * here. The summary is model output derived from untrusted text: sanitized, shown only in the textarea, never acted on
 * by itself.
 */
export function ExternalSessionsDialog({ state, actions, onClose, refreshProjects, initial, trustedOnly = true, windows = isWindows() }: ExternalSessionsDialogProps) {
  const ids = { search: useId(), summary: useId(), preset: useId(), project: useId(), alias: useId() };
  useEffect(() => {
    refreshProjects?.().catch(() => {
      /* the list in the store is still usable */
    });
  }, [refreshProjects]);
  const [provider, setProvider] = useState<ExternalProvider>(initial?.provider ?? 'claude');
  const [sessions, setSessions] = useState<ExternalSession[]>([]);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | undefined>(initial?.externalId);
  const [summary, setSummary] = useState<{ entry: ExternalSession; text: string } | undefined>();
  /** "← Voltar" from the summary keeps the text (it cost a model call and may have been edited). */
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [summarizing, setSummarizing] = useState(false);
  /** The last visible load failed: the list says nothing, the error above the buttons does. */
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  /** Synchronous guard: a second click before the re-render that disables the buttons sends nothing. */
  const inFlight = useRef(false);
  const [error, setError] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  const [preset, setPreset] = useState<OpenPreset>('claude');
  const [projectRoot, setProjectRoot] = useState<string>('');
  const gen = useRef(0);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  // Item 0: the persistent index. While it is off the banner offers the consent ("Conhecer todas (recomendado)"); a
  // failed status call just means no banner.
  const [index, setIndex] = useState<ExternalIndexStatus | undefined>();
  const indexBusy = useRef(false);
  useEffect(() => {
    actions.indexStatus().then(
      (s) => {
        if (mounted.current) setIndex(s);
      },
      () => {
        /* no banner */
      },
    );
  }, [actions]);
  // Item 0: the user's alias for a session of another tool ("Renomear…")
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState('');

  /** A (visible) load is in flight / a background refresh is: neither is started on top of the other. */
  const listing = useRef(false);
  const refreshing = useRef(false);

  const load = useCallback(
    async (p: ExternalProvider) => {
      const g = ++gen.current;
      listing.current = true;
      setLoading(true);
      setLoadFailed(false);
      try {
        const list = await actions.list(p);
        if (g !== gen.current || !mounted.current) return;
        setSessions(list);
      } catch (e) {
        if (g !== gen.current || !mounted.current) return;
        setSessions([]);
        setLoadFailed(true);
        setError(errorLabel(e));
      } finally {
        if (g === gen.current) listing.current = false;
        if (g === gen.current && mounted.current) setLoading(false);
      }
    },
    [actions],
  );
  useEffect(() => {
    void load(provider);
  }, [provider, load]);

  // The open tab re-lists by itself (every REFRESH_MS and when the window gets the focus back): quietly — no spinner,
  // the rows on screen stay if it fails (the "Atualizar lista" button is where an error is reported). One at a time;
  // a tab change or a manual load drops its answer (gen), and it stops with the dialog.
  const refreshQuietly = useCallback(
    async (p: ExternalProvider) => {
      if (refreshing.current || listing.current || !mounted.current) return;
      refreshing.current = true;
      const g = gen.current;
      try {
        const list = await actions.list(p);
        if (g === gen.current && mounted.current) {
          setSessions(list);
          setLoadFailed(false);
        }
      } catch {
        /* keep what is shown */
      } finally {
        refreshing.current = false;
      }
    },
    [actions],
  );
  useEffect(() => {
    const tick = () => void refreshQuietly(provider);
    const timer = setInterval(() => {
      if (!document.hidden) tick();
    }, REFRESH_MS);
    window.addEventListener('focus', tick);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', tick);
    };
  }, [provider, refreshQuietly]);

  // "Importar exportação…" is a message to main: held (the Backup.tsx identity pattern) until main answers with a new
  // external_state, or SETTLE_MS when it never does (the picker was cancelled)
  const external = state.external;
  const [pickHeld, setPickHeld] = useState<{ on: ExternalState | undefined } | undefined>();
  const pickRef = useRef<{ on: ExternalState | undefined } | undefined>(undefined);
  const settle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const releasePick = () => {
    clearTimeout(settle.current);
    pickRef.current = undefined;
    setPickHeld(undefined);
  };
  useEffect(() => {
    if (pickRef.current !== undefined && pickRef.current.on === external) return;
    releasePick();
  }, [external]);
  useEffect(() => () => clearTimeout(settle.current), []);
  const chat = external?.chatExport;
  const picking = (pickHeld !== undefined && pickHeld.on === external) || chat?.busy === true;
  const pickExport = () => {
    if (picking || busy) return;
    const h = { on: external };
    pickRef.current = h;
    setPickHeld(h);
    clearTimeout(settle.current);
    settle.current = setTimeout(releasePick, SETTLE_MS);
    actions.chatExportPick();
  };
  // a chat import that finished (a new `at` without an error): the claude.ai tab re-lists
  const importedAt = chat !== undefined && !chat.busy && chat.error === undefined ? chat.at : undefined;
  const seenAt = useRef(importedAt);
  useEffect(() => {
    if (importedAt === seenAt.current) return;
    seenAt.current = importedAt;
    if (importedAt !== undefined && provider === 'claude-chat') void load('claude-chat');
  }, [importedAt, provider, load]);

  const visible = filterSessions(sessions, query);
  const selected = visible.find((s) => s.externalId === selectedId);
  const projects = state.projects;
  const matchedRoot = matchProject(projects, summary?.entry.cwd ?? selected?.cwd, windows)?.root ?? '';
  // the project defaults to the one whose root is the session's folder; none matched: the user picks one. Another row
  // (or tab) resets it: a root picked for one session never carries over to the next one.
  const selectionKey = selected !== undefined ? `${selected.provider}:${selected.externalId}` : '';
  useEffect(() => {
    setProjectRoot(matchedRoot);
  }, [matchedRoot, selectionKey]);
  /** The summary a task was just created from: "Criar tarefa" stays off until the text changes or a new summary arrives. */
  const [createdFrom, setCreatedFrom] = useState<object | undefined>();
  const project = projects.find((p) => p.root === projectRoot);

  const run = async (fn: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      await fn();
    } catch (e) {
      if (mounted.current) setError(errorLabel(e));
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const choose = (p: ExternalProvider) => {
    if (inFlight.current) return;
    setProvider(p);
    setSelectedId(undefined);
    setRenaming(false);
    setSummary(undefined);
    setError(undefined);
    setNotice(undefined);
  };
  const continueHere = (e: MouseEvent<HTMLButtonElement>) => {
    if (!selected || !selected.resumable || selected.openInJarbas === true || !isRealClick(e, trustedOnly)) return;
    if (selected.provider !== 'claude' && selected.provider !== 'codex') return;
    const p = selected.provider;
    const id = selected.externalId;
    void run(async () => {
      await actions.importSession(p, id, undefined);
      onClose();
    });
  };
  const summarize = () => {
    if (!selected) return;
    const entry = selected;
    if (inFlight.current) return;
    setSummarizing(true);
    void run(async () => {
      const r = await actions.handoff(entry.provider, entry.externalId).finally(() => mounted.current && setSummarizing(false));
      if (!mounted.current) return;
      const title = sanitize(r.title, EXTERNAL_TITLE_MAX);
      setSummary({ entry: { ...entry, title: title.length > 0 ? title : entry.title, ...(r.cwd !== undefined ? { cwd: r.cwd } : {}) }, text: sanitizeBlock(r.summary).slice(0, HANDOFF_SUMMARY_MAX) });
      setSummaryOpen(true);
    });
  };
  const createTask = (e: MouseEvent<HTMLButtonElement>) => {
    if (!summary || createdFrom === summary || !isRealClick(e, trustedOnly)) return;
    const notes = splitNotes(sanitizeBlock(summary.text));
    if (notes.length === 0) return setError('O resumo está vazio.');
    const title = sanitize(taskTitleFrom(summary.entry), EXTERNAL_TITLE_MAX);
    const root = project?.root;
    const from = summary;
    void run(async () => {
      const t = await actions.createTask(title, notes, root, originOf(from.entry));
      if (!mounted.current) return;
      setCreatedFrom(from);
      setNotice(`Tarefa T${t.id} criada com o resumo nas notas.`);
    });
  };
  const openSession = (e: MouseEvent<HTMLButtonElement>) => {
    if (!summary || !isRealClick(e, trustedOnly)) return;
    if (!project) return setError('Escolha um projeto registrado para abrir a sessão.');
    const prompt = flattenForPrompt(sanitizeBlock(summary.text), preset);
    if (prompt.length === 0) return setError('O resumo está vazio.');
    const spec = { kind: 'pty' as const, preset, projectRoot: spawnRoot(project, windows), title: sanitize(taskTitleFrom(summary.entry), EXTERNAL_TITLE_MAX), initialPrompt: prompt };
    const origin = originOf(summary.entry);
    void run(async () => {
      await actions.spawn(spec, origin);
      onClose();
    });
  };
  const empty = summary === undefined || summary.text.trim().length === 0;
  // the resume key (a UUID: `claude --resume <id>`) and the claude.ai link, shown so the user keeps a way back
  const resumeCommand = selected !== undefined ? externalResumeCommand(selected.provider, selected.externalId) : undefined;
  const chatUrl = selected?.provider === 'claude-chat' && isClaudeChatUrl(selected.url) ? selected.url : undefined;
  /** Main writes the clipboard from the id (never a text from here); the notice is optimistic. */
  const copy = (target: ExternalCopyRequest['target'], externalId: string, done: string) => {
    if (busy) return;
    actions.copy(target, externalId);
    setError(undefined);
    setNotice(done);
  };
  // main refused an "Abrir no navegador" (the conversation is not in the export it holds any more): say so
  const refusedAt = external?.linkRefusedAt;
  const seenRefusal = useRef(refusedAt);
  useEffect(() => {
    if (refusedAt === seenRefusal.current) return;
    seenRefusal.current = refusedAt;
    if (refusedAt !== undefined && mounted.current) {
      setNotice(undefined);
      setError(LINK_REFUSED);
    }
  }, [refusedAt]);
  const openChat = (e: MouseEvent<HTMLButtonElement>) => {
    if (!selected || chatUrl === undefined || busy || !isRealClick(e, trustedOnly)) return;
    actions.openChat(selected.externalId);
  };
  /** The consent of the banner: the index persists from now on (title, folder and dates only). */
  const knowAll = (e: MouseEvent<HTMLButtonElement>) => {
    if (!isUserActivation(e, trustedOnly) || indexBusy.current) return;
    indexBusy.current = true;
    actions
      .setIndex('all')
      .then(
        (s) => {
          if (!mounted.current) return;
          setIndex(s);
          void load(provider);
        },
        () => {
          if (mounted.current) setError(INDEX_ERROR_LABEL);
        },
      )
      .finally(() => {
        indexBusy.current = false;
      });
  };
  /** The user's alias for the selected session ('' takes it away); the tool's own folders are never touched. */
  const saveAlias = (name: string) => {
    if (!selected || (selected.provider !== 'claude' && selected.provider !== 'codex' && selected.provider !== 'opencode')) return;
    const p = selected.provider;
    const id = selected.externalId;
    void run(async () => {
      try {
        const updated = await actions.renameExternal(p, id, name);
        if (!mounted.current) return;
        setSessions((list) =>
          list.map((s) => {
            if (s.provider !== p || s.externalId !== id) return s;
            const { alias: _old, ...rest } = s;
            return updated.alias !== undefined ? { ...rest, alias: updated.alias } : rest;
          }),
        );
        setRenaming(false);
      } catch {
        if (mounted.current) setError(RENAME_FAILED);
      }
    });
  };
  const canRename = selected !== undefined && (selected.provider === 'claude' || selected.provider === 'codex' || selected.provider === 'opencode');

  /** The summary belongs to the session on screen. */
  const hasSummary = summary !== undefined && selected !== undefined && summary.entry.provider === selected.provider && summary.entry.externalId === selected.externalId;
  const step = hasSummary && summaryOpen ? 'summary' : selected !== undefined ? 'session' : 'list';
  const canContinue = selected?.resumable === true && selected.openInJarbas !== true;
  const back = () => {
    setError(undefined);
    setNotice(undefined);
    setRenaming(false);
    if (step === 'summary') setSummaryOpen(false);
    else {
      setSelectedId(undefined);
      setSummary(undefined);
    }
  };
  const backButton = (
    <button type="button" className="jdlg-btn ghost jwk-back" disabled={busy} data-autofocus onClick={back}>
      ← Voltar
    </button>
  );
  const feedback = (
    <>
      {error !== undefined && (
        <div role="alert" className="jdlg-error">
          {error}
        </div>
      )}
      {notice !== undefined && (
        <p className="jdlg-ok" role="status">
          {notice}
        </p>
      )}
    </>
  );
  const emptyText = loadFailed
    ? undefined
    : provider === 'claude-chat' && sessions.length === 0 && (chat?.conversations ?? 0) === 0
      ? NO_CHAT_IMPORT
      : sessions.length > 0
        ? NO_MATCH
        : NO_SESSIONS;
  const folder = selected?.cwd !== undefined ? sanitize(selected.cwd, 1024) : 'desconhecida';

  return (
    <Modal title="Sessões externas" onClose={onClose} busy={busy} className="jdlg-wide">
      {step === 'list' && (
        <>
          <p className="jdlg-hint">Suas conversas de outros apps. Continue ou leve um resumo.</p>
          {index !== undefined && index.mode === 'off' && (
            <div className="jx-banner" role="group" aria-label="Índice de sessões" data-ui="external-index-banner">
              <span>{INDEX_BANNER}</span>
              <button type="button" className="jdlg-btn primary" disabled={busy} onClick={knowAll}>
                Conhecer todas (recomendado)
              </button>
            </div>
          )}
          <div role="tablist" aria-label="Origem" className="jx-tabs">
            {PROVIDERS.map((p) => (
              <button key={p} type="button" role="tab" aria-selected={p === provider} className={`jx-tab${p === provider ? ' is-active' : ''}`} disabled={busy} onClick={() => choose(p)}>
                {EXTERNAL_PROVIDER_LABEL[p]}
              </button>
            ))}
          </div>
          {PROVIDER_REACH[provider] !== '' && (
            <p className="jdlg-hint" data-ui="external-reach">
              {PROVIDER_REACH[provider]}
            </p>
          )}
          {provider === 'claude-chat' && (
            <div className="jdlg-field">
              <button type="button" className="jdlg-btn jwk-start" disabled={busy || picking} onClick={pickExport}>
                Importar exportação do claude.ai…
              </button>
              {chat !== undefined && chat.at !== undefined && chat.error === undefined && (
                <span className="jdlg-hint" data-ui="external-chat-count">{`${chat.conversations} ${chat.conversations === 1 ? 'conversa importada' : 'conversas importadas'} (${whenLabel(chat.at)})`}</span>
              )}
              {chat?.error !== undefined && (
                <div role="alert" className="jdlg-error">
                  {EXTERNAL_CODE_LABEL[chat.error]}
                </div>
              )}
            </div>
          )}
          {sessions.length > 0 && (
            <div className="jdlg-field">
              <label className="jdlg-label" htmlFor={ids.search}>
                Buscar por título ou pasta
              </label>
              <input id={ids.search} type="search" value={query} autoComplete="off" spellCheck={false} onChange={(e) => setQuery(e.target.value)} />
            </div>
          )}
          <div role="listbox" aria-label="Sessões" className="jx-list" data-ui="external-list">
            {loading && sessions.length === 0 ? (
              <p className="jdlg-empty">{LOADING}</p>
            ) : visible.length === 0 ? (
              emptyText !== undefined && <p className="jdlg-empty">{emptyText}</p>
            ) : (
              visible.map((s) => (
                <button
                  key={`${s.provider}:${s.externalId}`}
                  type="button"
                  role="option"
                  aria-selected={false}
                  className="jx-row"
                  disabled={busy}
                  onClick={() => {
                    setSelectedId(s.externalId);
                    setRenaming(false);
                    setSummary(undefined);
                    setNotice(undefined);
                    setError(undefined);
                  }}
                >
                  <span className="jx-row-title">
                    {displayName(s) || '(sem título)'}
                    {s.alias !== undefined && <span className="jx-badge jx-badge-alias">{ALIAS_BADGE}</span>}
                    {s.recentlyActive === true && <span className="jx-badge jx-badge-active">{ACTIVE_BADGE}</span>}
                  </span>
                  <span className="jx-row-meta">{sanitize(rowMeta(s, OPEN_IN_JARBAS), 400)}</span>
                </button>
              ))
            )}
          </div>
          {feedback}
          <div className="jdlg-buttons">
            <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={() => void load(provider)}>
              Atualizar lista
            </button>
            <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={onClose} data-autofocus>
              Fechar
            </button>
          </div>
        </>
      )}
      {step === 'session' && selected && (
        <>
          <div className="jdlg-field">
            <h3 className="jdlg-subtitle jwk-title">{displayName(selected) || '(sem título)'}</h3>
            <span className="jx-row-meta">{sanitize(rowMeta(selected, OPEN_IN_JARBAS), 400)}</span>
          </div>
          {reasonLabel(selected) !== undefined && <span className="jdlg-hint">{reasonLabel(selected)}</span>}
          {selected.openInJarbas === true && (
            <span className="jdlg-hint is-warn" data-ui="external-open-in-jarbas">
              Já aberta no Jarbas.
            </span>
          )}
          {selected.recentlyActive === true && (
            <span className="jdlg-hint is-warn" data-ui="external-recently-active">
              Usada há pouco; talvez aberta em outro terminal.
            </span>
          )}
          <details className="jdlg-more">
            <summary>Detalhes</summary>
            <div className="jdlg-more-body">
              {!selected.resumable && <span className="jdlg-hint jwk-break">{`Pasta da sessão: ${folder}`}</span>}
              {resumeCommand !== undefined && (
                <div className="jx-key" data-ui="external-resume">
                  <span className="jdlg-hint">{`Para retomar no ${EXTERNAL_PROVIDER_LABEL[selected.provider]} (terminal, na pasta da sessão):`}</span>
                  <code className="jx-code">{resumeCommand}</code>
                  <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={() => copy(selected.provider === 'codex' ? 'codex_resume' : 'claude_resume', selected.externalId, 'Comando copiado.')}>
                    Copiar comando
                  </button>
                </div>
              )}
              {chatUrl !== undefined && (
                <div className="jx-key" data-ui="external-chat-link">
                  <span className="jdlg-hint">Link da conversa no claude.ai:</span>
                  <code className="jx-code">{chatUrl}</code>
                  <div className="jdlg-buttons">
                    <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={openChat}>
                      Abrir no navegador
                    </button>
                    <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={() => copy('claude_chat_link', selected.externalId, 'Link copiado.')}>
                      Copiar link
                    </button>
                  </div>
                </div>
              )}
              {canRename && !renaming && (
                <button
                  type="button"
                  className="jdlg-btn ghost jwk-start"
                  disabled={busy}
                  onClick={() => {
                    setDraft(selected.alias ?? sanitize(selected.title, SESSION_NAME_MAX));
                    setRenaming(true);
                  }}
                >
                  Renomear…
                </button>
              )}
              {renaming && canRename && (
                <div className="jx-rename" role="group" aria-label="Apelido da sessão">
                  <label className="jdlg-label" htmlFor={ids.alias}>
                    Apelido (só no Jarbas; a ferramenta não é alterada)
                  </label>
                  <input
                    id={ids.alias}
                    type="text"
                    value={draft}
                    maxLength={SESSION_NAME_MAX}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={busy}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        saveAlias(draft);
                      }
                    }}
                  />
                  <div className="jdlg-buttons">
                    {selected.alias !== undefined && (
                      <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={() => saveAlias('')}>
                        Remover apelido
                      </button>
                    )}
                    <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={() => setRenaming(false)}>
                      Cancelar
                    </button>
                    <button type="button" className="jdlg-btn" disabled={busy || draft.trim().length === 0} onClick={() => saveAlias(draft)}>
                      Salvar
                    </button>
                  </div>
                </div>
              )}
            </div>
          </details>
          {/* the whole folder, next to the button: continuing starts an agent there */}
          {selected.resumable && (
            <span className="jdlg-hint jwk-break" data-ui="external-cwd">{`O agente começa nesta pasta: ${folder}`}</span>
          )}
          {summarizing && (
            <p className="jwk-status" role="status">
              Lendo a conversa, pode levar um pouco.
            </p>
          )}
          {feedback}
          <div className="jdlg-buttons">
            {backButton}
            {hasSummary ? (
              <button type="button" className={`jdlg-btn${canContinue ? '' : ' primary'}`} disabled={busy} onClick={() => setSummaryOpen(true)}>
                Ver resumo
              </button>
            ) : (
              <button type="button" className={`jdlg-btn${canContinue ? '' : ' primary'}`} disabled={busy} onClick={summarize}>
                {summarizing ? 'Resumindo…' : 'Resumir e transferir…'}
              </button>
            )}
            {selected.resumable && (
              <button type="button" className={`jdlg-btn${canContinue ? ' primary' : ''}`} disabled={busy || !canContinue} onClick={continueHere}>
                Continuar no Jarbas
              </button>
            )}
          </div>
        </>
      )}
      {step === 'summary' && summary && (
        <>
          <div className="jdlg-field" role="group" aria-label="Resumo">
            <label className="jdlg-label" htmlFor={ids.summary}>
              Resumo para transferir
            </label>
            <textarea id={ids.summary} rows={10} maxLength={HANDOFF_SUMMARY_MAX} value={summary.text} disabled={busy} onChange={(e) => setSummary({ ...summary, text: e.target.value })} />
            <span className="jdlg-hint">Texto gerado a partir da transcrição (dado não confiável): revise antes de usar. Nada roda sem o clique.</span>
          </div>
          <div className="jdlg-field">
            <label className="jdlg-label" htmlFor={ids.project}>
              Projeto
            </label>
            <select id={ids.project} value={projectRoot} disabled={busy || projects.length === 0} onChange={(e) => setProjectRoot(e.target.value)}>
              <option value="">{projects.length === 0 ? 'nenhum projeto registrado' : 'sem projeto (escolha um para abrir sessão)'}</option>
              {projects.map((p) => (
                <option key={p.root} value={p.root}>
                  {p.name}
                </option>
              ))}
            </select>
            {projects.length === 0 && <span className="jdlg-hint">Registre um projeto para abrir uma sessão nova.</span>}
          </div>
          <div className="jdlg-field">
            <label className="jdlg-label" htmlFor={ids.preset}>
              Abrir com
            </label>
            <select id={ids.preset} value={preset} disabled={busy} onChange={(e) => setPreset(e.target.value as OpenPreset)}>
              {OPEN_PRESETS.map((p) => (
                <option key={p} value={p}>
                  {OPEN_PRESET_LABEL[p]}
                </option>
              ))}
            </select>
          </div>
          {feedback}
          <div className="jdlg-buttons">
            {backButton}
            <button type="button" className="jdlg-btn" disabled={busy || empty || createdFrom === summary} onClick={createTask}>
              Só criar tarefa
            </button>
            <button type="button" className="jdlg-btn primary" disabled={busy || project === undefined || empty} onClick={openSession}>
              {`Abrir sessão com ${OPEN_PRESET_LABEL[preset]}`}
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}

/** The hand-off's origin as the daemon wants it: ids only (it re-resolves title, resume key and link itself). */
const originOf = (entry: ExternalSession): ExternalRef => ({ provider: entry.provider, externalId: entry.externalId });

/** A refusal code gets its fixed label; anything else its (sanitized) text. */
function errorLabel(e: unknown): string {
  const code = externalCode(e);
  return code !== undefined ? EXTERNAL_CODE_LABEL[code] : sanitize(errMsg(e, 500), 500);
}
