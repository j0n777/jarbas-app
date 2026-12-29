import { AUTONOMY_LABEL, type AutonomyLevel } from '@jarbas/protocol';
import { Icon } from '../ui/Icon';
import { AUTONOMY_CARD } from './model';
import './autonomy.css';

/** The level as flat status text with a shield (window bars, dialog): it says, it does not change. React text only. */
export function AutonomyChip({ level, className }: { level: AutonomyLevel; className?: string }) {
  return (
    <span className={`ja-chip lvl-${level}${className ? ` ${className}` : ''}`} data-level={level} title={`Autonomia: ${AUTONOMY_LABEL[level]} — ${AUTONOMY_CARD[level]} Para mudar: Menu → Autonomia.`}>
      <Icon name="project_rules" size={13} />
      {AUTONOMY_LABEL[level]}
    </span>
  );
}
