import { z } from 'zod';

/** Autonomy levels (spec 3M §5.1), most restrictive first. */
export const AutonomyLevel = z.enum(['planejar', 'perguntar', 'automatico', 'autonomo_total']);
export type AutonomyLevel = z.infer<typeof AutonomyLevel>;
export const AUTONOMY_LEVELS: readonly AutonomyLevel[] = AutonomyLevel.options;
/** Every project follows this until the user picks another level (and a corrupt stored value reads as it). */
export const DEFAULT_AUTONOMY: AutonomyLevel = 'automatico';
export const AUTONOMY_LABEL: Readonly<Record<AutonomyLevel, string>> = {
  planejar: 'Planejar',
  perguntar: 'Perguntar',
  automatico: 'Automático',
  autonomo_total: 'Autônomo total',
};
/** Position in AUTONOMY_LEVELS: a higher rank lets more run without asking. */
export const autonomyRank = (level: AutonomyLevel): number => AUTONOMY_LEVELS.indexOf(level);
/** The audit rule of an action the level let run without a confirmation (spec §5.1). */
export const autonomyRule = (level: AutonomyLevel): string => `autonomy:${level}`;

/** The level that lets less run without asking (planejar < perguntar < automatico < autonomo_total). */
export function mostRestrictive(a: AutonomyLevel, b: AutonomyLevel): AutonomyLevel {
  return autonomyRank(a) <= autonomyRank(b) ? a : b;
}

/**
 * A root normalised lexically, never touching the filesystem nor the cwd: separators unified (Windows: `/` → `\`,
 * lowercased), repeated separators, `.` and trailing separators dropped, `..` folded. A relative root stays relative.
 */
export function lexicalRoot(root: string, windows: boolean): string {
  const sep = windows ? '\\' : '/';
  const s = windows ? root.split('/').join('\\').toLowerCase() : root;
  let prefix = '';
  let rest = s;
  if (windows && s.startsWith('\\\\')) {
    prefix = '\\\\';
    rest = s.slice(2);
  } else if (windows && s.length >= 2 && s[1] === ':') {
    prefix = `${s.slice(0, 2)}\\`;
    rest = s.slice(2);
  } else if (s.startsWith(sep)) {
    prefix = sep;
    rest = s.slice(1);
  }
  const parts: string[] = [];
  for (const part of rest.split(sep)) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return prefix + parts.join(sep);
}

/** What the session rule needs of a registered project (the daemon's Project and the renderer's ProjectView fit). */
export interface SessionLevelProject {
  /** Canonical root (the key of the project's own level). */
  root: string;
  realRoot?: string;
  displayRoot?: string;
}

export interface SessionLevelOptions {
  /** Windows roots: `\` separators, compared without case. */
  windows: boolean;
  /** How a root is normalised (default lexicalRoot); the daemon passes its normalizeRoot. */
  normalize?: (root: string) => string;
}

/**
 * The level a session at `sessionRoot` gets (spec 3M §5.1, Task 17 ruling F7, final-review I1/I3), lexically — no
 * filesystem. Every registered project is matched by its canonical, real and display roots:
 * - exact match with an own level: that level;
 * - otherwise, inside one or more (other) registered projects (separator boundary: `C:\proj2` is not under `C:\proj`):
 *   the deepest of them that has an own level gives it, capped by `global` (the more restrictive of the two); none
 *   has one: `global` (an exact match without an own level counts as inside the project: `global`);
 * - outside every registered project: `global`, but never above "perguntar".
 * The one rule shared by the Claude gate / claude preset mode, the brain policy, the autonomy service's risk check
 * and the interface (window bars, the autonomy dialog's warning).
 */
export function resolveSessionLevel(
  sessionRoot: string,
  projects: readonly SessionLevelProject[],
  own: Readonly<Record<string, AutonomyLevel>> | ((root: string) => AutonomyLevel | undefined),
  global: AutonomyLevel,
  options: SessionLevelOptions,
): AutonomyLevel {
  const sep = options.windows ? '\\' : '/';
  const normalize = options.normalize ?? ((r: string) => lexicalRoot(r, options.windows));
  const ownOf = typeof own === 'function' ? own : (root: string) => (Object.hasOwn(own, root) ? own[root] : undefined);
  const isUnder = (root: string, ancestor: string) => {
    const prefix = ancestor.endsWith(sep) ? ancestor : ancestor + sep;
    return root.length > prefix.length && root.startsWith(prefix);
  };
  const key = normalize(sessionRoot);
  const forms = (p: SessionLevelProject) => {
    const out = [normalize(p.root)];
    if (p.realRoot) out.push(normalize(p.realRoot));
    if (p.displayRoot) out.push(normalize(p.displayRoot));
    return out;
  };
  const exact = projects.find((p) => forms(p).includes(key));
  if (exact) {
    const o = ownOf(exact.root);
    if (o !== undefined) return o;
  }
  const enclosing = projects
    .filter((p) => p !== exact)
    .map((p) => ({ p, depth: Math.max(...forms(p).map((f) => (isUnder(key, f) ? f.length : -1))) }))
    .filter((e) => e.depth >= 0)
    .sort((a, b) => b.depth - a.depth);
  for (const { p } of enclosing) {
    const level = ownOf(p.root);
    if (level !== undefined) return mostRestrictive(level, global);
  }
  // outside every registered project: never above "perguntar" (final review I3)
  if (!exact && enclosing.length === 0) return mostRestrictive(global, 'perguntar');
  return global;
}

/** At most this many projects with their own level (the state push stays bounded). */
export const AUTONOMY_MAX_PROJECTS = 1000;

/** What happened to a live session's permission requests since it opened: let through without the user, and shown to the user. */
export const MissionCount = z.object({ approved: z.number().int().nonnegative(), asked: z.number().int().nonnegative() });
export type MissionCount = z.infer<typeof MissionCount>;

/** Who compares a session's command with its mission: a Hermes profile of the user, or a confined Claude call. */
export const MissionDecider = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('hermes'), profile: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/) }).strict(),
  z.object({ kind: z.literal('claude') }).strict(),
]);
export type MissionDecider = z.infer<typeof MissionDecider>;

/** The global default and the per-project overrides, keyed by the canonical project root (ProjectsRepo key). */
export const AutonomyState = z.object({
  global: AutonomyLevel,
  projects: z
    .record(z.string().min(1).max(1024), AutonomyLevel)
    .refine((p) => Object.keys(p).length <= AUTONOMY_MAX_PROJECTS, { message: 'too many projects' }),
  /** "Aprovação por missão": canonical roots of the projects where the user turned it on. Absent: none. */
  mission: z.array(z.string().min(1).max(1024)).max(AUTONOMY_MAX_PROJECTS).optional(),
  /** The user's choice of who decides. Absent: Hermes (its default profile) when it is installed, else Claude. */
  missionDecider: MissionDecider.optional(),
  /** "Aceitar minha voz também em pedido destrutivo". Absent: off. */
  voiceRisk: z.literal(true).optional(),
  /** Per live session of those projects (session id). */
  missionCounts: z.record(z.string().min(1).max(128), MissionCount).optional(),
});
export type AutonomyState = z.infer<typeof AutonomyState>;

/**
 * Why a brain request is destructive or unreadable (spec §5.2/§5.3): shown as "⚠ destrutivo" with the reasons. Since
 * 2026-11-02 only a click on the card confirms it (no voice, no typed text, at every autonomy level).
 * `does` / `may`: what the command does and what can happen, written by the classifier (describeRisk), never by the brain.
 */
export const ConfirmRisk = z.object({
  /** `conexao`: not destructive, but it registers and starts a program or reaches a server (the brain's propor_conexao): click only, like the others. */
  kind: z.enum(['destructive', 'unparseable', 'conexao']),
  reasons: z.array(z.string().min(1).max(200)).min(1).max(8),
  does: z.string().min(1).max(200).optional(),
  may: z.string().min(1).max(200).optional(),
});
export type ConfirmRisk = z.infer<typeof ConfirmRisk>;
