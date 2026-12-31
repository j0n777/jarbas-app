import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Appearance } from '../appearance/appearance';
import type { HudPrefs } from '../appearance/hud-prefs';
import type { RemotePrefs } from '../remote/prefs';
import { RemoteDialog } from './Remote';
import type { LocalModelPrefs } from '../local-model/prefs';
import { autonomyActions } from '../autonomy/actions';
import type { BoardActions } from '../board/actions';
import { connectionActions } from '../connections/actions';
import type { BackupActions } from '../backup/actions';
import { brainActions } from '../brain/actions';
import type { BridgeActions } from '../bridges/actions';
import { type ComposeActions, boxCompose, takeComposeHandoff } from '../commands/compose';
import type { WindowGeometry } from '../canvas/geometry';
import type { ExternalActions } from '../external/actions';
import type { OnboardingActions } from '../first-run/actions';
import { memoryActions } from '../memory/actions';
import type { RoutineActions } from '../routines/actions';
import type { Rpc } from '../rpc';
import type { Store } from '../state/store';
import type { UiAction } from '../state/types';
import { skillActions } from '../skills/actions';
import { taskActions } from '../tasks/actions';
import { vaultActions } from '../vault/actions';
import type { VoiceActions } from '../voice/actions';
import { AgentsDialog } from './Agents';
import { AutonomyDialog } from './Autonomy';
import { BackupDialog } from './Backup';
import { BrainDialog } from './Brain';
import { CommandsDialog } from './Commands';
import { ConnectionsDialog } from './Connections';
import { ExternalSessionsDialog } from './ExternalSessions';
import { FirstRunDialog } from './FirstRun';
import { HelpDialog } from './Help';
import { HudDialog } from './Hud';
import { MemoriesDialog } from './Memories';
import { NewSessionDialog } from './NewSession';
import { ProjectRulesDialog } from './ProjectRules';
import { refreshProjects } from './projects';
import { ReflectionsDialog } from './Reflections';
import { RegisterProjectDialog } from './RegisterProject';
import { RoutinesDialog } from './Routines';
import { SessionsDialog } from './Sessions';
import { SkillsDialog } from './Skills';
import { SoulDialog } from './Soul';
import { TasksDialog } from './Tasks';
import { VaultDialog } from './Vault';
import { VoiceDialog } from './Voice';
import { VoiceSetupDialog } from './VoiceSetup';
import { approvalItems, permissionItems } from '../island/model';
import { useNow } from '../island/useNow';
import { PendingCardsContext, SHOW_PENDING_EVENT } from './pending-cards';
import { DialogKindContext, DialogTabsContext, tabsFor } from './tabs';

export interface DialogsProps {
  store: Store;
  rpc: Rpc;
  /** The canvas's window geometry (the Tarefas export writes it into Jarbas.canvas). */
  geometry: WindowGeometry;
  /** Bring a session's window into view: the canvas's own, or (system mode) the session's window through main. */
  onShowSession?(id: string): void;
  /** System mode: a finished session has no window to raise, so "Ver sessão" is offered for live ones only. */
  liveSessionsOnly?: boolean;
  /** voice_set / voice_download / voice_setup to main (the "Voz" dialog and the assistant); the App creates it with voiceActions(window.jarbas). */
  voice?: VoiceActions;
  /** Plan 3R: routines_set / routines_delete / routines_run to main (the "Rotinas" dialog); the App creates it with routineActions(window.jarbas). */
  routines?: RoutineActions;
  /** Plan 3S-1: backup_* / restore_* to main (the "Backup" dialog); the App creates it with backupActions(window.jarbas). */
  backup?: BackupActions;
  /** Plan 3S-2: list/import/summarize through the request channel plus chat_export_pick to main; the App creates it with externalActions(rpc, window.jarbas). */
  external?: ExternalActions;
  /** The "Sessões" list (groups, names, the organizer); the App creates it with boardActions(rpc, window.jarbas). */
  board?: BoardActions;
  /** "Outros agentes": the bridges over the request channel plus the bridge_wait pushes; the App creates it with bridgeActions(rpc, window.jarbas). */
  bridges?: BridgeActions;
  /** Item 0: the first run's calls (accounts, login terminal, concluir/pular); the App creates it with onboardingActions(rpc, window.jarbas). */
  onboarding?: OnboardingActions;
  /** Plan 3E: "Modo de uso" (radios in the "Voz" dialog's footer); the App creates it with createAppearance(window.jarbas). */
  appearance?: Appearance;
  /** Painel (HUD): the saved on/off and display (main's `hud_state`); the App creates it with createHudPrefs(window.jarbas). */
  hud?: HudPrefs;
  /** "Celular": main's `remote_state`; the App creates it with createRemotePrefs(window.jarbas). */
  remote?: RemotePrefs;
  /** Modelo local (Cérebro dialog): the managed llama.cpp's state and its few messages; the App creates it with createLocalModelPrefs(window.jarbas). */
  localModel?: LocalModelPrefs;
  /** "Usar" in O que pedir and the tutorial's "Experimente agora": into the message box (canvas, the default) or, with no box in the window, the clipboard (system mode's dialogs window). */
  compose?: ComposeActions;
}

/** Only used with `voice: undefined`, whose view has no control that could call it. */
const NO_VOICE: VoiceActions = { set: () => {}, download: () => {}, stopSpeaking: () => {} };
/** A host that did not wire the routines: no routines_state ever arrives, so the dialog only shows its unavailable view. */
const NO_ROUTINES: RoutineActions = { set: () => {}, delete: () => {}, run: () => {}, stop: () => {}, search: async () => ({ status: 'failed', tracks: [] }) };
/** A host that did not wire the backup: no backup_state ever arrives, so the dialog only shows its unavailable view. */
const NO_BACKUP: BackupActions = { run: () => {}, autoSet: () => {}, autoFolder: () => {}, restorePick: () => {}, restoreConfirm: () => {}, restoreCancel: () => {}, asideDelete: () => {} };
/** A host that did not wire the external sessions: an empty list, and every request refused. */
const NO_EXTERNAL: ExternalActions = {
  list: async () => [],
  importSession: () => Promise.reject(new Error('indisponível')),
  handoff: () => Promise.reject(new Error('indisponível')),
  createTask: () => Promise.reject(new Error('indisponível')),
  spawn: () => Promise.reject(new Error('indisponível')),
  indexStatus: () => Promise.reject(new Error('indisponível')),
  setIndex: () => Promise.reject(new Error('indisponível')),
  renameExternal: () => Promise.reject(new Error('indisponível')),
  chatExportPick: () => {},
  copy: () => {},
  openChat: () => {},
};

/** A host that did not wire the session board: the list says it could not load. */
const unavailable = () => Promise.reject(new Error('indisponível'));
const NO_BOARD: BoardActions = { get: unavailable, subscribe: () => () => {}, createGroup: unavailable, updateGroup: unavailable, deleteGroup: unavailable, orderGroups: unavailable, setItems: unavailable, propose: unavailable, apply: unavailable, undo: unavailable, offerLater: unavailable };

/** A host that did not wire the first run: the dialog opens but every call is refused (nothing is sent). */
const NO_ONBOARDING: OnboardingActions = {
  accounts: () => Promise.reject(new Error('indisponível')),
  openLogin: () => Promise.reject(new Error('indisponível')),
  firstRun: () => {},
  getName: () => Promise.reject(new Error('indisponível')),
  setName: () => Promise.reject(new Error('indisponível')),
  getStyle: () => Promise.reject(new Error('indisponível')),
  setStyle: () => Promise.reject(new Error('indisponível')),
  autonomyLevel: () => Promise.reject(new Error('indisponível')),
  setLevel: () => Promise.reject(new Error('indisponível')),
};

const isNewSessionKey = (e: KeyboardEvent) => (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'n';

/**
 * Renders the dialog in `state.dialog` (opened by the island, Ctrl+N or another dialog) and owns Ctrl+N (the
 * terminals let it through). Focus goes back to what had it before the first dialog opened, also when one dialog
 * replaced another (register → new session).
 */
export function Dialogs({ store, rpc, geometry, voice, routines, backup, external, board, bridges, onboarding, appearance, hud, remote, localModel, onShowSession, liveSessionsOnly, compose = boxCompose }: DialogsProps) {
  const state = useSyncExternalStore(store.subscribe, store.getState);
  const dialog = state.dialog;
  const returnTo = useRef<HTMLElement | null>(null);

  // Remember the focused element at the moment a dialog opens (synchronously, before the dialog takes the focus).
  useEffect(() => {
    let prev = store.getState().dialog;
    return store.subscribe(() => {
      const d = store.getState().dialog;
      if (!prev && d) returnTo.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
      prev = d;
    });
  }, [store]);

  useEffect(() => {
    if (dialog) return;
    const el = returnTo.current;
    returnTo.current = null;
    // "Usar" moved the focus to the message box: it stays there
    if (takeComposeHandoff()) return;
    if (el?.isConnected) el.focus();
  }, [dialog]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isNewSessionKey(e)) return;
      e.preventDefault();
      const s = store.getState();
      if (s.conn !== 'open' || s.dialog || document.querySelector('[aria-modal="true"]')) return;
      store.dispatch({ type: 'ui:open_dialog', kind: 'new_session' });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [store]);

  const close = useCallback(() => store.dispatch({ type: 'ui:close_dialog' }), [store]);
  const dispatch = useCallback((a: UiAction) => store.dispatch(a), [store]);
  const memory = useMemo(() => memoryActions(rpc), [rpc]);
  const tasks = useMemo(() => taskActions(rpc), [rpc]);
  const autonomy = useMemo(() => autonomyActions(rpc), [rpc]);
  const connections = useMemo(() => connectionActions(rpc), [rpc]);
  const brain = useMemo(() => brainActions(rpc), [rpc]);
  const vault = useMemo(() => vaultActions(rpc), [rpc]);
  const skills = useMemo(() => skillActions(rpc), [rpc]);
  // the Tasks dialog's only pick is the Obsidian export folder
  const pickFolder = useCallback(() => rpc.pickFolder('export'), [rpc]);
  const refresh = useCallback(() => refreshProjects(rpc, dispatch), [rpc, dispatch]);
  const openSetup = useCallback(() => store.dispatch({ type: 'ui:open_dialog', kind: 'voice_setup' }), [store]);
  const openRoutines = useCallback(() => store.dispatch({ type: 'ui:open_dialog', kind: 'routines' }), [store]);
  const openCommands = useCallback(() => store.dispatch({ type: 'ui:open_dialog', kind: 'commands' }), [store]);

  // A card (a Jarbas request or a Claude permission) that arrives while a dialog is open: the dialog says so and "Ver" lifts the
  // island above it. The dialog itself is never closed.
  const countPending = (n: number) =>
    approvalItems(state.approvals, state.resolutions, n).filter((i) => i.phase === 'pending').length +
    permissionItems(state.permissionCards, state.permissionResolutions, n).filter((i) => i.phase === 'pending').length;
  const now = useNow((n) => countPending(n) > 0, Date.now);
  const pendingCount = dialog ? countPending(now) : 0;
  const [raised, setRaised] = useState(false);
  const lifted = raised && pendingCount > 0;
  useEffect(() => {
    document.documentElement.toggleAttribute('data-ji-raised', lifted);
    return () => document.documentElement.removeAttribute('data-ji-raised');
  }, [lifted]);
  useEffect(() => {
    if (pendingCount === 0) setRaised(false);
  }, [pendingCount]);
  const togglePending = useCallback(() => {
    setRaised((r) => !r);
    window.dispatchEvent(new Event(SHOW_PENDING_EVENT));
  }, []);
  const pendingInfo = useMemo(() => ({ count: pendingCount, raised: lifted, toggle: togglePending }), [pendingCount, lifted, togglePending]);

  if (!dialog) return null;
  const tabs = tabsFor(dialog.kind);
  const view = renderDialog();
  return (
    <PendingCardsContext.Provider value={pendingInfo}>
     <DialogKindContext.Provider value={dialog.kind}>
      {tabs ? (
        <DialogTabsContext.Provider value={{ tabs, current: dialog.kind, onSelect: (kind) => store.dispatch({ type: 'ui:open_dialog', kind }) }}>{view}</DialogTabsContext.Provider>
      ) : (
        view
      )}
     </DialogKindContext.Provider>
    </PendingCardsContext.Provider>
  );

  function renderDialog() {
    if (!dialog) return null;
    const key = `${dialog.kind}:${dialog.projectRoot ?? ''}:${dialog.taskId ?? ''}`;
    switch (dialog.kind) {
      case 'new_session':
        return (
          <NewSessionDialog
            key={key}
            projects={state.projects}
            sessions={state.sessions}
            rpc={rpc}
            dispatch={dispatch}
            onClose={close}
            projectRoot={dialog.projectRoot}
          />
        );
      case 'register_project':
        return <RegisterProjectDialog key={key} projects={state.projects} rpc={rpc} dispatch={dispatch} onClose={close} />;
      case 'project_rules':
        return <ProjectRulesDialog key={key} projects={state.projects} rpc={rpc} onClose={close} projectRoot={dialog.projectRoot} />;
      case 'memories':
        return <MemoriesDialog key={key} state={state} actions={memory} vault={vault} dispatch={dispatch} onClose={close} />;
      case 'soul':
        return <SoulDialog key={key} actions={memory} onClose={close} />;
      case 'tasks':
        return (
          <TasksDialog
            key={key}
            state={state}
            actions={tasks}
            pickFolder={pickFolder}
            geometry={geometry}
            {...(dialog.taskId !== undefined ? { taskId: dialog.taskId } : {})}
            onClose={close}
            {...(liveSessionsOnly ? { liveSessionsOnly } : {})}
            {...(onShowSession
              ? {
                  onShowSession: (id: string) => {
                    close();
                    setTimeout(() => onShowSession(id)); // after the closing dialog gave the focus back
                  },
                }
              : {})}
          />
        );
      case 'autonomy':
        return <AutonomyDialog key={key} state={state} actions={autonomy} hermes={bridges} onClose={close} />;
      case 'brain':
        return <BrainDialog key={key} actions={brain} onClose={close} {...(localModel ? { localModel } : {})} />;
      case 'voice':
        // Without the actions (a host that did not wire the voice) the dialog shows its "indisponível" view.
        return voice ? (
          <VoiceDialog
            key={key}
            voice={state.voice}
            actions={voice}
            onClose={close}
            onOpenSetup={openSetup}
            onOpenRoutines={openRoutines}
            vision={state.vision}
            {...(appearance ? { appearance } : {})}
          />
        ) : (
          <VoiceDialog key={key} voice={undefined} actions={NO_VOICE} onClose={close} {...(appearance ? { appearance } : {})} />
        );
      case 'voice_setup':
        // Plan 3B.1: the voice assistant (opened by "Configurar…"; the tutorial's Voz step opens it inline at its recording step).
        return <VoiceSetupDialog key={key} voice={voice ? state.voice : undefined} actions={voice ?? NO_VOICE} onClose={close} />;
      case 'first_run':
        // Item 0: "Primeiros passos" (opens by itself while first-run.json is pending; reopened by Menu → Sistema → Ajuda e tutorial (Primeiros passos))
        return <FirstRunDialog key={key} state={state} onboarding={onboarding ?? NO_ONBOARDING} external={external ?? NO_EXTERNAL} onClose={close} brain={brain} {...(board ? { board } : {})} routines={routines ?? NO_ROUTINES} compose={compose} onOpenCommands={openCommands} {...(voice ? { voice } : {})} />;
      case 'routines':
        // Plan 3R: the only place a routine is created, edited, deleted or run by hand
        return <RoutinesDialog key={key} state={state} actions={routines ?? NO_ROUTINES} onClose={close} />;
      case 'backup':
        // Plan 3S-1: the only place a backup is made or restored (the restore needs the typed word and a real click)
        return <BackupDialog key={key} state={state} actions={backup ?? NO_BACKUP} onClose={close} />;
      case 'vault':
        // Front 3: the vault folder (native picker only), the read scope and the excluded folders
        return <VaultDialog key={key} state={state} actions={vault} dispatch={dispatch} onClose={close} brain={brain} />;
      case 'reflections':
        // Front 3: what the Jarbas learned from finished work; plain text only, nothing here approves or installs
        return <ReflectionsDialog key={key} state={state} actions={vault} dispatch={dispatch} onClose={close} />;
      case 'skills':
        // Front 4: the base, the proposals and the allowed sources; the whole text is on screen before any install, and the click is real
        return <SkillsDialog key={key} state={state} actions={skills} dispatch={dispatch} onClose={close} />;
      case 'connections':
        // the user's MCP servers: add, test, secrets (write-only), always-allowed tools
        return <ConnectionsDialog key={key} actions={connections} onClose={close} {...(dialog.connectionId !== undefined ? { focusId: dialog.connectionId } : {})} />;
      case 'external':
        // Plan 3S-2: the only place an external session is continued or summarized (ids only; main picks the export file)
        return <ExternalSessionsDialog key={key} state={state} actions={external ?? NO_EXTERNAL} refreshProjects={refresh} onClose={close} {...(dialog.externalRef ? { initial: dialog.externalRef } : {})} />;
      case 'sessions':
        // Menu → Trabalho → Sessões: every session in groups; a row never starts anything by itself
        return (
          <SessionsDialog
            key={key}
            actions={board ?? NO_BOARD}
            external={external ?? NO_EXTERNAL}
            connected={state.conn === 'open'}
            sessions={state.sessions}
            onClose={close}
            onOpenSession={(id) => onShowSession?.(id)}
            onShowExternal={(externalRef) => store.dispatch({ type: 'ui:open_dialog', kind: 'external', externalRef })}
            {...(liveSessionsOnly ? { liveOnly: true } : {})}
          />
        );
      case 'agents':
        // Menu → Capacidades → Outros agentes: ask another agent on this computer; its answer is plain text from outside
        return bridges ? <AgentsDialog key={key} actions={bridges} onClose={close} /> : null;
      case 'remote':
        return remote ? <RemoteDialog key={key} prefs={remote} onClose={close} /> : null;
      case 'hud':
        // Menu - Sistema - Painel (HUD): on/off and the display it fills; the panel itself is read-only
        return hud ? <HudDialog key={key} prefs={hud} onClose={close} /> : null;
      case 'help':
        // Menu → Sistema → Ajuda e tutorial: the wiki pages read-only, and the way back to "Primeiros passos"
        return <HelpDialog key={key} onOpenTutorial={() => store.dispatch({ type: 'ui:open_dialog', kind: 'first_run' })} onClose={close} />;
      case 'commands':
        // Menu → Sistema → O que pedir: example requests by theme; "Usar" fills the message box (or copies, with no box) and never sends
        return <CommandsDialog key={key} compose={compose} onClose={close} />;
    }
  }
}
