import { AUTONOMY_LABEL, type AutonomyState, autonomyRank, DEFAULT_AUTONOMY } from '@jarbas/protocol';
import { Fragment } from 'react';
import type { SessionCounts } from './model';

/** The counts pill's text with nothing in it (no running, waiting or idle session). */
export const NO_SESSIONS_TEXT = 'Nenhuma sessão';

/**
 * The counts pill of the island and the dock: only the counts that are not zero ("2 rodando · 1 aguardando"), or
 * "Nenhuma sessão". The pill's aria-label keeps the full counts.
 */
export function CountsText({ counts }: { counts: SessionCounts }) {
  const parts = [
    { n: counts.running, cls: 'is-running', text: 'rodando' },
    { n: counts.waiting, cls: 'is-waiting', text: 'aguardando' },
    { n: counts.idle, cls: 'is-idle', text: 'ociosa' },
  ].filter((p) => p.n > 0);
  if (parts.length === 0) return <span className="ji-count is-none">{NO_SESSIONS_TEXT}</span>;
  return (
    <>
      {parts.map((p, i) => (
        <Fragment key={p.cls}>
          {i > 0 && (
            <span className="ji-sep" aria-hidden="true">
              ·
            </span>
          )}
          <span className={`ji-count ${p.cls}`}>{`${p.n} ${p.text}`}</span>
        </Fragment>
      ))}
    </>
  );
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What the autonomy chip has to say about the levels: projects in "Autônomo total", others above or below the global. */
export function autonomySummary(a: AutonomyState): { total: number; above: number; below: number; show: boolean } {
  const g = autonomyRank(a.global);
  let total = 0;
  let above = 0;
  let below = 0;
  for (const level of Object.values(a.projects)) {
    if (level === 'autonomo_total' && a.global !== 'autonomo_total') total++;
    else if (autonomyRank(level) > g) above++;
    else if (autonomyRank(level) < g) below++;
  }
  // shown whenever the levels are not simply the default: a raised (or lowered) project is never invisible
  return { total, above, below, show: a.global !== DEFAULT_AUTONOMY || total + above + below > 0 };
}

/**
 * The autonomy chip of the island and the dock: only when it says something (a global level other than the default,
 * or any project with a level of its own); otherwise it is in Menu → Voz e autonomia → Autonomia. A project above the global
 * level is always called out ("⚠ 1 em Autônomo total", "⚠ 1 projeto acima").
 */
export function AutonomyStatusChip({ autonomy, onOpen }: { autonomy: AutonomyState; onOpen(): void }) {
  const s = autonomySummary(autonomy);
  if (!s.show) return null;
  const label = AUTONOMY_LABEL[autonomy.global];
  const warn = [s.total > 0 ? `⚠ ${s.total} em Autônomo total` : '', s.above > 0 ? `⚠ ${plural(s.above, 'projeto acima', 'projetos acima')}` : ''].filter(Boolean);
  const aria = [
    s.total > 0 ? `${plural(s.total, 'projeto', 'projetos')} em Autônomo total` : '',
    s.above > 0 ? `${plural(s.above, 'projeto', 'projetos')} acima do padrão` : '',
    s.below > 0 ? `${plural(s.below, 'projeto', 'projetos')} abaixo do padrão` : '',
  ].filter(Boolean);
  return (
    <button
      type="button"
      className={`ji-autonomy lvl-${autonomy.global}${s.total > 0 ? ' has-total' : ''}${s.above > 0 ? ' has-above' : ''}`}
      data-level={autonomy.global}
      aria-label={`Autonomia: ${label} (padrão global)${aria.length ? `, ${aria.join(', ')}` : ''}. Abrir autonomia`}
      onClick={onOpen}
    >
      {[`⚙ ${label}`, ...warn].join(' · ')}
    </button>
  );
}
