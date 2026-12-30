import { type AutonomyRepo, type Project, type ProjectsRepo, sessionAutonomyLevel } from '@jarbas/core';
import type { AutonomyLevel, AutonomyState, ServerMessage } from '@jarbas/protocol';
import type { MissionService } from './mission-service';
import { PAIR_GROUP, type PairNotification } from './pairing';

export const RISK_REQUIRED = 'subir para "Autônomo total" exige confirmar o aviso de risco na interface ("Liberar mesmo assim")';
export const UNKNOWN_PROJECT = 'projeto não registrado';
export const GLOBAL_NEEDS_LEVEL = 'o padrão global precisa de um nível';
/** Identifies the "autonomia total" alert in the OS notification history. */
export const AUTONOMY_ALERT_TAG = 'jarbas-autonomy';
/** The alert stays in the notification history for a day, like the paired-client alert. */
const AUTONOMY_ALERT_MS = 24 * 60 * 60_000;
/** The OS notification shown whenever a scope is raised to "autonomo_total" (scope: "todos os projetos" or the project's name). */
export const autonomyAlert = (scope: string): string => `Autonomia total ativada para ${scope}. Se não foi você, feche o Jarbas.`;

export interface AutonomyServiceOptions {
  repo: AutonomyRepo;
  projects: ProjectsRepo;
  /** autonomy_update is control-only (isControlOnlyPush). */
  broadcast(msg: ServerMessage): void;
  /** Always the user's action (the brain has no way here): scopes, levels, codes and canonical roots only. */
  audit(action: string, detail: Record<string, unknown>): void;
  /** Best effort OS notification (the pairing alert's path); absent: no alert. */
  notify?: (n: PairNotification) => Promise<void>;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  /** "Aprovação por missão": shown with the levels, and forgotten with the project. */
  mission?: Pick<MissionService, 'state' | 'forget'>;
  /** "Aceitar minha voz também em pedido destrutivo", kept by the daemon. Absent: off and unchangeable. */
  voiceRisk?: { get(): boolean; set(on: boolean): void };
}

/**
 * Autonomy levels on the daemon side (spec 3M §5.1). Changed only by the user through a control client (the interface):
 * raising a scope effectively to "autonomo_total" needs acknowledgeRisk (the interface's "Liberar mesmo assim");
 * lowering never does. Every change is audited and pushed; every raise to "autonomo_total" also shows an OS
 * notification (detection: someone else holding a control credential).
 *
 * Trust model: a control credential is full trust. The daemon cannot verify that acknowledgeRisk came from a real click
 * (the desktop checks that, plus a native confirmation), so ANY control client — the desktop or a paired one — can raise
 * a level. The read tier gets nothing here (forbidden), and the brain has no tool that reaches this service.
 *
 * Only registered projects have a level: a stored level whose project is not registered is never effective nor listed,
 * and registering a project that was not registered starts it on the global default.
 */
export class AutonomyService {
  readonly #o: AutonomyServiceOptions;

  constructor(o: AutonomyServiceOptions) {
    this.#o = o;
  }

  /** The global default and the levels of registered projects only. */
  state(): AutonomyState {
    const { global, projects } = this.#o.repo.state();
    const registered = new Set(this.#o.projects.list().map((p) => p.root));
    return { global, projects: Object.fromEntries(Object.entries(projects).filter(([root]) => registered.has(root))), ...this.#o.mission?.state(), ...(this.#o.voiceRisk?.get() === true ? { voiceRisk: true as const } : {}) };
  }

  /** The voice switch of destructive permission cards. The interface lets only a real click turn it on. */
  setVoiceRisk(enabled: boolean): AutonomyState {
    if (!this.#o.voiceRisk) throw new Error('indisponível neste daemon');
    this.#o.voiceRisk.set(enabled);
    this.#o.audit('voice_risk_changed', { enabled });
    return this.#changed();
  }

  /** The level for a registered project's root (null, or an unregistered root: the global default). */
  level(root: string | null): AutonomyLevel {
    return this.#o.repo.effective(this.#registered(root)?.root ?? null);
  }

  /** The level for a session's projectRoot (its real root), matched lexically with the registered projects. */
  forSessionRoot(root: string): AutonomyLevel {
    return this.#o.repo.forSessionRoot(root, this.#o.projects.list());
  }

  /** projectRoot null = the global default; level null = the project follows the global default. */
  set(projectRoot: string | null, level: AutonomyLevel | null, acknowledgeRisk: boolean): AutonomyState {
    let project: Project | undefined;
    if (projectRoot !== null) {
      project = this.#registered(projectRoot);
      if (!project) throw new Error(UNKNOWN_PROJECT);
    } else if (level === null) {
      throw new Error(GLOBAL_NEEDS_LEVEL);
    }
    const key = project?.root ?? null;
    const scope = key === null ? 'global' : 'project';
    const where = key === null ? {} : { projectRoot: key };
    // project scope: the level the project's own sessions get, before and after (the session rule: an inner project that
    // follows the default is capped by a stricter enclosing project, so raising it is a raise too — final review I1)
    const from = project ? this.forSessionRoot(project.realRoot) : this.#o.repo.global();
    const to = project ? this.#levelIf(project, level) : (level ?? this.#o.repo.global());
    const raisedToTotal = to === 'autonomo_total' && from !== 'autonomo_total';
    if (raisedToTotal && !acknowledgeRisk) {
      this.#o.audit('autonomy_refused', { scope, ...where, code: 'risk_not_acknowledged' });
      throw new Error(RISK_REQUIRED);
    }
    if (key === null) this.#o.repo.setGlobal(to);
    else this.#o.repo.setProject(key, level);
    if (raisedToTotal) {
      // ids and levels only: no path in this row (the alert names the project, never its path)
      this.#o.audit('autonomy_raised', { scope, from, to });
      this.#alert(project ? project.name : 'todos os projetos');
    } else {
      this.#o.audit('autonomy_changed', { scope, ...where, from, to, followsGlobal: level === null });
    }
    return this.#changed();
  }

  /** A removed project forgets its level (spec 3M §5.1: re-registering never brings an old "autônomo total" back). */
  clearProject(root: string): void {
    this.#o.repo.clearProject(root);
    this.#o.mission?.forget(root);
    this.#changed();
  }

  /**
   * A project registered anew (it was not registered): drops any level left behind for its root, so it starts on the
   * global default. Nothing to push: a level of an unregistered root was never listed.
   */
  forgetProject(root: string): void {
    this.#o.repo.clearProject(root);
    this.#o.mission?.forget(root);
  }

  /** Pushes the current state (the mission approval changed, or counted a request). */
  push(): void {
    this.#changed();
  }

  /** The level the project's sessions would get with `level` as its own level (null: following the default). */
  #levelIf(project: Project, level: AutonomyLevel | null): AutonomyLevel {
    const repo = this.#o.repo;
    const own = (root: string) => (root === project.root ? (level ?? undefined) : repo.override(root));
    return sessionAutonomyLevel(project.realRoot, this.#o.projects.list(), own, repo.global());
  }

  #registered(root: string | null): Project | undefined {
    return root === null ? undefined : this.#o.projects.findByCanonical(root);
  }

  #alert(scope: string): void {
    const notify = this.#o.notify;
    if (!notify) return;
    let shown: Promise<void>;
    try {
      shown = notify({ title: 'Jarbas', body: autonomyAlert(scope), tag: AUTONOMY_ALERT_TAG, group: PAIR_GROUP, expiresInMs: AUTONOMY_ALERT_MS });
    } catch (err) {
      shown = Promise.reject(err);
    }
    shown.catch((err: unknown) => this.#o.log?.('could not show the autonomy alert', { error: err instanceof Error ? err.message : String(err) }));
  }

  #changed(): AutonomyState {
    const state = this.state();
    this.#o.broadcast({ type: 'autonomy_update', state });
    return state;
  }
}
