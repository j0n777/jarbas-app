/** Modo Jarvis in the renderer: what the "Modo Jarvis" button and the tutorial step send, decided from the routines in the state (pure). */
import { JARVIS_ROUTINE, ROUTINES_MAX, type Routine, type RoutineInput, type RoutinesState } from '@jarbas/protocol';
import { routineProblems } from '@jarbas/voice';
import type { RoutineActions } from './actions';
import { ROUTINE_PROBLEM_LABEL } from './model';

export const JARVIS_ID = JARVIS_ROUTINE.id;
/** The phrase that starts Modo Jarvis when the three claps belong to another routine. */
export const JARVIS_PHRASE = 'modo jarvis';
/** What main seeds as "Três palmas" (disabled): it may be replaced, because it only says "Pois não." and the briefing. */
const SAMPLE_CLAPS_ID = 'tres-palmas';
const SAMPLE_CLAPS: RoutineInput = { id: SAMPLE_CLAPS_ID, name: 'Três palmas', enabled: false, trigger: { kind: 'claps3' }, actions: [{ kind: 'speak', text: 'Pois não.' }, { kind: 'briefing' }] };

export const JARVIS_LIST_FULL = 'Já há 20 rotinas: apague uma para criar o Modo Jarvis.';

const stable = (v: unknown): string => (Array.isArray(v) ? `[${v.map(stable).join(',')}]` : v !== null && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}` : JSON.stringify(v));
/** The sample exactly as seeded: same content, off, never run. */
const isUntouchedSample = (r: Routine): boolean => r.lastRunAt === undefined && r.nextRunAt === undefined && r.runs === undefined && !r.enabled && stable({ ...r }) === stable(SAMPLE_CLAPS);

export const jarvisOf = (s: RoutinesState): Routine | undefined => s.routines.find((r) => r.id === JARVIS_ID);

/**
 * The routine to send (and the one to delete first, if any). An existing "modo-jarvis" keeps its content and only changes `enabled`.
 * A new one is JARVIS_ROUTINE on three claps; when another routine holds them: the untouched "Três palmas" sample is replaced,
 * anything else is never deleted and Modo Jarvis starts by the phrase "modo jarvis" instead.
 */
export function jarvisPlan(state: RoutinesState, enabled: boolean): { deleteId?: string; routine: RoutineInput } {
  const own = jarvisOf(state);
  if (own) {
    const { lastRunAt: _a, nextRunAt: _b, runs: _c, ...input } = own;
    return { routine: { ...input, enabled } };
  }
  const holder = state.routines.find((r) => r.trigger.kind === 'claps3');
  if (!holder) return { routine: { ...JARVIS_ROUTINE, enabled } };
  if (holder.id === SAMPLE_CLAPS_ID && isUntouchedSample(holder)) return { deleteId: SAMPLE_CLAPS_ID, routine: { ...JARVIS_ROUTINE, enabled } };
  return { routine: { ...JARVIS_ROUTINE, enabled, trigger: { kind: 'phrase', text: JARVIS_PHRASE } } };
}

/** Why the plan cannot be sent (a fixed PT-BR line), or undefined: full list without a delete, or a list problem (e.g. the phrase is taken). */
export function jarvisProblem(state: RoutinesState, plan: { deleteId?: string; routine: RoutineInput }): string | undefined {
  const others = state.routines.filter((r) => r.id !== plan.routine.id && r.id !== plan.deleteId);
  if (others.length >= ROUTINES_MAX) return JARVIS_LIST_FULL;
  const bad = routineProblems([...others, plan.routine]).find((p) => p.id === plan.routine.id || p.id === undefined);
  return bad ? ROUTINE_PROBLEM_LABEL[bad.code] : undefined;
}

/** Sends the plan: the delete first (it frees the three claps), then the routine. Main handles both in order. */
export function sendJarvisPlan(actions: Pick<RoutineActions, 'set' | 'delete'>, plan: { deleteId?: string; routine: RoutineInput }): void {
  if (plan.deleteId !== undefined) actions.delete(plan.deleteId);
  actions.set(plan.routine);
}
