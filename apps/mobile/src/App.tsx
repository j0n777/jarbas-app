import { useCallback, useEffect, useState } from 'react';
import { ApiError } from './api';
import type { Deps } from './deps';
import { Login, Pairing, Unpaired, Waiting } from './screens/Entry';
import { Shell } from './screens/Shell';

type Screen = { name: 'loading' } | { name: 'offline' } | { name: 'pair'; code: string } | { name: 'login'; note?: string } | { name: 'unpaired' } | { name: 'app' };

export function App({ deps, pairCode }: { deps: Deps; pairCode: string | null }) {
  const [screen, setScreen] = useState<Screen>(pairCode ? { name: 'pair', code: pairCode } : { name: 'loading' });
  const leave = useCallback((code: string) => setScreen(code === 'not_paired' ? { name: 'unpaired' } : { name: 'login' }), []);

  const check = useCallback(() => {
    deps.api.me().then(
      () => setScreen({ name: 'app' }),
      (e) => {
        const code = e instanceof ApiError ? e.code : '';
        if (code === 'login' || code === 'not_paired') leave(code);
        else setScreen({ name: 'offline' });
      },
    );
  }, [deps, leave]);

  useEffect(() => {
    if (screen.name === 'loading') check();
    if (screen.name !== 'offline') return;
    const t = setTimeout(check, 5000);
    return () => clearTimeout(t);
  }, [screen, check]);

  switch (screen.name) {
    case 'loading':
      return <Waiting text="Procurando o computador…" />;
    case 'offline':
      return <Waiting text="Sem contato com o computador. Ele está ligado e com o acesso remoto aberto? Tentando de novo…" onRetry={check} />;
    case 'pair':
      return <Pairing deps={deps} code={screen.code} onDone={() => setScreen({ name: 'login', note: 'Celular pareado. Entre com a sua biometria.' })} />;
    case 'login':
      return <Login deps={deps} note={screen.note} onDone={() => setScreen({ name: 'app' })} onUnpaired={() => setScreen({ name: 'unpaired' })} />;
    case 'unpaired':
      return <Unpaired />;
    case 'app':
      return <Shell deps={deps} onLeave={leave} />;
  }
}
