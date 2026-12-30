import { buildMissionState, hermesMissionPrompt, MISSION_HERMES_TIMEOUT_MS, MISSION_REVIEW_TIMEOUT_MS, type MissionReviewer, parseMissionVerdict } from '@jarbas/brain';
import { type AuditActor, localDay, type MissionReviewRequest, normalizeRoot, type Project } from '@jarbas/core';
import { type AutonomyLevel, type MissionCount, MissionDecider } from '@jarbas/protocol';

/** Reviewer calls per local day: a session that loops on new commands can never become a runaway bill. Past it, cards. */
export const MISSION_DAILY_CALLS = 400;
const MISSION_KEY = 'mission_projects';
const DECIDER_KEY = 'mission_decider';
const DEFAULT_HERMES_PROFILE = 'default';
/** Reviews running at once: each one is a process. */
const PARALLEL = 4;
/** Commands already vouched for, per session: a repeat of the exact same line under the same mission is not asked again. */
const CACHE_MAX = 200;

export interface MissionServiceOptions {
  /** One kv row: the canonical roots where the user turned it on. */
  store: { get(key: string): string | undefined; set(key: string, value: string | undefined): void };
  projects: { list(): readonly Pick<Project, 'root' | 'realRoot'>[] };
  /** The level of a session root: "planejar" keeps the review off. */
  level(root: string): AutonomyLevel;
  /** The confined `claude -p` reviewer, resolved at call time; undefined: no reviewer, so everything goes to a card. */
  reviewer(): MissionReviewer | undefined;
  /** Hermes as the one who decides: `judge` runs with no tools. Absent: only Claude. */
  hermes?: { installed(): Promise<boolean>; judge(profile: string, text: string, opts: { timeoutMs: number; signal: AbortSignal }): Promise<string> };
  workDir(): string;
  counter: { count(day: string): number; add(day: string): void };
  /** Codes and counts only: never the command nor the mission. */
  audit(actor: AuditActor, action: string, detail: Record<string, unknown>): void;
  /** The state changed (the interface shows it). */
  changed(): void;
  log(msg: string, extra?: Record<string, unknown>): void;
  now?: () => number;
  timeoutMs?: number;
  maxPerDay?: number;
}

/**
 * "Aprovação por missão": per project, off until the user turns it on by click. While on, a session's command that every fixed lock
 * lets through (missionEligible, in the core) is compared with what the user asked that session; a clean `sim` lets it run without a
 * card. Who compares is the user's choice (Hermes or a confined Claude); one that fails is never replaced by the other. No mission, a
 * doubt, an error, a timeout or the daily cap all answer 'ask': the user decides, as before.
 */
export class MissionService {
  readonly #o: MissionServiceOptions;
  readonly #counts = new Map<string, MissionCount>();
  readonly #approved = new Map<string, Set<string>>();
  #running = 0;

  constructor(o: MissionServiceOptions) {
    this.#o = o;
  }

  #roots(): string[] {
    try {
      const v: unknown = JSON.parse(this.#o.store.get(MISSION_KEY) ?? '[]');
      return Array.isArray(v) ? v.filter((r): r is string => typeof r === 'string') : [];
    } catch {
      return [];
    }
  }

  #save(roots: readonly string[]): void {
    this.#o.store.set(MISSION_KEY, roots.length === 0 ? undefined : JSON.stringify(roots));
  }

  /** The registered project whose root (or real root) is exactly this session's. A subfolder is not the project: off. */
  #projectOf(root: string): string | undefined {
    const n = normalizeRoot(root);
    return this.#o.projects.list().find((p) => p.root === n || normalizeRoot(p.realRoot) === n)?.root;
  }

  isOn(sessionRoot: string): boolean {
    const root = this.#projectOf(sessionRoot);
    return root !== undefined && this.#roots().includes(root) && this.#o.level(sessionRoot) !== 'planejar';
  }

  /** Only registered projects are listed (a leftover root is never effective). */
  state(): { mission?: string[]; missionCounts?: Record<string, MissionCount>; missionDecider?: MissionDecider } {
    const registered = new Set(this.#o.projects.list().map((p) => p.root));
    const decider = this.decider();
    const mission = this.#roots().filter((r) => registered.has(r));
    return {
      ...(mission.length > 0 ? { mission } : {}),
      ...(this.#counts.size > 0 ? { missionCounts: Object.fromEntries(this.#counts) } : {}),
      ...(decider ? { missionDecider: decider } : {}),
    };
  }

  /** The user's choice; undefined: automatic. */
  decider(): MissionDecider | undefined {
    try {
      return MissionDecider.parse(JSON.parse(this.#o.store.get(DECIDER_KEY) ?? 'null'));
    } catch {
      return undefined;
    }
  }

  setDecider(decider: MissionDecider | undefined): void {
    this.#o.store.set(DECIDER_KEY, decider === undefined ? undefined : JSON.stringify(decider));
    this.#approved.clear(); // what one of them vouched for is not carried over to the other
    this.#o.audit('user', 'mission_decider', { kind: decider?.kind ?? 'auto' });
    this.#o.changed();
  }

  /** The user's click (control only). Throws for a folder that is not a registered project. */
  set(projectRoot: string, enabled: boolean): void {
    const root = this.#projectOf(projectRoot);
    if (root === undefined) throw new Error('projeto não registrado');
    const rest = this.#roots().filter((r) => r !== root);
    this.#save(enabled ? [...rest, root] : rest);
    this.#o.audit('user', enabled ? 'mission_enabled' : 'mission_disabled', { projectRoot: root });
    this.#o.changed();
  }

  /** A project removed, or registered anew, starts with it off. */
  forget(projectRoot: string): void {
    const n = normalizeRoot(projectRoot);
    const roots = this.#roots();
    if (roots.includes(n)) this.#save(roots.filter((r) => r !== n));
  }

  /** How a request of a session ended up being decided, for the count the interface shows. */
  note(sessionId: string, projectRoot: string, by: 'rule' | 'mission' | 'card'): void {
    if (!this.isOn(projectRoot)) return;
    const c = this.#counts.get(sessionId) ?? { approved: 0, asked: 0 };
    this.#counts.set(sessionId, by === 'card' ? { ...c, asked: c.asked + 1 } : { ...c, approved: c.approved + 1 });
    this.#o.changed();
  }

  sessionEnded(sessionId: string): void {
    this.#approved.delete(sessionId);
    if (this.#counts.delete(sessionId)) this.#o.changed();
  }

  async review(req: MissionReviewRequest, signal: AbortSignal): Promise<'allow' | 'ask'> {
    if (!this.isOn(req.projectRoot)) return 'ask';
    if (req.search) return this.#done(req, 'busca');
    const state = buildMissionState(req);
    if (state === undefined) return this.#done(req, 'sem_missao');
    const key = JSON.stringify([req.mission, req.command]);
    const known = this.#approved.get(req.sessionId) ?? new Set<string>();
    if (known.has(key)) return this.#done(req, 'repetido');
    const { ask, timeoutMs } = await this.#who();
    if (!ask) return this.#done(req, 'sem_avaliador');
    if (this.#running >= PARALLEL) return this.#done(req, 'ocupado');
    const day = localDay((this.#o.now ?? Date.now)());
    if (this.#o.counter.count(day) >= (this.#o.maxPerDay ?? MISSION_DAILY_CALLS)) return this.#done(req, 'limite_diario');
    this.#o.counter.add(day);
    const stop = new AbortController();
    this.#running++;
    const text = await this.#bounded(ask(state, stop.signal), timeoutMs, signal).finally(() => {
      this.#running--;
      stop.abort();
    });
    const verdict = text === undefined ? undefined : parseMissionVerdict(text);
    if (verdict !== 'sim') return this.#done(req, verdict ?? 'falhou');
    // the user may have turned it off, or lowered the level, while the reviewer was reading
    if (signal.aborted || !this.isOn(req.projectRoot)) return this.#done(req, 'desligado');
    if (known.size < CACHE_MAX) this.#approved.set(req.sessionId, known.add(key));
    return this.#done(req, 'sim');
  }

  /** Who answers now, and how long it may take. */
  async #who(): Promise<{ ask?: (state: string, signal: AbortSignal) => Promise<string>; timeoutMs: number }> {
    const { hermes } = this.#o;
    const decider = this.decider();
    if (decider?.kind !== 'claude' && hermes && (decider || (await hermes.installed()))) {
      const timeoutMs = this.#o.timeoutMs ?? MISSION_HERMES_TIMEOUT_MS;
      const profile = decider?.profile ?? DEFAULT_HERMES_PROFILE;
      return { timeoutMs, ask: (state, signal) => hermes.judge(profile, hermesMissionPrompt(state), { timeoutMs, signal }) };
    }
    const timeoutMs = this.#o.timeoutMs ?? MISSION_REVIEW_TIMEOUT_MS;
    const claude = decider?.kind === 'hermes' ? undefined : this.#o.reviewer();
    return claude ? { timeoutMs, ask: (state) => claude(state, { workDir: this.#o.workDir() }) } : { timeoutMs };
  }

  #done(req: MissionReviewRequest, code: string): 'allow' | 'ask' {
    this.#o.audit('system', 'mission_review', { sessionId: req.sessionId, code });
    return code === 'sim' || code === 'repetido' || code === 'busca' ? 'allow' : 'ask';
  }

  async #bounded(p: Promise<string>, timeoutMs: number, signal: AbortSignal): Promise<string | undefined> {
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        p,
        new Promise<undefined>((r) => {
          timer = setTimeout(() => r(undefined), timeoutMs);
          onAbort = () => r(undefined);
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } catch (err) {
      this.#o.log('mission review failed', { error: err instanceof Error ? err.name : 'error' });
      return undefined;
    } finally {
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }
}
