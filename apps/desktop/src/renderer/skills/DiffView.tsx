import { showHidden } from './model';

/**
 * A unified diff as plain text. Two colours AND the sign/word: an added line starts with `+` and is marked "adicionada", a removed
 * one starts with `-` and is marked "removida" (never colour alone). Every line is React text: nothing is interpreted.
 */
export function DiffView({ diff, label = 'Diferenças com a versão instalada' }: { diff: string; label?: string }) {
  const lines = diff.split('\n');
  return (
    <pre className="jsk-diff" aria-label={label}>
      {lines.map((l, i) => {
        const kind = l.startsWith('+++') || l.startsWith('---') ? 'head' : l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : l.startsWith('@@') ? 'hunk' : 'ctx';
        return (
          <span key={i} className={`jsk-line ${kind}`} data-kind={kind}>
            {kind === 'add' && <span className="jsk-tag">adicionada </span>}
            {kind === 'del' && <span className="jsk-tag">removida </span>}
            {showHidden(l)}
            {'\n'}
          </span>
        );
      })}
    </pre>
  );
}
