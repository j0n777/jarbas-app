import { useEffect, useRef, useState } from 'react';
import type { Deps } from '../deps';
import { disablePush, enablePush, pushState, type PushState } from '../push';
import { ErrorLine, useAction } from '../ui';
import { InstallHint } from './Entry';

const NOTE: Record<PushState, string> = {
  on: 'Ligadas neste celular.',
  off: 'Desligadas.',
  denied: 'Bloqueadas nos ajustes do celular. Libere lá e volte aqui.',
  unsupported: 'Este navegador não recebe notificações.',
  'needs-install': 'No iPhone, primeiro adicione o Jarbas à Tela de Início e abra por lá.',
};

export function Settings({ deps, onClose, onLeave }: { deps: Deps; onClose: () => void; onLeave: (code: string) => void }) {
  const [push, setPush] = useState<PushState | null>(null);
  const [tested, setTested] = useState(false);
  const { busy, error, run } = useAction();
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    close.current?.focus();
    pushState().then(setPush, () => setPush('unsupported'));
  }, []);
  const leave = () =>
    run(async () => {
      await disablePush(deps.api).catch(() => {});
      await deps.api.logout();
      onLeave('login');
    });
  return (
    <div className="backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="sheet" role="dialog" aria-modal="true" aria-label="Ajustes" onKeyDown={(e) => e.key === 'Escape' && onClose()}>
        <div className="row between">
          <h2>Ajustes</h2>
          <button type="button" className="btn" ref={close} onClick={onClose}>
            Fechar
          </button>
        </div>
        <h3>Notificações</h3>
        <p className="hint">{push ? NOTE[push] : 'Vendo…'} Os avisos não mostram o conteúdo dos pedidos.</p>
        {push === 'off' && (
          <button type="button" className="btn primary" disabled={busy} onClick={() => run(async () => setPush(await enablePush(deps.api)))}>
            Ligar notificações
          </button>
        )}
        {push === 'on' && (
          <div className="row">
            <button type="button" className="btn" disabled={busy} onClick={() => run(async () => { await deps.api.pushTest(); setTested(true); })}>
              Mandar um teste
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => run(async () => setPush(await disablePush(deps.api)))}>
              Desligar
            </button>
          </div>
        )}
        {tested && <p role="status">Aviso de teste enviado.</p>}
        <InstallHint />
        <h3>Sessão</h3>
        <button type="button" className="btn stop" disabled={busy} onClick={leave}>
          Sair
        </button>
        <ErrorLine text={error} />
      </div>
    </div>
  );
}
