import { ReflectionRecord, type ReflectionSource, SkillProposal, Task, VaultSettings, type VaultSettingsPatch, VaultStatus } from '@jarbas/protocol';
import { z } from 'zod';
import { LONG_RPC_MS, type Rpc } from '../rpc';

/**
 * Vault, reflection and automatic-memory requests over the request channel (answers validated). The folder is only ever the
 * one the native picker returned (`pickFolder`); main refuses any other.
 */
export const vaultActions = (rpc: Rpc) => ({
  pickFolder: () => rpc.pickFolder('vault'),
  settings: async () => VaultSettings.parse(await rpc.request({ type: 'get_vault_settings' })),
  status: async () => VaultStatus.parse(await rpc.request({ type: 'vault_status' })),
  /** Regenerates JARBAS.md (no model, no cost). */
  refreshMap: async () => VaultStatus.parse(await rpc.request({ type: 'vault_refresh_map' }, LONG_RPC_MS)),
  set: async (patch: VaultSettingsPatch) => VaultSettings.parse(await rpc.request({ type: 'set_vault_settings', settings: patch }, LONG_RPC_MS)),
  reflections: async () => z.array(ReflectionRecord).parse(await rpc.request({ type: 'list_reflections' })),
  /** "Refletir agora": one confined `claude -p` call (up to 90 s). */
  reflectNow: async (source: ReflectionSource) => ReflectionRecord.parse(await rpc.request({ type: 'reflect_now', source }, LONG_RPC_MS)),
  createTaskFromReflection: async (id: number) => Task.parse(await rpc.request({ type: 'create_task_from_reflection', id })),
  skillProposals: async () => z.array(SkillProposal).parse(await rpc.request({ type: 'list_skill_proposals' })),
  dismissSkill: (id: number) => rpc.request({ type: 'dismiss_skill_proposal', id }),
  /** "Desfazer" on a memory the Jarbas saved on its own. */
  /** "Desfazer" on a toast: a memory the Jarbas saved by itself (proposal id) or a skill it created (`skill` name). */
  undoAuto: (proposalId: number, skill?: string) => (skill !== undefined ? rpc.request({ type: 'undo_skill_auto', name: skill }) : rpc.request({ type: 'undo_memory_auto', proposalId })),
});
export type VaultActions = ReturnType<typeof vaultActions>;
