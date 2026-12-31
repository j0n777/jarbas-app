import { useEffect, useRef } from 'react';
import { time } from '../ui';
import { Say } from './Say';
import type { View } from './Shell';

export function Chat(props: View) {
  const chat = props.live.data?.chat ?? [];
  const end = useRef<HTMLLIElement>(null);
  const last = chat.at(-1)?.id;
  useEffect(() => {
    // braces: newer browsers return a Promise here, which React would take for a clean-up
    void end.current?.scrollIntoView?.({ block: 'end' });
  }, [last]);
  return (
    <div className="chat">
      {!chat.length && <p className="empty">{props.live.data ? 'A conversa está vazia.' : 'Carregando…'}</p>}
      <ul aria-live="polite">
        {chat.map((l) => (
          <li key={l.id} className={`line from-${l.from}`}>
            <span className="who">
              {l.from === 'user' ? 'Você' : 'Jarbas'} · {time(l.at)}
            </span>
            <p>{l.text}</p>
          </li>
        ))}
        <li ref={end} aria-hidden="true" />
      </ul>
      <Say {...props} rows={2} />
    </div>
  );
}
