import { type KeyboardEvent, useId, useState } from 'react';
import { EMOJIS } from './emojis';
import { fold } from './model';

const COLUMNS = 7;

/** A small searchable grid: arrows move inside it (one Tab stop), Enter or a click picks. */
export function EmojiPicker({ onPick }: { onPick(emoji: string): void }) {
  const id = useId();
  const [query, setQuery] = useState('');
  const [at, setAt] = useState(0);
  const words = fold(query).split(/\s+/).filter(Boolean);
  const list = EMOJIS.filter((e) => words.every((w) => fold(e.words).includes(w)));
  const active = Math.min(at, list.length - 1);

  const move = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -COLUMNS, ArrowDown: COLUMNS }[e.key];
    if (step === undefined) return;
    e.preventDefault();
    const next = Math.max(0, Math.min(list.length - 1, active + step));
    setAt(next);
    e.currentTarget.querySelectorAll('button')[next]?.focus();
  };

  return (
    <div className="jbd-emoji">
      <label htmlFor={id}>Buscar emoji</label>
      <input
        id={id}
        type="search"
        value={query}
        autoComplete="off"
        autoFocus
        onChange={(e) => {
          setQuery(e.target.value);
          setAt(0);
        }}
      />
      <div role="group" aria-label="Emojis" className="jbd-emoji-grid" onKeyDown={move}>
        {list.map((e, i) => (
          <button key={e.emoji} type="button" tabIndex={i === active ? 0 : -1} aria-label={e.words} title={e.words} onClick={() => onPick(e.emoji)}>
            {e.emoji}
          </button>
        ))}
      </div>
      {list.length === 0 && <p className="jbd-note">Nenhum emoji com esse nome.</p>}
    </div>
  );
}
