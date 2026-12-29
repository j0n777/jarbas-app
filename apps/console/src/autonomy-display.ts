import { sanitize } from '@jarbas/client';
import { AUTONOMY_LABEL, type AutonomyState } from '@jarbas/protocol';

/** Read only: the global default and each registered project's own level. Names and paths are sanitized before printing. */
export function formatAutonomy(state: AutonomyState, projects: ReadonlyArray<{ root: string; displayRoot?: string; name: string }>): string[] {
  const out = [`nível global: ${AUTONOMY_LABEL[state.global]}`];
  for (const p of projects) {
    const own = Object.hasOwn(state.projects, p.root) ? state.projects[p.root] : undefined;
    out.push(`  ${sanitize(p.name, 80)}  ${own === undefined ? 'sem nível próprio' : AUTONOMY_LABEL[own]}  ${sanitize(p.displayRoot ?? p.root, 200)}`);
  }
  if (projects.length === 0) out.push('  (nenhum projeto registrado)');
  out.push('Só leitura: o nível muda no app (Menu → Autonomia).');
  return out;
}
