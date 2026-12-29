import { type AutonomyLevel, type AutonomyState, type MissionCount, resolveSessionLevel } from '@jarbas/protocol';
import { isWindows, spawnRoot } from '../dialogs/validate';
import type { ProjectView, SessionView, UiState } from '../state/types';

/**
 * What each level does, for the cards of the Autonomia dialog. Each sentence follows the daemon's policy
 * (packages/brain policy.ts, packages/core permission-gate.ts); change them together.
 */
export const AUTONOMY_CARD: Readonly<Record<AutonomyLevel, string>> = {
  planejar: 'Só lê, anota e abre programas e links. Não mexe em sessões, não roda comandos e não manda nada a outros agentes.',
  perguntar: 'Pede o seu OK antes de cada comando, menos os que você liberou nas Regras do projeto.',
  automatico: 'Consulta o PC e manda pedidos a agentes sozinho. Pergunta antes de mudar o PC, parar suas sessões ou rodar comando não liberado.',
  autonomo_total: 'Roda quase tudo sem perguntar. Ainda pergunta no destrutivo, no ilegível e no que as travas protegem.',
};

/** The project's own level, else the global default (null: no project). */
export function effectiveLevel(a: AutonomyState, projectRoot: string | null): AutonomyLevel {
  return projectRoot !== null && Object.hasOwn(a.projects, projectRoot) ? a.projects[projectRoot]! : a.global;
}

/**
 * The level a session at `root` gets — the daemon's session rule (protocol resolveSessionLevel): exact own level, else
 * the deepest enclosing own level capped by the global default, else the global default. `own` overrides the project
 * levels (the dialog's "what if"). Display only: the daemon decides.
 */
export function levelAtRoot(
  a: AutonomyState,
  projects: readonly ProjectView[],
  root: string,
  own: Readonly<Record<string, AutonomyLevel>> = a.projects,
  windows = isWindows(),
): AutonomyLevel {
  return resolveSessionLevel(root, projects, own, a.global, { windows });
}

/** The level a registered project's own sessions get (at the root a new session of it runs in). */
export function projectSessionLevel(a: AutonomyState, projects: readonly ProjectView[], project: ProjectView, windows = isWindows()): AutonomyLevel {
  return levelAtRoot(a, projects, spawnRoot(project, windows), a.projects, windows);
}

/** The level shown on a session's window bar (the session rule); undefined until the daemon reported the levels. */
export function sessionLevel(
  state: Pick<UiState, 'autonomy' | 'projects'>,
  s: Pick<SessionView, 'projectRoot'>,
  windows = isWindows(),
): AutonomyLevel | undefined {
  if (!state.autonomy) return undefined;
  return levelAtRoot(state.autonomy, state.projects, s.projectRoot, state.autonomy.projects, windows);
}

/** The session's "Aprovação por missão" counts; undefined when the daemon reported none. */
export function sessionMission(state: Pick<UiState, 'autonomy'>, sessionId: string): MissionCount | undefined {
  const counts = state.autonomy?.missionCounts;
  return counts && Object.hasOwn(counts, sessionId) ? counts[sessionId] : undefined;
}

/**
 * Projects with their own "autônomo total" (the island warns about them even when the default is lower). Under the
 * session rule an own level always applies at the project's root, so these are exactly the registered projects whose
 * own sessions run in "autônomo total" by their own choice.
 */
export const totalOverrides = (a: AutonomyState): number => Object.values(a.projects).filter((l) => l === 'autonomo_total').length;
