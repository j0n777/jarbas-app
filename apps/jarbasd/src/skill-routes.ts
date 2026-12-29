import { spawnRoot } from '@jarbas/brain';
import type { ClientMessage, Project, SessionInfo } from '@jarbas/protocol';
import { MONITOR_BUSY, type MonitorWatcher } from './monitor-watch';
import { SKILL_RUN_UNSUPPORTED, type SkillRunner } from './skill-run';
import type { SkillService } from './skill-service';
import type { SkillSources } from './skill-sources';

export const SKILLS_UNAVAILABLE = 'skills indisponível';

export type SkillMessage = Extract<
  ClientMessage,
  {
    type:
      | 'list_skills'
      | 'get_skill'
      | 'set_skill_flags'
      | 'remove_skill'
      | 'restore_skill_version'
      | 'undo_skill_auto'
      | 'preview_skill_proposal'
      | 'skill_preview'
      | 'skill_approve'
      | 'list_skill_sources'
      | 'add_skill_source'
      | 'remove_skill_source'
      | 'browse_skill_source'
      | 'preview_skill_from_source'
      | 'check_skill_update'
      | 'run_skill';
  }
>;

/** Fixed leads of a `run_skill` refusal: main's routine runner turns them into the `RoutineCode` of the same name. */
export const RUN_SKILL_UNKNOWN = 'skill_unknown';
export const RUN_SKILL_UNAVAILABLE = 'skill_unavailable';

export interface SkillRouteDeps {
  skills: SkillService;
  /** Runs a skill in a session (the same runner the brain's tool uses). Absent: `run_skill` answers "indisponível". */
  runner?: SkillRunner;
  /** The allowed sources, search and install from outside (the user's clicks only). Absent: those answer "indisponível". */
  sources?: SkillSources;
  /** Lote G: watches the `monitor` skill sessions a routine starts (one at a time); absent: they run unwatched. */
  monitor?: MonitorWatcher;
  /** The registered projects: a skill only runs in one of them. */
  projects?: { findByCanonical(root: string): Project | undefined };
  audit?(actor: 'user', action: string, detail: Record<string, unknown>): void;
  /** Sources, updates and running (wired by the tasks that own them); absent: those answer "indisponível". */
  extra?: (msg: SkillMessage) => Promise<unknown> | unknown;
}

/**
 * Control-only skill messages (the server's capability check runs first: a reader or a phone gets `forbidden`). Nothing
 * here comes from the brain, a voice or a routine's text: the brain has no tool for any of it. Errors are PT-BR.
 */
export async function handleSkillMessage(msg: SkillMessage, d: SkillRouteDeps): Promise<unknown> {
  switch (msg.type) {
    case 'list_skills':
      return d.skills.list().map((v) => {
        // (a runnable skill answers undefined from blockOf: `??` here made every skill read as blocked, "Rodar" always off)
        const why = d.runner ? d.runner.blockOf({ state: v.estado, available: v.disponivelParaSessoes }) : SKILL_RUN_UNSUPPORTED;
        return why !== undefined ? { ...v, bloqueio: why } : v;
      });
    case 'get_skill':
      return d.skills.get(msg.name);
    case 'set_skill_flags':
      return d.skills.setFlags(msg.name, { ...(msg.disponivelParaSessoes !== undefined ? { disponivelParaSessoes: msg.disponivelParaSessoes } : {}), ...(msg.automatica !== undefined ? { automatica: msg.automatica } : {}) });
    case 'remove_skill':
      return d.skills.remove(msg.name);
    case 'restore_skill_version':
      return d.skills.previewRestore(msg.name, msg.sha12);
    case 'undo_skill_auto':
      return d.skills.undoAuto(msg.name);
    case 'preview_skill_proposal':
      return d.skills.previewFromProposal(msg.id, msg.draft);
    case 'skill_preview':
      return d.skills.preview(msg.previewId);
    case 'skill_approve':
      return d.skills.approve({ previewId: msg.previewId, contentSha256: msg.contentSha256 });
    case 'run_skill':
      return runSkill(msg, d);
    case 'list_skill_sources':
      return need(d).list();
    case 'add_skill_source':
      return need(d).add(msg.source);
    case 'remove_skill_source':
      return need(d).remove(msg.sourceId);
    case 'browse_skill_source':
      return need(d).browse(msg.sourceId, msg.query);
    case 'preview_skill_from_source':
      return need(d).previewFromSource({ sourceId: msg.sourceId, path: msg.path, commitSha: msg.commitSha });
    case 'check_skill_update':
      return need(d).checkUpdate(msg.name);
    default:
      if (!d.extra) throw new Error(SKILLS_UNAVAILABLE);
      return d.extra(msg);
  }
}

function need(d: SkillRouteDeps): SkillSources {
  if (!d.sources) throw new Error(SKILLS_UNAVAILABLE);
  return d.sources;
}

/**
 * "Rodar" from the interface or from a routine's action (the user's own text, like open_project): the daemon validates the skill
 * and the project, builds the prompt from the validated name (SkillRunner) and spawns the session as the user. The answer is the
 * SessionInfo only; the skill is not waited for. Refusals start with a fixed code and carry no text of the skill.
 */
async function runSkill(msg: Extract<SkillMessage, { type: 'run_skill' }>, d: SkillRouteDeps): Promise<SessionInfo> {
  if (!d.runner || !d.projects) throw new Error(SKILLS_UNAVAILABLE);
  const via = msg.via === 'rotina' ? 'rotina' : 'interface';
  const audit = (ok: boolean) => d.audit?.('user', 'skill_run', { via, ok });
  const project = d.projects.findByCanonical(msg.projectRoot);
  if (!project) {
    audit(false);
    throw new Error('projeto não registrado');
  }
  if (!d.skills.record(msg.name)) {
    audit(false);
    throw new Error(`${RUN_SKILL_UNKNOWN}: skill desconhecida`);
  }
  const why = d.runner.block(msg.name);
  if (why !== undefined) {
    audit(false);
    throw new Error(`${RUN_SKILL_UNAVAILABLE}: ${why}`);
  }
  // Lote G: the monitor skill started by a routine is one watched session at a time
  const monitored = via === 'rotina' && msg.name === MONITOR_SKILL && d.monitor !== undefined;
  if (monitored && d.monitor!.busy()) {
    audit(false);
    throw new Error(`${MONITOR_BUSY}: já há um monitor rodando`);
  }
  try {
    const info = await d.runner.run({ name: msg.name, projectRoot: spawnRoot(project), args: msg.args, title: `Skill ${msg.name}`, actor: 'user', expectVersion: msg.versao });
    audit(true);
    if (monitored) d.monitor!.watch(info.id, monitorName(msg.args));
    return info;
  } catch (err) {
    audit(false);
    throw err;
  }
}

export const MONITOR_SKILL = 'monitor';
/** "preco-gpu: https://…" → "preco-gpu" (the monitor's short name, for the notice); anything else → "monitor". */
export function monitorName(args: string | undefined): string {
  const m = /^([a-z0-9-]{1,40})\s*:/.exec(args ?? '');
  return m ? m[1]! : 'monitor';
}
