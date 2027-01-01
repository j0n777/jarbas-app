import type { BrainSayOrigin } from '@jarbas/protocol';

/** What the brain answers (alone) when a spoken turn was not meant for it (spec wiki-e-prompt §4). */
export const SILENCE_TOKEN = '<silencio/>';
/** Shown (and spoken) instead of the silence token when the turn was typed: silence is never honored there. */
export const SILENCE_REFUSED_TEXT = 'Não entendi, pode repetir?';

const WEEKDAYS = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'] as const;
const two = (n: number): string => String(n).padStart(2, '0');

/** `sexta-feira, 31/10/2026 14:05` (pt-BR, the machine's local time; fixed table, independent of the ICU build). */
export function formatLocalDateTime(d: Date): string {
  return `${WEEKDAYS[d.getDay()]}, ${two(d.getDate())}/${two(d.getMonth() + 1)}/${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** Spoken turns (a follow-up window included): the channel on which the brain may answer with the silence token. */
export const isVoiceOrigin = (origin: BrainSayOrigin | undefined): boolean => origin === 'voice' || origin === 'voice_followup';

/**
 * The one-line notice the daemon puts first in every user message handed to the brain. It is built here, from the
 * origin the client declared and the local clock; nothing the user said ever goes into it.
 */
export function channelMarker(origin: BrainSayOrigin | undefined, now: Date): string {
  const canal =
    origin === 'voice' ? 'canal voz' : origin === 'voice_followup' ? 'canal voz (continuação)' : origin === 'routine' ? 'canal texto (rotina)' : origin === 'remote' ? 'canal texto (celular)' : 'canal texto';
  return `[sistema Jarbas: ${canal} · ${formatLocalDateTime(now)}]`;
}

/** The text of a message as the brain gets it: the marker, a newline, then the (already prepared) message. */
export const withChannelMarker = (text: string, origin: BrainSayOrigin | undefined, now: Date): string => `${channelMarker(origin, now)}\n${text}`;

/** True when `answer`, trimmed, is exactly the silence token. */
export const isSilence = (answer: string): boolean => answer.trim() === SILENCE_TOKEN;
