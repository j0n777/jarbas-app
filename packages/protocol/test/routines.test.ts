import { describe, expect, it } from 'vitest';
import {
  JARVIS_ROUTINE,
  spotifyTrackId,
  COMPATIBLE_PROTOCOL_VERSIONS,
  PROTOCOL_VERSION,
  ROUTINE_ACTIONS_MAX,
  ROUTINE_ACTION_KINDS,
  ROUTINES_MAX,
  Routine,
  RoutineAction,
  RoutineCode,
  RoutineInput,
  RoutineTrigger,
  RoutineTriggerSource,
  RoutinesRendererRequest,
  RoutinesState,
  VOICE_EVENT_DETAIL,
  VoiceEventMessage,
  VoiceEventName,
} from '../src/index';

const ok = <T>(s: { safeParse(v: unknown): { success: boolean } }, v: T) => s.safeParse(v).success;
const routine = {
  id: 'bom-dia-jarbas',
  name: 'Bom dia, Jarbas',
  enabled: false,
  trigger: { kind: 'phrase', text: 'bom dia Jarbas' },
  actions: [{ kind: 'briefing' }],
};

describe('protocol v8 (Plan 3R)', () => {
  it('is version 8 and still speaks to v5, v6 and v7 clients', () => {
    expect(PROTOCOL_VERSION).toBe(9);
    expect(COMPATIBLE_PROTOCOL_VERSIONS).toEqual([5, 6, 7, 8, 9]);
  });

  it('Routine: strict, bounded, lastRunAt optional; RoutineInput never carries lastRunAt', () => {
    expect(ok(Routine, routine)).toBe(true);
    expect(ok(Routine, { ...routine, lastRunAt: 1_700_000_000_000 })).toBe(true);
    expect(ok(RoutineInput, routine)).toBe(true);
    expect(ok(RoutineInput, { ...routine, lastRunAt: 1 })).toBe(false);
    expect(ok(Routine, { ...routine, id: 'Bom Dia' })).toBe(false);
    expect(ok(Routine, { ...routine, id: 'a'.repeat(33) })).toBe(false);
    expect(ok(Routine, { ...routine, name: '' })).toBe(false);
    expect(ok(Routine, { ...routine, name: 'x'.repeat(61) })).toBe(false);
    expect(ok(Routine, { ...routine, actions: [] })).toBe(false);
    expect(ok(Routine, { ...routine, actions: Array.from({ length: ROUTINE_ACTIONS_MAX + 1 }, () => ({ kind: 'briefing' })) })).toBe(false);
    expect(ok(Routine, { ...routine, shell: 'rm -rf /' })).toBe(false);
    expect(ROUTINES_MAX).toBe(20);
  });

  it('open_project takes an optional preset from the closed list; a stored action without it parses unchanged', () => {
    const plain = { kind: 'open_project', projectId: 'c:/x' };
    expect(RoutineAction.parse(plain)).toStrictEqual(plain);
    expect(RoutineAction.parse({ ...plain, preset: 'codex' })).toStrictEqual({ ...plain, preset: 'codex' });
    expect(ok(RoutineAction, { ...plain, preset: 'cmd.exe' })).toBe(false);
    expect(ok(RoutineAction, { ...plain, preset: '' })).toBe(false);
  });

  it('triggers: the four kinds, strict', () => {
    expect(ok(RoutineTrigger, { kind: 'phrase', text: 'bom dia Jarbas' })).toBe(true);
    expect(ok(RoutineTrigger, { kind: 'phrase', text: '' })).toBe(false);
    expect(ok(RoutineTrigger, { kind: 'phrase', text: 'x'.repeat(61) })).toBe(false);
    expect(ok(RoutineTrigger, { kind: 'claps3' })).toBe(true);
    expect(ok(RoutineTrigger, { kind: 'claps2' })).toBe(false);
    expect(ok(RoutineTrigger, { kind: 'daily', hour: 8, minute: 0 })).toBe(true);
    expect(ok(RoutineTrigger, { kind: 'daily', hour: 24, minute: 0 })).toBe(false);
    expect(ok(RoutineTrigger, { kind: 'daily', hour: 8, minute: 60 })).toBe(false);
    expect(ok(RoutineTrigger, { kind: 'daily', hour: 8.5, minute: 0 })).toBe(false);
    expect(ok(RoutineTrigger, { kind: 'start' })).toBe(true);
    expect(ok(RoutineTrigger, { kind: 'network', host: 'x' })).toBe(false);
  });

  it('actions: exactly the closed list of the spec, strict', () => {
    const good = [
      { kind: 'speak', text: 'Pois não.' },
      { kind: 'briefing' },
      { kind: 'open_project', projectId: 'c:\\work\\app' },
      { kind: 'focus_task', taskId: 3 },
      { kind: 'lower_autonomy', level: 'planejar' },
      { kind: 'voice', enabled: true },
      { kind: 'voice', muted: false },
      { kind: 'new_conversation' },
      { kind: 'brain_say', text: 'resuma o dia' },
      { kind: 'run_skill', skill: 'eco', projectId: 'c:\work\app' },
      { kind: 'run_skill', skill: 'eco', projectId: 'c:\work\app', args: 'a'.repeat(200) },
    ];
    for (const a of good) expect(ok(RoutineAction, a), JSON.stringify(a)).toBe(true);
    const bad = [
      { kind: 'speak', text: '' },
      { kind: 'speak', text: 'x'.repeat(201) },
      { kind: 'brain_say', text: 'x'.repeat(501) },
      { kind: 'voice' },
      { kind: 'open_project', projectId: '' },
      { kind: 'focus_task', taskId: 0 },
      { kind: 'lower_autonomy', level: 'deus' },
      { kind: 'raise_autonomy', level: 'autonomo_total' },
      { kind: 'send_input', sessionId: 's', text: 'x' },
      { kind: 'shell', command: 'dir' },
      { kind: 'brain_confirm', requestId: 'r' },
      { kind: 'briefing', text: 'x' },
      { kind: 'run_skill', skill: '../eco', projectId: 'c:\p' },
      { kind: 'run_skill', skill: 'Eco', projectId: 'c:\p' },
      { kind: 'run_skill', skill: 'eco', projectId: '' },
      { kind: 'run_skill', skill: 'eco', projectId: 'c:\p', args: 'a'.repeat(201) },
      { kind: 'run_skill', skill: 'eco', projectId: 'c:\p', args: '' },
      { kind: 'run_skill', skill: 'eco', projectId: 'c:\p', args: 'diga "oi"' },
      { kind: 'run_skill', skill: 'eco', projectId: 'c:\p', args: '100%' },
      { kind: 'run_skill', skill: 'eco', projectId: 'c:\p', args: 'rode !ls' },
      { kind: 'run_skill', skill: 'eco', projectId: 'c:\p', args: 'a' + String.fromCharCode(10) + 'b' },
      { kind: 'run_skill', skill: 'eco', projectId: 'c:\p', args: 'a' + String.fromCharCode(0) + 'b' },
      { kind: 'run_skill', skill: 'eco', projectId: 'c:\p', hash: 'x' },
      { kind: 'run_skill', projectId: 'c:\p' },
    ];
    for (const a of bad) expect(ok(RoutineAction, a), JSON.stringify(a)).toBe(false);
    expect(RoutineAction.options.map((o) => o.shape.kind.value)).toEqual(['speak', 'briefing', 'recap', 'open_project', 'focus_task', 'lower_autonomy', 'voice', 'new_conversation', 'brain_say', 'run_skill', 'greet', 'music', 'open_sites', 'news']);
  });

  it('an old routine (no run_skill) still parses; a routine with run_skill parses; the cap of 8 actions holds', () => {
    expect(ok(Routine, routine)).toBe(true);
    expect(ok(Routine, { ...routine, actions: [{ kind: 'run_skill', skill: 'eco', projectId: 'c:\p' }] })).toBe(true);
    expect(ok(Routine, { ...routine, actions: Array.from({ length: 9 }, () => ({ kind: 'run_skill', skill: 'eco', projectId: 'c:\p' })) })).toBe(false);
    expect(ROUTINE_ACTION_KINDS).toEqual(['speak', 'briefing', 'recap', 'open_project', 'focus_task', 'lower_autonomy', 'voice', 'new_conversation', 'brain_say', 'run_skill', 'greet', 'music', 'open_sites', 'news']);
  });

  it('renderer messages: routines_set carries a RoutineInput; delete/run carry an id; nothing else', () => {
    expect(ok(RoutinesRendererRequest, { type: 'routines_set', routine })).toBe(true);
    expect(ok(RoutinesRendererRequest, { type: 'routines_set', routine: { ...routine, lastRunAt: 5 } })).toBe(false);
    expect(ok(RoutinesRendererRequest, { type: 'routines_delete', id: 'bom-dia-jarbas' })).toBe(true);
    expect(ok(RoutinesRendererRequest, { type: 'routines_run', id: 'bom-dia-jarbas' })).toBe(true);
    expect(ok(RoutinesRendererRequest, { type: 'routines_run', id: 'bom-dia-jarbas', now: true })).toBe(false);
    expect(ok(RoutinesRendererRequest, { type: 'routines_import', file: 'x.json' })).toBe(false);
    expect(ok(RoutinesState, { routines: [routine], running: 'bom-dia-jarbas' })).toBe(true);
    expect(ok(RoutinesState, { routines: Array.from({ length: 21 }, (_, i) => ({ ...routine, id: `r-${i}` })) })).toBe(false);
  });

  it('voice_event routine: codes and counters only; wake gains claps 3 / ignored', () => {
    expect(VoiceEventName.options).toContain('routine');
    expect(RoutineTriggerSource.options).toEqual(['phrase', 'claps3', 'daily', 'start', 'intervalo', 'chegada', 'manual']);
    expect(RoutineCode.options).toEqual(['voice_off', 'autonomy_raise', 'project_unknown', 'task_unknown', 'send_failed', 'speak_failed', 'timeout', 'skipped_busy', 'briefing_partial', 'confirm_refused', 'skill_unknown', 'skill_unavailable', 'stopped', 'music_unavailable', 'sites_failed', 'news_partial']);
    expect(ok(VOICE_EVENT_DETAIL.routine, { trigger: 'manual', actions: 1, ok: false, failedAt: 0, code: 'confirm_refused' })).toBe(true);
    const d = VOICE_EVENT_DETAIL.routine;
    expect(ok(d, { trigger: 'claps3', actions: 2, ok: true })).toBe(true);
    expect(ok(d, { trigger: 'phrase', actions: 1, ok: true, code: 'briefing_partial' })).toBe(true);
    expect(ok(d, { trigger: 'manual', actions: 3, ok: false, failedAt: 1, code: 'autonomy_raise' })).toBe(true);
    expect(ok(d, { trigger: 'daily', actions: 1, ok: false, failedAt: 0, code: 'timeout' })).toBe(true);
    expect(ok(d, { trigger: 'phrase', actions: 1, ok: true, name: 'Bom dia' })).toBe(false);
    expect(ok(d, { trigger: 'phrase', actions: 1, ok: true, text: 'bom dia jarbas' })).toBe(false);
    expect(ok(d, { trigger: 'voice', actions: 1, ok: true })).toBe(false);
    expect(ok(d, { trigger: 'phrase', actions: 9, ok: true })).toBe(false);
    expect(ok(d, { trigger: 'phrase', actions: 1, ok: false, failedAt: 0, code: 'shell' })).toBe(false);
    const w = VOICE_EVENT_DETAIL.wake;
    expect(ok(w, { by: 'clap' })).toBe(true);
    expect(ok(w, { by: 'clap', claps: 3 })).toBe(true);
    expect(ok(w, { by: 'clap', claps: 3, ignored: true })).toBe(true);
    expect(ok(w, { by: 'clap', claps: 2 })).toBe(false);
    expect(ok(w, { by: 'clap', ignored: false })).toBe(false);
    const msg = (event: string, detail: unknown) => ok(VoiceEventMessage, { type: 'voice_event', reqId: 'r', event, detail });
    expect(msg('routine', { trigger: 'start', actions: 1, ok: true })).toBe(true);
    expect(msg('routine', { by: 'clap' })).toBe(false);
    expect(msg('wake', { trigger: 'start', actions: 1, ok: true })).toBe(false);
  });
});

describe('protocol Lote G: interval trigger, monitor notice, OpenClaw source', () => {
  it('the interval trigger takes 5 to 1440 whole minutes and nothing else', () => {
    for (const minutes of [5, 60, 1440]) expect(ok(RoutineTrigger, { kind: 'intervalo', minutes })).toBe(true);
    for (const minutes of [4, 0, 1441, 5.5, -5, '10']) expect(ok(RoutineTrigger, { kind: 'intervalo', minutes })).toBe(false);
    expect(ok(RoutineTrigger, { kind: 'intervalo' })).toBe(false);
    expect(ok(RoutineTrigger, { kind: 'intervalo', minutes: 5, extra: 1 })).toBe(false);
  });
  it('the arrival trigger (camera) takes 1 to 48 whole hours and nothing else', () => {
    for (const awayHours of [1, 4, 48]) expect(ok(RoutineTrigger, { kind: 'chegada', awayHours })).toBe(true);
    for (const awayHours of [0, 49, 2.5, -1, '4']) expect(ok(RoutineTrigger, { kind: 'chegada', awayHours })).toBe(false);
    expect(ok(RoutineTrigger, { kind: 'chegada' })).toBe(false);
    expect(ok(RoutineTrigger, { kind: 'chegada', awayHours: 4, extra: 1 })).toBe(false);
  });
  it('a routine carries nextRunAt and runs (main writes them); the renderer input refuses both', () => {
    const r = { ...routine, trigger: { kind: 'intervalo', minutes: 5 }, nextRunAt: 10, runs: { day: '2026-12-01', n: 3 } };
    expect(ok(Routine, r)).toBe(true);
    expect(ok(RoutineInput, r)).toBe(false);
    const { nextRunAt: _a, runs: _b, ...input } = r;
    expect(ok(RoutineInput, input)).toBe(true);
    expect(ok(Routine, { ...r, runs: { day: 'ontem', n: 1 } })).toBe(false);
  });
  it('monitor_notice is a strict, bounded server message; skills may be embutida; OpenClaw is a valid GitHub source', async () => {
    const { ServerMessage, SkillOrigin, OPENCLAW_SOURCE, SkillSource } = await import('../src/index');
    expect(ok(ServerMessage, { type: 'monitor_notice', name: 'preco', text: 'caiu' })).toBe(true);
    expect(ok(ServerMessage, { type: 'monitor_notice', name: 'preco', text: '' })).toBe(false);
    expect(ok(ServerMessage, { type: 'monitor_notice', name: 'preco', text: 'x'.repeat(401) })).toBe(false);
    expect(ok(ServerMessage, { type: 'monitor_notice', name: 'preco', text: 'a', extra: 1 })).toBe(false);
    expect(SkillOrigin.options).toContain('embutida');
    expect(ok(SkillSource, { kind: 'github', ...OPENCLAW_SOURCE })).toBe(true);
  });
});

describe('Modo Jarvis: music, greeting, sites and headlines', () => {
  const action = (a: unknown) => RoutineAction.safeParse(a).success;

  it('the ready-made routine is valid and starts with three claps', () => {
    expect(RoutineInput.safeParse(JARVIS_ROUTINE).success).toBe(true);
    expect(JARVIS_ROUTINE.trigger).toEqual({ kind: 'claps3' });
  });

  it('a Spotify link, URI or id gives the track id and nothing else', () => {
    const id = '08mG3Y1vljYA6bvDt4Wqkj';
    for (const s of [id, ` ${id} `, `spotify:track:${id}`, `https://open.spotify.com/track/${id}`, `https://open.spotify.com/intl-pt/track/${id}?si=abc#x`]) expect(spotifyTrackId(s)).toBe(id);
    for (const s of ['', 'Back in Black', `${id}x`, `https://open.spotify.com/album/${id}`, `https://mau.example/track/${id}`, `spotify:track:${id}&calc`, `http://open.spotify.com/track/${id}`]) expect(spotifyTrackId(s), s).toBeUndefined();
  });

  it('sites are https with a real host and no credentials, five at most', () => {
    const open = (...urls: string[]) => action({ kind: 'open_sites', urls });
    expect(open('https://endtimes.live/', 'https://a.b/c?d=1')).toBe(true);
    for (const u of ['http://a.b', 'file:///c:/x', 'javascript:alert(1)', 'spotify:track:x', 'https://localhost/', 'https://u:p@a.b/', 'a.b', '']) expect(open(u), u).toBe(false);
    expect(open()).toBe(false);
    expect(open(...Array.from({ length: 6 }, () => 'https://a.b/'))).toBe(false);
  });

  it('music and news keep to their limits', () => {
    const track = JARVIS_ROUTINE.actions.find((a) => a.kind === 'music')!.track;
    expect([4, 5, 25, 26, 7.5].map((seconds) => action({ kind: 'music', track, seconds }))).toEqual([false, true, true, false, false]);
    expect(action({ kind: 'music', track: 'spotify:track:x', seconds: 10 })).toBe(false);
    expect([0, 1, 5, 6].map((items) => action({ kind: 'news', sources: ['gasnow'], items }))).toEqual([false, true, true, false]);
    expect(action({ kind: 'news', sources: ['endtimes'], items: 2 })).toBe(true);
    expect(action({ kind: 'news', sources: ['jornal_bitcoin', 'gasnow', 'endtimes'], items: 2 })).toBe(true);
    expect(action({ kind: 'news', sources: ['outro'], items: 2 })).toBe(false);
    // the built-in example keeps its own sources
    expect(JARVIS_ROUTINE.actions.find((a) => a.kind === 'news')).toMatchObject({ sources: ['jornal_bitcoin', 'gasnow'] });
    expect(action({ kind: 'news', sources: ['https://outro.example/feed'], items: 1 })).toBe(false);
    expect(action({ kind: 'news', sources: [], items: 1 })).toBe(false);
  });
});
