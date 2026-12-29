import type { RoutineInput } from '@jarbas/protocol';

/** Lote G: "Novo monitor": a routine every N minutes that runs the monitor skill and speaks only when something changed. */
export const MONITOR_SKILL = 'monitor';

/** A short name for the monitor's state file: lower case, no accents, digits and hyphens (what the skill expects). */
export function monitorSlug(text: string): string {
  const slug = text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
    .replace(/-+$/g, '');
  return slug === '' ? 'monitor' : slug;
}

/** The routine of a monitor: the skill gets "slug: what to watch" as its one-line request (no quote, %, ! or line break). */
export function monitorRoutine(o: { id: string; what: string; minutes: number; projectRoot: string }): RoutineInput {
  const what = o.what.trim().replace(/["%!\r\n\0]/g, ' ');
  return {
    id: o.id,
    name: `Monitor: ${what}`.slice(0, 60),
    enabled: true,
    trigger: { kind: 'intervalo', minutes: o.minutes },
    actions: [{ kind: 'run_skill', skill: MONITOR_SKILL, projectId: o.projectRoot, args: `${monitorSlug(what)}: ${what}`.slice(0, 200) }],
  };
}

/** How often, as the "Novo monitor" shortcut offers it (30 minutes is the densest that fits the 48 runs a day). */
export const MONITOR_INTERVAL_CHOICES: readonly { minutes: number; label: string }[] = [
  { minutes: 30, label: 'a cada 30 minutos' },
  { minutes: 60, label: 'a cada hora' },
  { minutes: 180, label: 'a cada 3 horas' },
  { minutes: 720, label: 'a cada 12 horas' },
  { minutes: 1440, label: 'uma vez por dia' },
];
