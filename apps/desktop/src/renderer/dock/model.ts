/** Pure helpers of the dock (reactor state, caption line, brain error hints). */
import type { BrainStatus, ConversationEndReason } from '@jarbas/protocol';
import type { Caption } from '../state/types';

/** Why a conversation ended, as shown on its divider. */
export const END_REASON_LABEL: Record<ConversationEndReason, string> = {
  daily: 'virada das 4h',
  context: 'contexto cheio',
  message_count: 'muitas mensagens',
  manual: 'nova conversa',
};

export type ReactorState = 'idle' | 'listening' | 'thinking' | 'speaking' | 'error';

export const REACTOR_LABEL: Record<ReactorState, string> = {
  idle: 'pronto',
  listening: 'ouvindo',
  thinking: 'pensando…',
  speaking: 'falando',
  error: 'erro',
};

/**
 * Priority speaking > listening > thinking > error > idle: voice activity (Plan 3B) wins over the brain status; a voice
 * error is an error; `stopped` looks like idle. (The mic merely watching is not listening: it never reaches here.)
 */
export function reactorState(status: BrainStatus, voice: { listening?: boolean; speaking?: boolean; error?: boolean; /** A bridge answer is pending: thinking, when nothing louder is going on. */ waiting?: boolean } = {}): ReactorState {
  if (voice.speaking) return 'speaking';
  if (voice.listening) return 'listening';
  if (status === 'thinking') return 'thinking';
  if (status === 'error' || voice.error) return 'error';
  return voice.waiting ? 'thinking' : 'idle';
}

/** The reactor states that bring Jarbas to the centre of the screen (an error only for a moment: ERROR_STAGE_MS). */
const STAGE_STATES: ReadonlySet<ReactorState> = new Set(['listening', 'thinking', 'speaking']);
/** How long a fresh error keeps the big reactor in the centre before the dock goes back to its bar. */
export const ERROR_STAGE_MS = 6000;

/**
 * Whether the dock is on the centre stage (big reactor, caption under it, the conversation above): while Jarbas is
 * listening, thinking or speaking, for a moment after an error, and whenever the conversation panel is open.
 */
export function stageVisible(state: ReactorState, o: { open: boolean; errorFresh: boolean }): boolean {
  return o.open || STAGE_STATES.has(state) || (state === 'error' && o.errorFresh);
}

/**
 * The small state label above the caption line. A standing voice notice (Plan 3B spec §7, already a fixed PT-BR label
 * such as "transcrição em CPU") joins it, so the line itself stays the conversation.
 */
export function captionLabel(state: ReactorState, voiceNotice?: string): string {
  return voiceNotice ? `${REACTOR_LABEL[state]} · ${voiceNotice}` : REACTOR_LABEL[state];
}

export interface ErrorHint {
  message: string;
  hint: string;
  /** Present when the fix is on the Cérebro screen: the dock then offers "Abrir Cérebro". */
  action?: 'open_brain';
}

const GENERIC_HINT = 'Tente de novo; se continuar, use "Nova conversa".';
const BRAIN_PATH = 'Menu → Capacidades → Cérebro';

/** The label of the button that opens the Cérebro dialog. */
export const OPEN_BRAIN_LABEL = 'Abrir Cérebro';

const withBrain = (message: string, hint: string): ErrorHint => ({ message, hint, action: 'open_brain' });

/**
 * The brain's error details are fixed PT-BR texts (packages/brain, jarbasd); this turns each into a short message plus an
 * actionable hint, and an "Abrir Cérebro" action where the fix is a setting. A "cérebro indisponível: " prefix (the daemon's)
 * is read through. Unknown details are shown as they are (already sanitized plain text).
 */
export function brainErrorHint(detail: string | undefined): ErrorHint {
  const d = (detail ?? '').trim().replace(/^cérebro indisponível:s*/i, '');
  if (!d) return { message: 'O cérebro do Jarbas falhou.', hint: GENERIC_HINT };
  if (/^cérebro indisponível$/i.test(d)) return withBrain('O cérebro não está disponível.', `Confira em ${BRAIN_PATH} qual cérebro está em uso.`);
  // the API brain (provider side) first: "limite de uso do provedor" must not read as the Claude limit
  if (/configuração do cérebro inválida/i.test(d)) return withBrain('A configuração do cérebro está inválida.', `Escolha o cérebro de novo em ${BRAIN_PATH}.`);
  if (/chave da API recusada/i.test(d)) return withBrain('O provedor recusou a chave da API.', `Confira se a chave está certa e ainda vale; cole a certa em ${BRAIN_PATH}.`);
  if (/falta a chave|salve a chave|chave inválida|chave foi guardada para outro endereço/i.test(d))
    return withBrain('Falta a chave da API.', `Cole a chave em ${BRAIN_PATH} e toque em Salvar chave.`);
  if (/escolha o modelo|falta o modelo/i.test(d)) return withBrain('Falta escolher o modelo.', `Escolha o modelo em ${BRAIN_PATH} e toque em Usar este cérebro.`);
  if (/modelo não encontrado/i.test(d)) return withBrain('O provedor não achou esse modelo.', `Use Testar em ${BRAIN_PATH} para ver os modelos que ele lista e escolha um.`);
  if (/sem crédito/i.test(d)) return withBrain('Sem crédito na conta do provedor.', 'Adicione crédito na conta do provedor, ou escolha outro cérebro.');
  if (/limite de uso do provedor/i.test(d)) return withBrain('Limite de uso do provedor atingido.', 'Espere um pouco e envie de novo, ou escolha outro cérebro.');
  if (/endereço inválido|falta o endereço|informe o endereço|endereço não encontrado/i.test(d))
    return withBrain('O endereço do provedor não funciona.', `Confira o endereço em ${BRAIN_PATH} (https://, ou http:// só para o próprio computador).`);
  if (/não consegui falar com o provedor/i.test(d)) return withBrain('Não consegui falar com o provedor.', 'Confira a internet e o endereço; depois envie de novo.');
  if (/provedor indisponível/i.test(d)) return withBrain('O provedor está indisponível.', 'Tente de novo em instantes; se continuar, escolha outro cérebro.');
  if (/não cabe no contexto do modelo/i.test(d)) return withBrain('A conversa não cabe no modelo.', `O prompt do Jarbas é maior que o contexto desse modelo: aumente o contexto no servidor do modelo, ou escolha outro em ${BRAIN_PATH}.`);
  if (/requisição recusada pelo provedor/i.test(d)) return withBrain('O provedor recusou o pedido.', `Confira o modelo e a chave em ${BRAIN_PATH}.`);
  if (/excedeu o limite de chamadas|ferramentas demais|passou do tamanho/i.test(d)) return { message: d, hint: GENERIC_HINT };
  // the Claude side
  if (/não está logado/i.test(d)) return withBrain('O Claude não está logado.', 'Rode `claude` num terminal e use /login; depois envie de novo.');
  if (/falha ao iniciar o claude/i.test(d))
    return withBrain('Não foi possível iniciar o Claude.', 'Instale o Claude Code e confira se o comando `claude` funciona num terminal.');
  if (/limite de uso/i.test(d)) return { message: 'Limite de uso do Claude atingido.', hint: 'Espere o limite renovar e tente de novo.' };
  if (/sobrecarregado|indisponível/i.test(d)) return { message: 'O Claude está sobrecarregado ou indisponível.', hint: 'Tente de novo em instantes.' };
  if (/precisa de (atenção|verificação)/i.test(d)) return { message: d, hint: 'Abra o `claude` num terminal para ver os detalhes da conta.' };
  if (/terminou inesperadamente/i.test(d)) return { message: 'O cérebro parou inesperadamente.', hint: 'Envie a mensagem de novo: o Jarbas reinicia o cérebro.' };
  return { message: d, hint: GENERIC_HINT };
}

/**
 * Whether a refused send failed for a CONFIGURATION reason (no key, no model, a bad address, a brain that cannot start): sending
 * again changes nothing until the Cérebro screen is fixed, so the dock shows one pinned notice instead of a bubble per attempt.
 */
export function isBrainConfigFailure(detail: string | undefined): boolean {
  const h = brainErrorHint(detail);
  if (h.action === 'open_brain') return !/limite de uso|indisponível|falar com o provedor/i.test(h.message);
  return /^cérebro indisponível/i.test((detail ?? '').trim());
}

/** Splits `code` spans out of a hint so they render as <code> React text (never HTML). */
export function hintParts(text: string): { code: boolean; text: string }[] {
  return text
    .split('`')
    .map((t, i) => ({ code: i % 2 === 1, text: t }))
    .filter((p) => p.text.length > 0);
}

export type CaptionLine =
  | { who: 'none' }
  | { who: 'user'; text: string; partial?: string }
  | { who: 'jarbas'; text: string }
  | { who: 'error'; text: string }
  | { who: 'notice'; text: string };

/** The utterance being transcribed (Plan 3B): `heard` is already corrected (white), `partial` provisional (grey). */
export interface LiveTranscript {
  heard?: string;
  partial?: string;
}

/**
 * The one caption line of the dock: while the user is talking (listening, or a live transcript exists) the live
 * utterance, corrected then provisional; on a brain error the error message; while thinking with a notice (the rotation:
 * "organizando a memória…") that notice; otherwise whoever spoke last. A voice error (Plan 3B: a fixed PT-BR label such
 * as "não enviado") is what the user must read, before the transcript it kept. While Jarbas speaks the line is Jarbas's
 * last answer (`voice_state` never carries the spoken text): the user's heard words are not what is being said.
 */
export function captionLine(c: Caption, state: ReactorState, live: LiveTranscript = {}, voiceError?: string): CaptionLine {
  if (state === 'error' && voiceError) return { who: 'error', text: voiceError };
  if (state === 'speaking') {
    if (c.jarbas) return { who: 'jarbas', text: c.jarbas };
  } else if (state === 'listening' || live.heard || live.partial) {
    return live.partial ? { who: 'user', text: live.heard ?? '', partial: live.partial } : { who: 'user', text: live.heard ?? '' };
  }
  // a notice while working (the rotation: "organizando a memória…") is what the user should read
  if (state === 'thinking' && c.detail) return { who: 'notice', text: c.detail };
  if (state === 'error') return { who: 'error', text: brainErrorHint(c.detail).message };
  if (c.last === 'user' && c.user) return { who: 'user', text: c.user };
  if (c.jarbas) return { who: 'jarbas', text: c.jarbas };
  if (c.user) return { who: 'user', text: c.user };
  return { who: 'none' };
}
