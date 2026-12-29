/** The line of the Alma that carries the user's name: both prompts (full and compact) include the Alma. */
const NAME_LINE = /^Me chame de (.+)\.$/m;
export const NAME_MAX = 60;

export const nameFromSoul = (soul: string): string => NAME_LINE.exec(soul)?.[1] ?? '';

/** The Alma with the name set, replaced or (empty) removed; everything else the user wrote stays. */
export function soulWithName(soul: string, name: string): string {
  const clean = name.replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
  const rest = soul.replace(/^Me chame de .+\.\n?/m, '');
  return clean === '' ? rest : `Me chame de ${clean}.${rest === '' ? '' : `\n${rest}`}`;
}
