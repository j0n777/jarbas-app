import type { Task } from '@jarbas/protocol';

/** Fixed text (never task text): why the mark is there. */
export const TAINTED_WRITE_HINT = 'o Jarbas escreveu nesta tarefa depois de ler conteúdo não confiável — revise o texto antes de confiar nele';

/** "⚠" for a task the brain wrote into during a tainted turn (Task.taintedWrite, ASI06); nothing otherwise. */
export function TaintedMark({ task, className }: { task: Pick<Task, 'taintedWrite'>; className: string }) {
  if (task.taintedWrite !== true) return null;
  return (
    <span className={className} role="img" aria-label={TAINTED_WRITE_HINT} title={TAINTED_WRITE_HINT}>
      ⚠
    </span>
  );
}
