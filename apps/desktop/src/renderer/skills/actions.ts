import { SkillBrowseResult, SkillDetail, SkillNoUpdate, SkillPreview, SkillProposal, type SkillProposalDraft, SessionInfo, type SkillSource, SkillSourceRecord, SkillView } from '@jarbas/protocol';
import { z } from 'zod';
import { LONG_RPC_MS, type Rpc } from '../rpc';

/**
 * The Skills dialog's requests over the request channel (answers validated). Every install/update/source change is a click here and,
 * for what comes from outside, main's native confirmation (so approving and adding a source wait for the user: LONG_RPC_MS). The
 * network of the sources is the daemon's, one request per click.
 */
export const skillActions = (rpc: Rpc) => ({
  list: async () => z.array(SkillView).parse(await rpc.request({ type: 'list_skills' })),
  get: async (name: string) => SkillDetail.parse(await rpc.request({ type: 'get_skill', name })),
  setFlags: async (name: string, flags: { disponivelParaSessoes?: boolean; automatica?: boolean }) => SkillView.parse(await rpc.request({ type: 'set_skill_flags', name, ...flags })),
  remove: (name: string) => rpc.request({ type: 'remove_skill', name }),
  restore: async (name: string, sha12: string) => SkillPreview.parse(await rpc.request({ type: 'restore_skill_version', name, sha12 })),
  proposals: async () => z.array(SkillProposal).parse(await rpc.request({ type: 'list_skill_proposals' })),
  dismissProposal: (id: number) => rpc.request({ type: 'dismiss_skill_proposal', id }),
  previewProposal: async (id: number, draft?: SkillProposalDraft) => SkillPreview.parse(await rpc.request({ type: 'preview_skill_proposal', id, ...(draft ? { draft } : {}) })),
  approve: async (previewId: string, contentSha256: string) => SkillView.parse(await rpc.request({ type: 'skill_approve', previewId, contentSha256 }, LONG_RPC_MS)),
  sources: async () => z.array(SkillSourceRecord).parse(await rpc.request({ type: 'list_skill_sources' })),
  addSource: async (source: SkillSource) => SkillSourceRecord.parse(await rpc.request({ type: 'add_skill_source', source }, LONG_RPC_MS)),
  removeSource: (sourceId: number) => rpc.request({ type: 'remove_skill_source', sourceId }),
  browse: async (sourceId: number, query?: string) => SkillBrowseResult.parse(await rpc.request({ type: 'browse_skill_source', sourceId, ...(query ? { query } : {}) }, LONG_RPC_MS)),
  previewFromSource: async (sourceId: number, path: string, commitSha: string) => SkillPreview.parse(await rpc.request({ type: 'preview_skill_from_source', sourceId, path, commitSha }, LONG_RPC_MS)),
  checkUpdate: async (name: string) => z.union([SkillPreview, SkillNoUpdate]).parse(await rpc.request({ type: 'check_skill_update', name }, LONG_RPC_MS)),
  run: async (name: string, projectRoot: string, args?: string, versao?: string) => SessionInfo.parse(await rpc.request({ type: 'run_skill', name, projectRoot, ...(args ? { args } : {}), ...(versao ? { versao } : {}) })),
});
export type SkillActions = ReturnType<typeof skillActions>;
