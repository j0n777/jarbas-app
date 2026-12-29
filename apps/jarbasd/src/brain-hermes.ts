import type { BrainHermesPort } from '@jarbas/brain';
import type { HermesService } from './hermes-service';

/*
 * What the brain may do with Hermes: list the profiles and their sessions (read-only) and, only after the user confirmed
 * the exact text on a card, send it to a profile. Everything goes through the shared HermesService (wait signal, last
 * session, audit without text). The thrown message is always a fixed PT-BR reason (HERMES_REASON).
 */
export function createBrainHermesPort(service: HermesService): BrainHermesPort {
  return {
    profiles: () => service.profiles('brain'),
    sessions: (profile, limit) => service.sessions('brain', profile, limit),
    ask: (profile, text, opts) => service.ask('brain', profile, text, opts?.sessao),
    lastSession: (profile) => service.lastSession(profile),
  };
}
