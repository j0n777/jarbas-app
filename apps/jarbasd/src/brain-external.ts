import path from 'node:path';
import type { BrainExternalPort, KnownProvider, KnownSession, RenameTarget, ResolvedSession, SessionCandidate } from '@jarbas/brain';
import { type AuditActor, ImportRefusedError, normalizeRoot, type ProjectsRepo, type SessionManager, validateProjectRoot } from '@jarbas/core';
import { type ExternalCode, type ExternalSession, RECENT_ACTIVE_MS, type SessionInfo } from '@jarbas/protocol';
import type { AutonomyService } from './autonomy-service';
import { trustClaudeFolder } from './claude-trust';
import type { ExternalIndexer, IndexedFacts } from './external-index';
import { ExternalError, type ExternalSessions } from './external-sessions';
import type { DirectoryCandidate, SessionDirectory } from './session-directory';
import type { Logger } from './server';

/*
 * Item 0 §4 — what the brain may do with the sessions the user has in other tools. It speaks in names and handles
 * ("claude:<id>"); every one is resolved HERE (SessionDirectory / the index), so a folder or a file is never taken from
 * the model. Resuming re-checks everything right before acting, after the user's confirmation: the file may have been
 * touched meanwhile, another Jarbas session may have taken it.
 */
export interface BrainExternalPortOptions {
  directory: SessionDirectory;
  indexer: ExternalIndexer;
  external: ExternalSessions;
  manager: SessionManager;
  projects: ProjectsRepo;
  autonomy: AutonomyService | undefined;
  dataDir: string;
  /** Codes and counts only. */
  audit(actor: AuditActor, action: string, detail: Record<string, unknown>): void;
  log: Logger;
  now?: () => number;
}

/** Fixed PT-BR reasons per code: what the brain reads when a resume fails (never a path nor a title). */
const REASON: Readonly<Record<string, string>> = {
  busy: 'a sessão já está em uso pelo Jarbas',
  cwd_missing: 'a pasta da sessão não existe mais ou não pode ser usada',
  provider_unavailable: 'a ferramenta não consegue retomar essa sessão',
  not_found: 'sessão não encontrada',
};
const reasonOf = (code: ExternalCode | string): string => REASON[code] ?? 'a sessão não pode ser retomada';

function known(f: IndexedFacts): KnownSession {
  return {
    ref: `${f.provider}:${f.externalId}`,
    provider: f.provider,
    externalId: f.externalId,
    name: f.name,
    ...(f.cwd !== undefined ? { cwd: f.cwd } : {}),
    updatedAt: f.updatedAt,
    recentlyActive: f.recentlyActive,
    resumable: f.resumable,
    ...(f.reason !== undefined ? { reason: f.reason } : {}),
  };
}

function candidate(c: DirectoryCandidate): SessionCandidate {
  if (c.kind === 'open') return { kind: 'open', sessionId: c.session.id, name: c.session.title, preset: c.session.preset, status: c.session.status };
  return { kind: 'indexed', ...known(c.facts), ...(c.openSessionId !== undefined ? { openSessionId: c.openSessionId } : {}) };
}

export function createBrainExternalPort(o: BrainExternalPortOptions): BrainExternalPort {
  const now = o.now ?? Date.now;

  /** Whether `folder` is a registered project's root or lies inside one (the same lexical rule as the policy). */
  const insideProject = (folder: string): boolean => {
    const key = normalizeRoot(folder);
    const within = (root: string) => {
      const r = normalizeRoot(root);
      return key === r || key.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
    };
    return o.projects.list().some((p) => within(p.root) || within(p.displayRoot) || within(p.realRoot));
  };

  /**
   * A folder outside every project becomes one at "perguntar" (explicit, so it never inherits a higher global default),
   * only after the user approved this resume. If the level cannot be set the registration is undone and the resume stops.
   */
  const registerFolder = (cwd: string): void => {
    if (o.projects.has(cwd) || insideProject(cwd)) return;
    const project = o.projects.add(cwd, path.basename(cwd), now());
    try {
      o.autonomy?.forgetProject(project.root);
      o.autonomy?.set(project.root, 'perguntar', false);
    } catch (err) {
      o.projects.remove(project.root);
      o.log('brain resume: could not fix the new project level; registration undone', { error: err instanceof Error ? err.name : 'unknown' });
      throw new Error('não consegui registrar a pasta como projeto');
    }
    o.manager.auditUserAction('register_project', { root: project.root, displayRoot: project.displayRoot, name: project.name, via: 'resume' });
  };

  return {
    indexOff: () => !o.indexer.active(),

    known: (limit) => {
      const k = o.directory.known(limit);
      return { items: k.items.flatMap((c) => (c.kind === 'indexed' ? [known(c.facts)] : [])), total: k.total };
    },

    resolve: (q): ResolvedSession => {
      const r = o.directory.resolve(q);
      if (r.kind === 'none') return { kind: 'none' };
      if (r.kind === 'one') return { kind: 'one', candidate: candidate(r.candidate) };
      return { kind: r.kind, candidates: r.candidates.map(candidate) };
    },

    resume: async (ref: { provider: KnownProvider; externalId: string }, opts: { pedido?: string }): Promise<SessionInfo> => {
      const { provider } = ref;
      let entry: ExternalSession;
      try {
        entry = (await o.external.resolve(provider, ref.externalId)).entry;
      } catch (err) {
        throw new Error(reasonOf(err instanceof ExternalError ? err.code : 'not_found'));
      }
      // after the confirmation: the file as it is NOW (another terminal may have started using it while the card was open)
      const fresh = o.indexer.facts(provider, entry.externalId);
      if (fresh?.recentlyActive || now() - entry.updatedAt < RECENT_ACTIVE_MS) throw new Error('a sessão parece estar aberta em outro terminal');
      if (!entry.resumable) throw new Error(reasonOf(entry.reason ?? 'provider_unavailable'));
      const cwd = entry.cwd;
      if (cwd === undefined) throw new Error(reasonOf('cwd_missing'));
      try {
        validateProjectRoot(cwd, [o.dataDir]);
      } catch {
        throw new Error(reasonOf('cwd_missing'));
      }
      // synchronous, right before the import (which persists the resume state before its first await)
      if (o.manager.hasActiveResumeState(entry.externalId)) throw new Error(reasonOf('busy'));
      registerFolder(cwd);
      // the session already lives in this folder (the user worked there with Claude): its trust prompt must not block the resume
      const home = o.external.homeDir;
      if (provider === 'claude' && home !== undefined) o.audit('brain', 'claude_folder_trust', { ok: trustClaudeFolder(home, cwd) });
      let info: SessionInfo;
      try {
        info = await o.manager.import(
          { kind: 'pty', preset: provider, projectRoot: cwd, title: (entry.alias ?? entry.title).slice(0, 200) || `Sessão ${provider}` },
          entry.externalId,
          {
            actor: 'brain',
            externalOrigin: { provider, externalId: entry.externalId, title: entry.title },
            ...(opts.pedido !== undefined && provider === 'claude' ? { initialPrompt: opts.pedido } : {}),
          },
        );
      } catch (err) {
        if (err instanceof ImportRefusedError) throw new Error(reasonOf('provider_unavailable'));
        throw err;
      }
      if (info.status !== 'error') o.audit('brain', 'session_resumed', { provider, via: 'brain' });
      return info;
    },

    rename: (target: RenameTarget, name: string): void => {
      if (target.kind === 'open') {
        o.manager.rename(target.sessionId, name, 'brain');
        return;
      }
      const alias = o.indexer.setAlias(target.provider, target.externalId, name);
      o.audit('brain', 'rename_external', { provider: target.provider, chars: alias?.length ?? 0 });
    },
  };
}
