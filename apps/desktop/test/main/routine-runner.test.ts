import { JARVIS_ROUTINE } from '@jarbas/protocol';
import type { AutonomyState, Project, Routine, RoutineAction, SessionSpec, Task, VoiceEventDetail } from '@jarbas/protocol';
import type { Clock } from '@jarbas/voice';
import { describe, expect, it } from 'vitest';
import { type RoutineBridge, RoutineRunner, type RoutineVoice, type RoutineWorld, SkillRoutineError } from '../../src/main/routines/runner';
import type { NewsLines } from '../../src/main/routines/news';

class FakeClock implements Clock {
  // a LOCAL 09:00 start, so the briefing greeting is "Bom dia" in any timezone
  #now = new Date(2026, 9, 6, 9, 0, 0).getTime();
  #seq = 0;
  readonly #timers = new Map<number, { at: number; fn: () => void }>();
  now(): number {
    return this.#now;
  }
  setTimeout(fn: () => void, ms: number): () => void {
    const id = ++this.#seq;
    this.#timers.set(id, { at: this.#now + ms, fn });
    return () => void this.#timers.delete(id);
  }
  advance(ms: number): void {
    const end = this.#now + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | undefined;
      for (const e of this.#timers) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
      if (!next) break;
      this.#timers.delete(next[0]);
      this.#now = next[1].at;
      next[1].fn();
    }
    this.#now = end;
  }
}
const flush = () => new Promise<void>((r) => setTimeout(r, 0));
const settle = async () => {
  for (let i = 0; i < 20; i++) await flush();
};

const project: Project = { root: 'c:\\work\\app', displayRoot: 'C:\\Work\\App', realRoot: 'C:\\Work\\App', name: 'app', createdAt: 1 };
const task = (id: number, archivedAt: number | null = null): Task => ({
  id,
  title: `t${id}`,
  projectRoot: null,
  cwd: null,
  branch: null,
  status: 'em_andamento',
  summary: '',
  card: null,
  createdAt: 1,
  updatedAt: 1,
  startedAt: null,
  doneAt: null,
  cancelledAt: null,
  archivedAt,
  lastActivityAt: 1,
  sessionIds: [],
});
const routine = (id: string, actions: RoutineAction[]): Routine => ({ id, name: id, enabled: true, trigger: { kind: 'start' }, actions });

interface Options {
  autonomy?: AutonomyState['global'];
  available?: boolean;
  speakOk?: boolean;
  hang?: Set<string>;
  /** Calls held until `release(name)`. */
  defer?: Set<string>;
  reject?: Set<string>;
  /** runSkill refusal: the daemon's skill_unknown / skill_unavailable, or any other failure. */
  skillFail?: 'skill_unknown' | 'skill_unavailable' | 'monitor_busy' | 'other';
  throwOnRunning?: boolean;
  throwOnAudit?: boolean;
  focusOk?: boolean;
  budgetMs?: number;
  platform?: NodeJS.Platform;
  name?: string;
  news?: NewsLines;
  /** The music never ends by itself (only an abort ends it). */
  longMusic?: boolean;
  noSpotify?: boolean;
  badSite?: string;
}
function setup(o: Options = {}) {
  const calls: string[] = [];
  const spoken: string[] = [];
  const said: string[] = [];
  const audits: VoiceEventDetail['routine'][] = [];
  const running: (string | undefined)[] = [];
  const specs: SessionSpec[] = [];
  const skillRuns: { name: string; projectRoot: string; args?: string | undefined }[] = [];
  const levels: string[] = [];
  const clock = new FakeClock();
  const held = new Map<string, () => void>();
  const release = (name: string) => held.get(name)?.();
  const call = async <T>(name: string, value: T): Promise<T> => {
    calls.push(name);
    if (o.reject?.has(name)) throw new Error(`${name} failed`);
    if (o.hang?.has(name)) return new Promise<T>(() => {});
    if (o.defer?.has(name)) return new Promise<T>((r) => void held.set(name, () => r(value)));
    return value;
  };
  const bridge: RoutineBridge = {
    sayRoutine: (t) => (said.push(t), call('sayRoutine', null)),
    listProjects: () => call('listProjects', [project]),
    listTasks: () => call('listTasks', [task(1), task(2, 9)]),
    listBrainRequests: () => call('listBrainRequests', [{}]),
    listSessions: () => call('listSessions', []),
    getAutonomy: () => call('getAutonomy', { global: o.autonomy ?? 'perguntar', projects: {} }),
    setAutonomy: (l) => (levels.push(l), call('setAutonomy', undefined)),
    spawnSession: (s) => (specs.push(s), call('spawnSession', {})),
    newConversation: () => call('newConversation', undefined),
    runSkill: async (q) => {
      skillRuns.push(q);
      calls.push('runSkill');
      if (o.skillFail === 'skill_unknown' || o.skillFail === 'skill_unavailable' || o.skillFail === 'monitor_busy') throw new SkillRoutineError(o.skillFail);
      if (o.skillFail === 'other') throw new Error('daemon caiu');
      return {};
    },
  };
  const voice: RoutineVoice = {
    isAvailable: () => o.available ?? true,
    speak: (t) => {
      calls.push('speak');
      if (o.speakOk === false) return false;
      spoken.push(t);
      return true;
    },
    setEnabled: async (on) => void calls.push(`setEnabled:${on}`),
    setMuted: async (on) => void calls.push(`setMuted:${on}`),
  };
  const saidOnScreen: string[] = [];
  const world: RoutineWorld = {
    playMusic: (a, signal) => {
      calls.push(`music:${a.seconds}`);
      if (o.noSpotify) return Promise.resolve(false);
      if (!o.longMusic) return Promise.resolve(true);
      return new Promise((resolve) => signal.addEventListener('abort', () => (calls.push('music paused'), resolve(true)), { once: true }));
    },
    openSite: async (url) => {
      calls.push(`open:${url}`);
      if (url === o.badSite) throw new Error('no browser');
    },
    news: async () => {
      calls.push('news');
      if (o.reject?.has('news')) throw new Error('news failed');
      return o.news ?? { lines: ['Manchete um.', 'Manchete dois.'], partial: false };
    },
    userName: () => call('userName', o.name ?? 'Ana'),
  };
  const runner = new RoutineRunner({
    bridge,
    voice,
    world,
    onSaid: (t) => void saidOnScreen.push(t),
    focusTask: (id) => (calls.push(`focusTask:${id}`), o.focusOk ?? true),
    clock,
    audit: (d) => {
      audits.push(d);
      if (o.throwOnAudit) throw new Error('audit sink down');
    },
    onRunning: (id) => {
      running.push(id);
      if (o.throwOnRunning) throw new Error('island gone');
    },
    log: () => {},
    ...(o.budgetMs !== undefined ? { budgetMs: o.budgetMs } : {}),
    ...(o.platform !== undefined ? { platform: o.platform } : {}),
  });
  return { runner, calls, spoken, said, audits, running, specs, skillRuns, levels, clock, release, saidOnScreen };
}

describe('RoutineRunner (spec §1/§5: in order, one at a time, stop at the first failure, 60 s budget)', () => {
  it('runs the actions in order and audits one routine event with the count (never a text)', async () => {
    const t = setup();
    expect(t.runner.enqueue(routine('a', [{ kind: 'speak', text: 'Pois não.' }, { kind: 'briefing' }, { kind: 'new_conversation' }]), 'claps3')).toBe(true);
    expect(t.running).toEqual(['a']);
    expect(t.runner.running).toBe('a');
    await settle();
    expect(t.spoken[0]).toBe('Pois não.');
    expect(t.spoken[1]).toContain('Bom dia.');
    expect(t.calls.at(-1)).toBe('newConversation');
    expect(t.audits).toEqual([{ trigger: 'claps3', actions: 3, ok: true }]);
    expect(t.running).toEqual(['a', undefined]);
    expect(t.runner.running).toBeUndefined();
    expect(JSON.stringify(t.audits)).not.toContain('Pois');
  });

  it('stops at the first failure: failedAt is the index, later actions never run', async () => {
    const t = setup({ reject: new Set(['newConversation']) });
    t.runner.enqueue(routine('a', [{ kind: 'speak', text: 'oi' }, { kind: 'new_conversation' }, { kind: 'brain_say', text: 'nunca' }]), 'manual');
    await settle();
    expect(t.audits).toEqual([{ trigger: 'manual', actions: 3, ok: false, failedAt: 1, code: 'send_failed' }]);
    expect(t.said).toEqual([]);
  });

  it('the voice off: speak and briefing are voice_off notes and the routine goes on (ok with the code)', async () => {
    const t = setup({ available: false });
    t.runner.enqueue(routine('a', [{ kind: 'speak', text: 'oi' }, { kind: 'briefing' }, { kind: 'new_conversation' }]), 'start');
    await settle();
    expect(t.spoken).toEqual([]);
    expect(t.calls).toContain('newConversation');
    expect(t.audits).toEqual([{ trigger: 'start', actions: 3, ok: true, code: 'voice_off' }]);
  });

  it('the voice on but nothing queued: speak_failed stops the routine', async () => {
    const t = setup({ speakOk: false });
    t.runner.enqueue(routine('a', [{ kind: 'speak', text: 'oi' }, { kind: 'new_conversation' }]), 'phrase');
    await settle();
    expect(t.audits).toEqual([{ trigger: 'phrase', actions: 2, ok: false, failedAt: 0, code: 'speak_failed' }]);
    expect(t.calls).not.toContain('newConversation');
  });

  it('briefing with a failed listing: spoken anyway, briefing_partial as the code', async () => {
    const t = setup({ reject: new Set(['listTasks']) });
    t.runner.enqueue(routine('a', [{ kind: 'briefing' }]), 'daily');
    await settle();
    expect(t.spoken[0]).toContain('pedido aguardando');
    expect(t.audits).toEqual([{ trigger: 'daily', actions: 1, ok: true, code: 'briefing_partial' }]);
  });

  it('lower_autonomy: lower sends set_autonomy; equal is a no-op; higher is refused before any send (autonomy_raise)', async () => {
    const lower = setup({ autonomy: 'automatico' });
    lower.runner.enqueue(routine('a', [{ kind: 'lower_autonomy', level: 'perguntar' }]), 'manual');
    await settle();
    expect(lower.levels).toEqual(['perguntar']);
    expect(lower.audits).toEqual([{ trigger: 'manual', actions: 1, ok: true }]);
    const same = setup({ autonomy: 'perguntar' });
    same.runner.enqueue(routine('a', [{ kind: 'lower_autonomy', level: 'perguntar' }]), 'manual');
    await settle();
    expect(same.levels).toEqual([]);
    expect(same.audits).toEqual([{ trigger: 'manual', actions: 1, ok: true }]);
    const raise = setup({ autonomy: 'perguntar' });
    raise.runner.enqueue(routine('a', [{ kind: 'lower_autonomy', level: 'autonomo_total' }, { kind: 'speak', text: 'nunca' }]), 'manual');
    await settle();
    expect(raise.levels).toEqual([]);
    expect(raise.calls).not.toContain('setAutonomy');
    expect(raise.spoken).toEqual([]);
    expect(raise.audits).toEqual([{ trigger: 'manual', actions: 2, ok: false, failedAt: 0, code: 'autonomy_raise' }]);
  });

  it('open_project with a preset spawns that kind of session, named by it; without one it stays Claude Code', async () => {
    const t = setup({ platform: 'win32' });
    t.runner.enqueue(routine('a', [{ kind: 'open_project', projectId: 'c:\\work\\app', preset: 'codex' }]), 'manual');
    await settle();
    expect(t.specs).toEqual([{ kind: 'pty', preset: 'codex', projectRoot: 'C:\\Work\\App', title: 'Codex · app' }]);
  });

  it('open_project: a registered root spawns a Claude Code session (pty/claude, the real root); an unknown one is project_unknown', async () => {
    const t = setup({ platform: 'win32' });
    t.runner.enqueue(routine('a', [{ kind: 'open_project', projectId: 'c:\\work\\app' }]), 'manual');
    await settle();
    expect(t.specs).toEqual([{ kind: 'pty', preset: 'claude', projectRoot: 'C:\\Work\\App', title: 'Claude Code · app' }]);
    const u = setup({ platform: 'win32' });
    u.runner.enqueue(routine('a', [{ kind: 'open_project', projectId: 'c:\\other' }]), 'manual');
    await settle();
    expect(u.specs).toEqual([]);
    expect(u.audits).toEqual([{ trigger: 'manual', actions: 1, ok: false, failedAt: 0, code: 'project_unknown' }]);
  });

  it('focus_task: an active task reaches the renderer; an archived or unknown one is task_unknown; a refused send is send_failed', async () => {
    const t = setup();
    t.runner.enqueue(routine('a', [{ kind: 'focus_task', taskId: 1 }]), 'manual');
    await settle();
    expect(t.calls).toContain('focusTask:1');
    expect(t.audits.at(-1)).toEqual({ trigger: 'manual', actions: 1, ok: true });
    for (const id of [2, 7]) {
      const u = setup();
      u.runner.enqueue(routine('a', [{ kind: 'focus_task', taskId: id }]), 'manual');
      await settle();
      expect(u.calls.some((c) => c.startsWith('focusTask'))).toBe(false);
      expect(u.audits.at(-1)).toEqual({ trigger: 'manual', actions: 1, ok: false, failedAt: 0, code: 'task_unknown' });
    }
    const v = setup({ focusOk: false });
    v.runner.enqueue(routine('a', [{ kind: 'focus_task', taskId: 1 }]), 'manual');
    await settle();
    expect(v.audits.at(-1)).toEqual({ trigger: 'manual', actions: 1, ok: false, failedAt: 0, code: 'send_failed' });
  });

  it('voice and brain_say: the voice ports; brain_say goes through sayRoutine (origin routine, not sayVoice)', async () => {
    const t = setup();
    t.runner.enqueue(routine('a', [{ kind: 'voice', enabled: true }, { kind: 'voice', muted: false }, { kind: 'brain_say', text: 'resuma o dia' }]), 'manual');
    await settle();
    expect(t.calls).toEqual(expect.arrayContaining(['setEnabled:true', 'setMuted:false', 'sayRoutine']));
    expect(t.said).toEqual(['resuma o dia']);
    expect(t.audits).toEqual([{ trigger: 'manual', actions: 3, ok: true }]);
  });

  it('brain_say never confirms nor refuses: a confirmo/recuso text (any spelling) is refused BEFORE sayRoutine, confirm_refused', async () => {
    for (const text of ['confirmo 3', 'Recuso #3', '  CONFIRMO 3 destrutivo', 'confirmo 3', '#recuso três']) {
      const t = setup();
      t.runner.enqueue(routine('a', [{ kind: 'speak', text: 'oi' }, { kind: 'brain_say', text }, { kind: 'new_conversation' }]), 'manual');
      await settle();
      // nothing reached the daemon: the text was never sent, and the routine stopped there
      expect(t.said, text).toEqual([]);
      expect(t.calls, text).toEqual(['speak']);
      expect(t.audits, text).toEqual([{ trigger: 'manual', actions: 3, ok: false, failedAt: 1, code: 'confirm_refused' }]);
    }
  });

  it('a second arrival of a running (or queued) routine is skipped_busy; different routines queue in order', async () => {
    const t = setup({ hang: new Set(['sayRoutine']) });
    t.runner.enqueue(routine('a', [{ kind: 'brain_say', text: 'x' }]), 'phrase');
    expect(t.runner.enqueue(routine('a', [{ kind: 'brain_say', text: 'x' }]), 'manual')).toBe(false);
    expect(t.runner.enqueue(routine('b', [{ kind: 'speak', text: 'b' }]), 'manual')).toBe(true);
    expect(t.runner.enqueue(routine('b', [{ kind: 'speak', text: 'b' }]), 'claps3')).toBe(false);
    await settle();
    expect(t.audits).toEqual([
      { trigger: 'manual', actions: 1, ok: false, code: 'skipped_busy' },
      { trigger: 'claps3', actions: 1, ok: false, code: 'skipped_busy' },
    ]);
    expect(t.spoken).toEqual([]);
    // the budget ends routine a; b then runs
    t.clock.advance(60_000);
    await settle();
    expect(t.audits.slice(2)).toEqual([
      { trigger: 'phrase', actions: 1, ok: false, failedAt: 0, code: 'timeout' },
      { trigger: 'manual', actions: 1, ok: true },
    ]);
    expect(t.spoken).toEqual(['b']);
    expect(t.running).toEqual(['a', undefined, 'b', undefined]);
  });

  it('the budget covers the whole routine: a slow second action times out at 60 s from the start', async () => {
    const t = setup({ hang: new Set(['newConversation']) });
    t.runner.enqueue(routine('a', [{ kind: 'speak', text: 'oi' }, { kind: 'new_conversation' }, { kind: 'speak', text: 'nunca' }]), 'start');
    await settle();
    t.clock.advance(59_999);
    await settle();
    expect(t.audits).toEqual([]);
    t.clock.advance(1);
    await settle();
    expect(t.audits).toEqual([{ trigger: 'start', actions: 3, ok: false, failedAt: 1, code: 'timeout' }]);
    expect(t.spoken).toEqual(['oi']);
  });

  it('close() drops the queue; a running routine ends without a later audit of what it never did', async () => {
    const t = setup({ hang: new Set(['sayRoutine']) });
    t.runner.enqueue(routine('a', [{ kind: 'brain_say', text: 'x' }]), 'manual');
    t.runner.enqueue(routine('b', [{ kind: 'speak', text: 'b' }]), 'manual');
    t.runner.close();
    t.clock.advance(60_000);
    await settle();
    expect(t.spoken).toEqual([]);
    expect(t.audits).toEqual([]);
    // never an onRunning(undefined) after close
    expect(t.running).toEqual(['a']);
    expect(t.runner.running).toBeUndefined();
    expect(t.runner.enqueue(routine('c', [{ kind: 'speak', text: 'c' }]), 'manual')).toBe(false);
  });

  it('after the budget fires, a late getAutonomy never leads to a setAutonomy', async () => {
    const t = setup({ autonomy: 'automatico', defer: new Set(['getAutonomy']) });
    t.runner.enqueue(routine('a', [{ kind: 'lower_autonomy', level: 'perguntar' }]), 'manual');
    await settle();
    t.clock.advance(60_000);
    await settle();
    expect(t.audits).toEqual([{ trigger: 'manual', actions: 1, ok: false, failedAt: 0, code: 'timeout' }]);
    t.release('getAutonomy');
    await settle();
    expect(t.levels).toEqual([]);
    expect(t.calls).not.toContain('setAutonomy');
  });

  it('after the budget fires, a late listProjects never spawns; a late briefing is never spoken', async () => {
    const t = setup({ platform: 'win32', defer: new Set(['listProjects']) });
    t.runner.enqueue(routine('a', [{ kind: 'open_project', projectId: 'c:\\work\\app' }]), 'manual');
    await settle();
    t.clock.advance(60_000);
    await settle();
    t.release('listProjects');
    await settle();
    expect(t.specs).toEqual([]);
    expect(t.audits).toEqual([{ trigger: 'manual', actions: 1, ok: false, failedAt: 0, code: 'timeout' }]);

    const b = setup({ defer: new Set(['listTasks']) });
    b.runner.enqueue(routine('a', [{ kind: 'briefing' }]), 'manual');
    b.runner.enqueue(routine('b', [{ kind: 'brain_say', text: 'x' }]), 'manual');
    await settle();
    b.clock.advance(60_000);
    await settle();
    b.release('listTasks');
    await settle();
    expect(b.spoken).toEqual([]);
    expect(b.audits).toEqual([
      { trigger: 'manual', actions: 1, ok: false, failedAt: 0, code: 'timeout' },
      { trigger: 'manual', actions: 1, ok: true },
    ]);
  });

  it('close() aborts the routine in flight: a late getAutonomy never leads to a setAutonomy', async () => {
    const t = setup({ autonomy: 'automatico', defer: new Set(['getAutonomy']) });
    t.runner.enqueue(routine('a', [{ kind: 'lower_autonomy', level: 'perguntar' }]), 'manual');
    await settle();
    t.runner.close();
    t.release('getAutonomy');
    await settle();
    expect(t.levels).toEqual([]);
    expect(t.audits).toEqual([]);
    expect(t.running).toEqual(['a']);
  });

  it('a throwing onRunning or audit never wedges the runner: the same routine runs again later', async () => {
    for (const o of [{ throwOnRunning: true }, { throwOnAudit: true }]) {
      const t = setup(o);
      t.runner.enqueue(routine('a', [{ kind: 'speak', text: 'um' }]), 'manual');
      await settle();
      expect(t.runner.running).toBeUndefined();
      expect(t.runner.enqueue(routine('a', [{ kind: 'speak', text: 'dois' }]), 'manual')).toBe(true);
      await settle();
      expect(t.spoken).toEqual(['um', 'dois']);
      expect(t.audits).toEqual([
        { trigger: 'manual', actions: 1, ok: true },
        { trigger: 'manual', actions: 1, ok: true },
      ]);
    }
  });

  it('run_skill: asks the daemon for the exact name, project (real root) and request; the skill is not waited for and nothing else is spawned', async () => {
    const t = setup({ platform: 'win32' });
    t.runner.enqueue(routine('a', [{ kind: 'run_skill', skill: 'eco', projectId: 'c:\\work\\app', args: 'resuma o dia' }, { kind: 'speak', text: 'depois' }]), 'manual');
    await settle();
    expect(t.skillRuns).toEqual([{ name: 'eco', projectRoot: 'C:\\Work\\App', args: 'resuma o dia' }]);
    expect(t.specs).toEqual([]);
    expect(t.spoken).toEqual(['depois']);
    expect(t.audits).toEqual([{ trigger: 'manual', actions: 2, ok: true }]);
    const u = setup({ platform: 'win32' });
    u.runner.enqueue(routine('a', [{ kind: 'run_skill', skill: 'eco', projectId: 'c:\\work\\app' }]), 'manual');
    await settle();
    expect(u.skillRuns).toEqual([{ name: 'eco', projectRoot: 'C:\\Work\\App' }]);
  });

  it('run_skill: an unknown or unavailable skill stops the routine with that code and the next actions do not run', async () => {
    for (const code of ['skill_unknown', 'skill_unavailable'] as const) {
      const t = setup({ skillFail: code });
      t.runner.enqueue(routine('a', [{ kind: 'run_skill', skill: 'eco', projectId: 'c:\\work\\app' }, { kind: 'speak', text: 'nunca' }]), 'manual');
      await settle();
      expect(t.spoken).toEqual([]);
      expect(t.audits).toEqual([{ trigger: 'manual', actions: 2, ok: false, failedAt: 0, code }]);
    }
    const other = setup({ skillFail: 'other' });
    other.runner.enqueue(routine('a', [{ kind: 'run_skill', skill: 'eco', projectId: 'c:\\work\\app' }]), 'manual');
    await settle();
    expect(other.audits).toEqual([{ trigger: 'manual', actions: 1, ok: false, failedAt: 0, code: 'send_failed' }]);
  });

  it('run_skill: another monitor running (monitor_busy) is audited as skipped_busy, the routine stops there (Lote G)', async () => {
    const t = setup({ skillFail: 'monitor_busy' });
    t.runner.enqueue(routine('a', [{ kind: 'run_skill', skill: 'monitor', projectId: 'c:\\work\\app', args: 'x: y' }, { kind: 'speak', text: 'nunca' }]), 'intervalo');
    await settle();
    expect(t.spoken).toEqual([]);
    expect(t.audits).toEqual([{ trigger: 'intervalo', actions: 2, ok: false, failedAt: 0, code: 'skipped_busy' }]);
  });

  it('run_skill: an unregistered project is project_unknown and the daemon is not asked; the audit never carries the skill name', async () => {
    const t = setup();
    t.runner.enqueue(routine('a', [{ kind: 'run_skill', skill: 'eco-secreto', projectId: 'c:\\other' }]), 'manual');
    await settle();
    expect(t.skillRuns).toEqual([]);
    expect(t.audits).toEqual([{ trigger: 'manual', actions: 1, ok: false, failedAt: 0, code: 'project_unknown' }]);
    expect(JSON.stringify(t.audits)).not.toContain('eco-secreto');
  });

  it('run_skill never touches the autonomy: no getAutonomy/setAutonomy call, and a following lower_autonomy still only lowers', async () => {
    const t = setup({ autonomy: 'perguntar' });
    t.runner.enqueue(routine('a', [{ kind: 'run_skill', skill: 'eco', projectId: 'c:\\work\\app' }]), 'manual');
    await settle();
    expect(t.calls).not.toContain('getAutonomy');
    expect(t.calls).not.toContain('setAutonomy');
    const u = setup({ autonomy: 'perguntar' });
    u.runner.enqueue(routine('a', [{ kind: 'run_skill', skill: 'eco', projectId: 'c:\\work\\app' }, { kind: 'lower_autonomy', level: 'autonomo_total' }]), 'manual');
    await settle();
    expect(u.levels).toEqual([]);
    expect(u.audits.at(-1)).toEqual({ trigger: 'manual', actions: 2, ok: false, failedAt: 1, code: 'autonomy_raise' });
  });

  it('run_skill returns as soon as the daemon answered with the session (it never waits for the skill): the routine ends ok', async () => {
    const t = setup({ budgetMs: 1000 });
    t.runner.enqueue(routine('a', [{ kind: 'speak', text: 'um' }, { kind: 'run_skill', skill: 'eco', projectId: 'c:\\work\\app' }]), 'manual');
    await settle();
    expect(t.audits.at(-1)).toEqual({ trigger: 'manual', actions: 2, ok: true });
  });

  it('an action kind outside the closed list is never counted as done', async () => {
    const t = setup();
    t.runner.enqueue(routine('a', [{ kind: 'shell', cmd: 'x' } as unknown as RoutineAction, { kind: 'speak', text: 'nunca' }]), 'manual');
    await settle();
    expect(t.spoken).toEqual([]);
    expect(t.audits).toEqual([{ trigger: 'manual', actions: 2, ok: false, failedAt: 0, code: 'send_failed' }]);
  });
});

describe('Modo Jarvis (music, greeting, sites, headlines)', () => {
  const jarvis = (): Routine => ({ ...JARVIS_ROUTINE });

  it('runs the ready-made routine in order: music, greeting with the name, sites, headlines, the day without a second greeting', async () => {
    const t = setup();
    t.runner.enqueue(jarvis(), 'claps3');
    await settle();
    expect(t.calls.filter((c) => c.startsWith('music') || c.startsWith('open') || c === 'news')).toEqual(['news', 'music:15', 'open:https://endtimes.live/', 'open:https://jornalbitcoin.com.br/', 'open:https://gasnow.tools/']);
    expect(t.spoken.slice(0, 3)).toEqual(['Bom dia, Ana.', 'Manchete um.', 'Manchete dois.']);
    expect(t.spoken[3]).toMatch(/^Você tem 1 tarefa ativa/);
    expect(t.audits).toEqual([{ trigger: 'claps3', actions: 5, ok: true }]);
  });

  it('greets without a name when there is none, or when it cannot be read', async () => {
    for (const o of [{ name: '' }, { reject: new Set(['userName']) }]) {
      const t = setup(o);
      t.runner.enqueue(routine('a', [{ kind: 'greet' }]), 'manual');
      await settle();
      expect(t.spoken).toEqual(['Bom dia.']);
    }
  });

  it('"Parar" during the music: the music pauses, nothing else runs, the ones waiting are dropped, the audit says stopped', async () => {
    const t = setup({ longMusic: true });
    t.runner.enqueue(jarvis(), 'claps3');
    t.runner.enqueue(routine('b', [{ kind: 'speak', text: 'B' }]), 'manual');
    await settle();
    expect(t.calls).toContain('music:15');
    t.runner.stop();
    await settle();
    expect(t.calls).toContain('music paused');
    expect(t.spoken).toEqual([]);
    expect(t.calls.some((c) => c.startsWith('open:'))).toBe(false);
    expect(t.audits).toEqual([{ trigger: 'claps3', actions: 5, ok: false, failedAt: 0, code: 'stopped' }]);
    expect(t.runner.running).toBeUndefined();
    // the runner is free again
    expect(t.runner.enqueue(routine('c', [{ kind: 'speak', text: 'C' }]), 'manual')).toBe(true);
    await settle();
    expect(t.spoken).toEqual(['C']);
  });

  it('the budget and the app closing pause the music too', async () => {
    for (const end of ['budget', 'close'] as const) {
      const t = setup({ longMusic: true, budgetMs: 1_000 });
      t.runner.enqueue(jarvis(), 'manual');
      await settle();
      if (end === 'budget') t.clock.advance(1_000);
      else t.runner.close();
      await settle();
      expect(t.calls).toContain('music paused');
    }
  });

  it('without Spotify, with a site that does not open or a source down, the rest still runs and the first note is audited', async () => {
    const t = setup({ noSpotify: true, badSite: 'https://endtimes.live/', news: { lines: ['Manchete um.'], partial: true } });
    t.runner.enqueue(jarvis(), 'manual');
    await settle();
    expect(t.spoken).toHaveLength(3);
    expect(t.calls).toContain('open:https://gasnow.tools/');
    expect(t.audits).toEqual([{ trigger: 'manual', actions: 5, ok: true, code: 'music_unavailable' }]);
    const s = setup({ badSite: 'https://endtimes.live/' });
    s.runner.enqueue(jarvis(), 'manual');
    await settle();
    expect(s.audits[0]).toMatchObject({ ok: true, code: 'sites_failed' });
    const n = setup({ reject: new Set(['news']) });
    n.runner.enqueue(jarvis(), 'manual');
    await settle();
    expect(n.audits[0]).toMatchObject({ ok: true, code: 'news_partial' });
  });

  it('with the voice off nothing is spoken, but the screen gets every line; a new run starts it empty', async () => {
    const t = setup({ available: false });
    t.runner.enqueue(jarvis(), 'manual');
    await settle();
    expect(t.spoken).toEqual([]);
    expect(t.audits).toEqual([{ trigger: 'manual', actions: 5, ok: true, code: 'voice_off' }]);
    expect(t.saidOnScreen[0]).toBe('');
    expect(t.saidOnScreen.at(-1)!.split('\n').slice(0, 3)).toEqual(['Bom dia, Ana.', 'Manchete um.', 'Manchete dois.']);
    t.runner.enqueue(routine('b', [{ kind: 'new_conversation' }]), 'manual');
    await settle();
    expect(t.saidOnScreen.at(-1)).toBe('');
  });
});
