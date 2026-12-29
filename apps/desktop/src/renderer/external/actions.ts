import { type AccountProvider, EXTERNAL_INDEX_FOLDERS_MAX, type ExternalCopyRequest, type ExternalIndexMode, ExternalIndexStatus, type ExternalProvider, type ExternalRef, ExternalSession, HandoffSummary, type ResumableProvider, SessionInfo, type SessionSpec, Task } from '@jarbas/protocol';
import { z } from 'zod';
import type { JarbasApi } from '../../shared/ipc';
import { LONG_RPC_MS, type Rpc } from '../rpc';

/** The "Sessões externas" dialog's calls (Plan 3S-2): ids only to the daemon; the export file is picked by main. */
export interface ExternalActions {
  list(provider?: ExternalProvider): Promise<ExternalSession[]>;
  importSession(provider: ResumableProvider, externalId: string, title?: string): Promise<SessionInfo>;
  /** A `claude -p` of up to 90 s on the daemon: the long wait. */
  handoff(provider: ExternalProvider, externalId: string): Promise<HandoffSummary>;
  /** `origin`: the external session the summary came from (ids only; the daemon adds the "Origem" note). */
  createTask(title: string, notes: readonly string[], projectRoot?: string, origin?: ExternalRef): Promise<Task>;
  /** `origin`: the external session the summary came from (the daemon stores it with the new session). */
  spawn(spec: SessionSpec, origin?: ExternalRef): Promise<SessionInfo>;
  /** Item 0: the persistent index's state (counts by tool, the folders, the scope); with the index off it is a live preview. */
  indexStatus(): Promise<ExternalIndexStatus>;
  /** Item 0: the user's consent — the index's scope ('all', or 'folders' with the chosen ones; 'off' forgets). Answers with the new status. */
  setIndex(mode: ExternalIndexMode, folders?: readonly string[]): Promise<ExternalIndexStatus>;
  /** Item 0: the user's own name (alias) for a session of another tool; an empty name takes it away. Never written to the tool's folders. */
  renameExternal(provider: AccountProvider, externalId: string, name: string): Promise<ExternalSession>;
  /** "Importar exportação do claude.ai…": main opens its file picker; the result comes back in external_state. */
  chatExportPick(): void;
  /** "Copiar comando" / "Copiar link": main writes the clipboard from the id (never a text from here). */
  copy(target: ExternalCopyRequest['target'], externalId: string): void;
  /** "Abrir no navegador": main opens https://claude.ai/chat/<id> (an imported conversation only). */
  openChat(externalId: string): void;
}

export const externalActions = (rpc: Rpc, api: JarbasApi): ExternalActions => ({
  list: async (provider) => z.array(ExternalSession).parse(await rpc.request({ type: 'list_external_sessions', ...(provider !== undefined ? { provider } : {}) })),
  importSession: async (provider, externalId, title) => SessionInfo.parse(await rpc.request({ type: 'import_session', provider, externalId, ...(title !== undefined ? { title } : {}) })),
  handoff: async (provider, externalId) => HandoffSummary.parse(await rpc.request({ type: 'handoff_summary', provider, externalId }, LONG_RPC_MS)),
  createTask: async (title, notes, projectRoot, origin) =>
    Task.parse(
      await rpc.request({
        type: 'create_task',
        title,
        ...(notes.length > 0 ? { notes: [...notes] } : {}),
        ...(projectRoot !== undefined ? { projectRoot } : {}),
        ...(origin !== undefined ? { origin: { provider: origin.provider, externalId: origin.externalId } } : {}),
      }),
    ),
  spawn: async (spec, origin) => SessionInfo.parse(await rpc.request({ type: 'spawn_session', spec, ...(origin !== undefined ? { origin: { provider: origin.provider, externalId: origin.externalId } } : {}) })),
  indexStatus: async () => ExternalIndexStatus.parse(await rpc.request({ type: 'get_external_index' }, LONG_RPC_MS)),
  setIndex: async (mode, folders) => {
    if (folders !== undefined && folders.length > EXTERNAL_INDEX_FOLDERS_MAX) throw new Error('muitas pastas');
    return ExternalIndexStatus.parse(await rpc.request({ type: 'set_external_index', mode, ...(folders !== undefined ? { folders: [...folders] } : {}) }, LONG_RPC_MS));
  },
  renameExternal: async (provider, externalId, name) => ExternalSession.parse(await rpc.request({ type: 'rename_external_session', provider, externalId, name: name.replace(/\s+/g, ' ').trim() })),
  chatExportPick: () => api.send({ type: 'chat_export_pick' }),
  copy: (target, externalId) => api.send({ type: 'external_copy', target, externalId }),
  openChat: (externalId) => api.send({ type: 'external_open_chat', externalId }),
});
