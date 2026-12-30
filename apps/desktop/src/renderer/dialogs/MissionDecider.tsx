import { sanitize } from '@jarbas/client';
import type { BridgeAvailability, HermesProfiles, MissionDecider } from '@jarbas/protocol';
import { type MouseEvent, useEffect, useId, useState } from 'react';
import type { BridgeActions } from '../bridges/actions';
import { isRealClick } from '../real-click';
import { errMsg } from '../rpc';

type Profile = HermesProfiles['profiles'][number];

const DEFAULT_PROFILE = 'default';

/** What each choice means (apps/jarbasd mission-service); change them together. */
export const DECIDER_TEXT = {
  auto: 'Automático: o Hermes (perfil default) quando está instalado, senão o Claude.',
  hermes: 'Hermes: decide com o que lembra de você, responde em até 60 s e usa os créditos do perfil.',
  claude: 'Claude: é mais rápido (até 25 s) e usa a sua cota do Claude.',
} as const;
export const DECIDER_COMMON =
  'Quem decide roda sem nenhuma ferramenta e só responde sim, não ou incerto. Se falhar ou tiver dúvida, aparece o cartão, e o outro não assume. Destrutivo sempre espera o seu clique.';

export interface MissionDeciderFieldProps {
  /** The daemon's choice; undefined: automatic. */
  decider: MissionDecider | undefined;
  onSet(decider: MissionDecider | null): Promise<unknown>;
  /** The "Outros agentes" requests for Hermes; absent: its profiles cannot be listed. */
  hermes?: Pick<BridgeActions, 'state' | 'profiles'> | undefined;
  trustedOnly: boolean;
}

/** "Quem decide" for every project. Only a real mouse click changes it; the pressed choice is what the daemon reports. */
export function MissionDeciderField({ decider, onSet, hermes, trustedOnly }: MissionDeciderFieldProps) {
  const labelId = useId();
  const [availability, setAvailability] = useState<BridgeAvailability | undefined>();
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [listError, setListError] = useState<string | undefined>();
  const [picked, setPicked] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const chosen = decider?.kind ?? 'auto';
  const current = decider?.kind === 'hermes' ? decider.profile : undefined;
  const profile = picked ?? current ?? (profiles.some((p) => p.name === DEFAULT_PROFILE) ? DEFAULT_PROFILE : (profiles[0]?.name ?? DEFAULT_PROFILE));

  useEffect(() => {
    if (!hermes) return;
    let alive = true;
    void (async () => {
      try {
        const { hermes: found } = await hermes.state();
        if (!alive) return;
        setAvailability(found);
        if (!found.available) return;
        const list = await hermes.profiles();
        if (alive) setProfiles(list);
      } catch (e) {
        if (alive) setListError(errMsg(e));
      }
    })();
    return () => {
      alive = false;
    };
  }, [hermes]);

  const choose = (e: MouseEvent<HTMLButtonElement>, next: MissionDecider | null) => {
    if (busy || !isRealClick(e, trustedOnly)) return;
    setBusy(true);
    setError(undefined);
    onSet(next).then(
      () => {
        setBusy(false);
        setPicked(undefined);
      },
      (err: unknown) => {
        setBusy(false);
        setError(errMsg(err));
      },
    );
  };
  const button = (kind: 'auto' | 'hermes' | 'claude', label: string, next: MissionDecider | null, disabled = false) => (
    <button
      type="button"
      className="jdlg-btn ghost ja-decider"
      aria-label={`Quem decide: ${label}`}
      aria-pressed={chosen === kind}
      disabled={busy || disabled}
      onClick={(e) => chosen !== kind && choose(e, next)}
    >
      {label}
    </button>
  );
  const usable = availability?.available === true && profiles.length > 0;
  const unavailable = availability !== undefined && !availability.available;
  const reason = listError ?? (unavailable ? (availability.reason ?? 'o Hermes não está disponível neste computador') : undefined);

  return (
    <div className="jdlg-field" role="group" aria-labelledby={labelId}>
      <span className="jdlg-label" id={labelId}>
        Quem decide (todos os projetos)
      </span>
      <div className="ja-deciders">
        {button('auto', 'Automático', null)}
        {button('hermes', 'Hermes', { kind: 'hermes', profile }, !usable)}
        {button('claude', 'Claude', { kind: 'claude' })}
        {usable && (
          <select aria-label="Perfil do Hermes" value={profile} disabled={busy} onChange={(e) => setPicked(e.target.value)}>
            {current !== undefined && !profiles.some((p) => p.name === current) && <option value={current}>{current}</option>}
            {profiles.map((p) => (
              <option key={p.name} value={p.name}>
                {sanitize(p.label, 80) || p.name}
              </option>
            ))}
          </select>
        )}
        {usable && current !== undefined && current !== profile && (
          <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={(e) => choose(e, { kind: 'hermes', profile })}>
            Usar este perfil
          </button>
        )}
      </div>
      <span className="jdlg-hint">{DECIDER_TEXT.auto}</span>
      <span className="jdlg-hint">{DECIDER_TEXT.hermes}</span>
      <span className="jdlg-hint">{DECIDER_TEXT.claude}</span>
      <span className="jdlg-hint">{DECIDER_COMMON}</span>
      {reason !== undefined && (
        <span className="jdlg-hint" role="status">
          Hermes indisponível: {sanitize(reason, 300)}
        </span>
      )}
      {error && (
        <p className="jdlg-error" role="alert">
          {sanitize(error, 300)}
        </p>
      )}
    </div>
  );
}
