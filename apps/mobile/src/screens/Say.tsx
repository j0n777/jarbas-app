import { useState } from 'react';
import { TEXT_MAX } from '../api';
import { ErrorLine, useAction } from '../ui';
import type { View } from './Shell';

export function Say({ deps, ready, rows = 3 }: View & { rows?: number }) {
  const [text, setText] = useState('');
  const { busy, error, run } = useAction();
  const send = () =>
    run(async () => {
      await deps.api.say(text.trim());
      setText('');
    });
  return (
    <form
      className="stack say"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <textarea aria-label="Falar com o Jarbas" placeholder="Falar com o Jarbas" rows={rows} maxLength={TEXT_MAX} value={text} onChange={(e) => setText(e.target.value)} />
      <button type="submit" className="btn primary" disabled={!ready || busy || !text.trim()}>
        Enviar
      </button>
      <ErrorLine text={error} />
    </form>
  );
}
