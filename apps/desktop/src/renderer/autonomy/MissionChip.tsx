import type { MissionCount } from '@jarbas/protocol';
import './autonomy.css';

export const missionText = ({ approved, asked }: MissionCount): string => `${approved} ${approved === 1 ? 'liberado' : 'liberados'} · ${asked} com você`;

/** "Aprovação por missão" in this session: what ran without a card and what came to the user. */
export function MissionChip({ count }: { count: MissionCount }) {
  const label = `Aprovação por missão, desde que a sessão abriu: ${count.approved} sem cartão (por regra ou pela missão) e ${count.asked} em cartão para você.`;
  return (
    <span className="ja-chip ja-mission" title={label} aria-label={label} role="note">
      {missionText(count)}
    </span>
  );
}
