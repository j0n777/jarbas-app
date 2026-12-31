import { useEffect, useState } from 'react';
import type { Deps } from '../deps';
import { Icon } from '../icons';
import { useLive } from '../useLive';
import { time } from '../ui';
import { Cards } from './Cards';
import { Chat } from './Chat';
import { Now } from './Now';
import { Sessions } from './Sessions';
import { Settings } from './Settings';
import { Tasks } from './Tasks';

export const TABS = [
  { id: 'now', label: 'Agora' },
  { id: 'cards', label: 'Pedidos' },
  { id: 'sessions', label: 'Sessões' },
  { id: 'tasks', label: 'Tarefas' },
  { id: 'chat', label: 'Conversa' },
] as const;
export type Tab = (typeof TABS)[number]['id'];
const asTab = (v: unknown): Tab => TABS.find((t) => t.id === v)?.id ?? 'now';

export function Shell({ deps, onLeave }: { deps: Deps; onLeave: (code: string) => void }) {
  const live = useLive(deps, onLeave);
  const [tab, setTab] = useState<Tab>(() => asTab(new URLSearchParams(location.search).get('tab')));
  const [settings, setSettings] = useState(false);
  const online = live.link === 'live';
  /** Commands need the gateway AND the daemon behind it. */
  const ready = online && live.data?.pc.daemon === true;
  const pending = ready ? (live.data?.cards.length ?? 0) : 0;

  // A tap on a notification while the app is open (sent by the service worker).
  useEffect(() => {
    const sw = navigator.serviceWorker;
    if (!sw) return;
    const onMessage = (e: MessageEvent) => {
      const to = (e.data as { tab?: unknown } | null)?.tab;
      if (to) setTab(asTab(to));
    };
    sw.addEventListener('message', onMessage);
    return () => sw.removeEventListener('message', onMessage);
  }, []);

  const view = { deps, live, ready };
  return (
    <div className="shell">
      <header>
        <h1>{TABS.find((t) => t.id === tab)!.label}</h1>
        <span className="pcname">{live.data?.pc.name}</span>
        <button type="button" className="iconbtn" aria-label="Ajustes" onClick={() => setSettings(true)}>
          <Icon name="gear" />
        </button>
      </header>
      {!ready && (
        <div className="banner" role="status">
          <span>
            {live.link === 'connecting' ? 'Atualizando…' : online ? 'O Jarbas não está respondendo no computador.' : 'Sem contato com o computador. Ele pode estar dormindo.'}
            {live.lastContact !== null && ` Último contato às ${time(live.lastContact)}.`}
          </span>
          {live.link === 'offline' && (
            <button type="button" className="btn" onClick={live.refresh}>
              Tentar agora
            </button>
          )}
        </div>
      )}
      <main className="page">
        {tab === 'now' && <Now {...view} onCards={() => setTab('cards')} />}
        {tab === 'cards' && <Cards {...view} />}
        {tab === 'sessions' && <Sessions {...view} />}
        {tab === 'tasks' && <Tasks {...view} />}
        {tab === 'chat' && <Chat {...view} />}
      </main>
      <nav aria-label="Seções">
        {TABS.map((t) => (
          <button key={t.id} type="button" aria-current={t.id === tab ? 'page' : undefined} aria-label={t.id === 'cards' && pending ? `${t.label}, ${pending} esperando` : t.label} onClick={() => setTab(t.id)}>
            <Icon name={t.id} />
            <span>{t.label}</span>
            {t.id === 'cards' && pending > 0 && (
              <b className="badge" aria-hidden="true">
                {pending}
              </b>
            )}
          </button>
        ))}
      </nav>
      {settings && <Settings deps={deps} onClose={() => setSettings(false)} onLeave={onLeave} />}
    </div>
  );
}

export interface View {
  deps: Deps;
  live: ReturnType<typeof useLive>;
  ready: boolean;
}
