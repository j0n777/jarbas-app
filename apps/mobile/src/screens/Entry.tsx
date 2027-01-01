import { useEffect, useState, type ReactNode } from 'react';
import { ApiError, errorText } from '../api';
import type { Deps } from '../deps';
import { isIos, isStandalone, useInstallPrompt } from '../install';
import { Reactor, type Tone } from '../Reactor';
import { ErrorLine, useAction } from '../ui';

function Frame({ tone = 'idle', title, children }: { tone?: Tone; title: string; children?: ReactNode }) {
  return (
    <main className="entry">
      <Reactor tone={tone} size={132} />
      <h1>{title}</h1>
      {children}
      <InstallHint />
    </main>
  );
}

export function InstallHint() {
  const prompt = useInstallPrompt();
  if (isStandalone()) return null;
  if (prompt)
    return (
      <button type="button" className="btn" onClick={prompt}>
        Instalar o app
      </button>
    );
  if (!isIos()) return null;
  return (
    <p className="hint">
      Para instalar: toque em <strong>Compartilhar</strong> e depois em <strong>Adicionar à Tela de Início</strong>.
    </p>
  );
}

export function Waiting({ text, onRetry }: { text: string; onRetry?: () => void }) {
  return (
    <Frame tone={onRetry ? 'muted' : 'idle'} title="Jarbas">
      <p role="status">{text}</p>
      {onRetry && (
        <button type="button" className="btn" onClick={onRetry}>
          Tentar agora
        </button>
      )}
    </Frame>
  );
}

export function Unpaired() {
  return (
    <Frame tone="muted" title="Celular não pareado">
      <p>No computador, abra o Jarbas, ligue o acesso remoto, escolha parear um celular e leia o código com a câmera.</p>
    </Frame>
  );
}

export function Login({ deps, note, onDone, onUnpaired }: { deps: Deps; note?: string; onDone: () => void; onUnpaired: () => void }) {
  const { busy, error, run } = useAction();
  const enter = () =>
    run(async () => {
      try {
        const optionsJSON = await deps.api.loginStart();
        await deps.api.loginFinish(await deps.webauthn.authenticate({ optionsJSON }));
      } catch (e) {
        if (e instanceof ApiError && e.code === 'not_paired') return onUnpaired();
        throw e;
      }
      onDone();
    });
  return (
    <Frame title="Jarbas">
      <p>{note ?? 'Entre para ver e comandar o seu computador.'}</p>
      <button type="button" className="btn primary big" onClick={enter} disabled={busy}>
        Entrar com biometria
      </button>
      <ErrorLine text={error} />
    </Frame>
  );
}

const defaultName = () => (/iPad/.test(navigator.userAgent) ? 'iPad' : isIos() ? 'iPhone' : /Android/.test(navigator.userAgent) ? 'Android' : 'Celular');
const PAIR_POLL_MS = 1500;

export function Pairing({ deps, code, onDone }: { deps: Deps; code: string; onDone: () => void }) {
  const [name, setName] = useState(defaultName);
  const [check, setCheck] = useState<string | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const { busy, error, run } = useAction();

  const pair = () =>
    run(async () => {
      const optionsJSON = await deps.api.pairStart(code, name.trim());
      const response = await deps.webauthn.register({ optionsJSON });
      setCheck(String((await deps.api.pairFinish(response)).check));
    });

  // Only a click on the PC stores the device: poll until it answers.
  useEffect(() => {
    if (check === null || refused) return;
    const t = setInterval(() => {
      deps.api.pairStatus().then(
        (s) => {
          if (s.status === 'approved') onDone();
          if (s.status === 'refused') setRefused('O computador não permitiu este celular.');
          if (s.status === 'expired') setRefused('O tempo acabou. Gere outro código no computador.');
        },
        (e) => {
          if (!(e instanceof ApiError && e.code === 'offline')) setRefused(errorText(e));
        },
      );
    }, PAIR_POLL_MS);
    return () => clearInterval(t);
  }, [check, refused, deps, onDone]);

  if (refused)
    return (
      <Frame tone="error" title="Não pareou">
        <p role="alert">{refused}</p>
      </Frame>
    );
  if (check !== null)
    return (
      <Frame tone="attention" title="Confira no computador">
        <p>Só clique em “Permitir” no computador se o número for este:</p>
        <p className="check" aria-label={`Número de conferência: ${check.split('').join(' ')}`}>
          {check}
        </p>
        <p role="status">Esperando o computador…</p>
      </Frame>
    );
  return (
    <Frame title="Parear este celular">
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void pair();
        }}
      >
        <label htmlFor="phone-name">Nome deste celular</label>
        <input id="phone-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={40} autoComplete="off" />
        <button type="submit" className="btn primary big" disabled={busy || !name.trim()}>
          Criar chave com biometria
        </button>
      </form>
      <ErrorLine text={error} />
    </Frame>
  );
}
