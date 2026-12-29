import type { RoutineInput } from '@jarbas/protocol';
import type { JarbasApi } from '../../shared/ipc';

/** The "Rotinas" dialog's messages to main (Plan 3R): the only way a routine is created, edited, deleted or run by hand. */
export interface RoutineActions {
  /** Create or replace by id (never lastRunAt: main keeps its own). */
  set(routine: RoutineInput): void;
  delete(id: string): void;
  /** "Executar agora" (also for a disabled routine). */
  run(id: string): void;
  /** "Parar": the routine running now and the ones waiting (music and speech too). */
  stop(): void;
}

/** Fire-and-forget messages to main (validated by the preload: strict); the result comes back in routines_state. */
export const routineActions = (api: JarbasApi): RoutineActions => ({
  set: (routine) => api.send({ type: 'routines_set', routine }),
  delete: (id) => api.send({ type: 'routines_delete', id }),
  run: (id) => api.send({ type: 'routines_run', id }),
  stop: () => api.send({ type: 'routines_stop' }),
});
