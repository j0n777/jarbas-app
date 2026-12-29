import { AccountCode as AccountCodeSchema, type AccountCode, type AccountProvider, type AccountState } from '@jarbas/protocol';

/** The guided first run's steps (welcome, accounts, sessions, usage style, voice, Modo Jarvis and a short closing; the list is extensible). */
export type StepId = 'welcome' | 'accounts' | 'sessions' | 'style' | 'voice' | 'jarvis' | 'done';

export const STEP_ORDER: readonly StepId[] = ['welcome', 'accounts', 'sessions', 'style', 'voice', 'jarvis', 'done'];

export const STEP_TITLE: Readonly<Record<StepId, string>> = {
  welcome: 'Boas-vindas',
  accounts: 'Contas',
  sessions: 'Sessões',
  style: 'Estilo de uso',
  voice: 'Voz',
  jarvis: 'Modo Jarvis',
  done: 'Pronto',
};

export { STYLE_OPTIONS } from '../permission/style';

/** The first two promises of the welcome; the third, about privacy, depends on the active brain. */
export const WELCOME_LINES: readonly string[] = [
  'O Jarbas é o maestro das suas sessões do Claude Code, Codex e opencode: você fala ou digita, ele cuida.',
  'Só pergunta quando há risco de verdade, e comandos que podem apagar algo sempre pedem o seu clique.',
];

/** The privacy promise: what stays here, what goes to the brain (`destination`: see brainDestination) and what the Jarbas never keeps. */
export const welcomePrivacyLine = (destination: string): string =>
  `Memória, tarefas e histórico ficam neste computador; a conversa vai para ${destination}. Não guardo senha, token nem chave das suas ferramentas.`;

/** The three promises of the welcome, in order. */
export const welcomeLines = (destination: string): readonly string[] => [...WELCOME_LINES, welcomePrivacyLine(destination)];

/** The small label over each of the welcome's three promises (same order as `welcomeLines`). */
export const WELCOME_KICKERS: readonly string[] = ['Maestro', 'Risco', 'Privacidade'];

/** The name as the greeting shows it: one line, trimmed, at most 40 characters (the field itself keeps what was typed). */
export const greetingName = (name: string): string => name.replace(/\s+/g, ' ').trim().slice(0, 40);

/** The welcome's live greeting: reacts to the name being typed. */
export const greeting = (name: string): string => {
  const n = greetingName(name);
  return n === '' ? 'Digite o seu nome e eu me apresento.' : `Prazer, ${n}.`;
};

/** "Progresso": the step's position as a fraction (1 of 7 → 1/7). */
export const stepProgress = (index: number, total: number): number => (total <= 0 ? 0 : Math.min(1, Math.max(0, (index + 1) / total)));

/** The closing step's "Experimente agora" (the examples come from commands/model.ts). */
export const TRY_TITLE = 'Experimente agora';
export const TRY_NOTE_BOX = 'Clique num pedido: ele vai para a caixa de mensagem, sem ser enviado, e este tutorial se conclui. Você revisa e envia.';
export const TRY_NOTE_CLIPBOARD = 'Clique num pedido para copiá-lo (no modo sistema não há caixa de texto): cole numa sessão ou diga em voz alta.';
export const TRY_SEE_ALL = 'Ver tudo o que dá para pedir';

/** Modo Jarvis step: the lead, what happens in order, and the notice that is always on screen. */
export const JARVIS_LEAD = 'O Modo Jarvis é uma rotina pronta: com um comando seu, o Jarbas abre o seu dia sozinho.';
export const JARVIS_STEPS: readonly string[] = [
  'Toca “Back in Black” no Spotify por 15 segundos.',
  'Cumprimenta você pelo nome.',
  'Abre os três sites no navegador.',
  'Lê as manchetes, o Bitcoin e o medo e ganância.',
  'Resume as tarefas do dia.',
];
export const JARVIS_NOTICE = 'Os três sites (End Times, Jornal Bitcoin e GasNow) são do criador do Jarbas. Dá para trocar tudo em Menu → Capacidades → Rotinas.';
export const JARVIS_VOICE_OFF = 'As palmas só funcionam com a voz ligada.';
export const JARVIS_UNAVAILABLE = 'O Modo Jarvis está indisponível: as rotinas ainda não chegaram. Dá para avançar e criá-lo depois em Menu → Capacidades → Rotinas.';
export const JARVIS_CHECK_LABEL = 'Ligar o Modo Jarvis';

export const DONE_REVIEW_LINE = 'Está tudo pronto. Você pode rever estes passos quando quiser em Menu → Sistema → Ajuda e tutorial (Primeiros passos).';
/** The closing prompt when the voice is ready: the first thing to say. */
export const DONE_VOICE_PROMPT = 'Diga “Jarbas, o que tem rodando?”';
/** The closing line when the voice is not ready (it is optional and can be set up whenever the user wants). */
export const DONE_VOICE_LATER = 'A voz é opcional: dá para configurá-la quando quiser, no passo “Voz” dos Primeiros passos ou em Voz.';

/** The closing step's lines: it ends with what to say when the voice is on and its engines are ready. */
export function doneLines(voiceReady: boolean): readonly string[] {
  return [DONE_REVIEW_LINE, voiceReady ? DONE_VOICE_PROMPT : DONE_VOICE_LATER];
}

/** Accounts step: how each state reads (the state comes from the daemon's read-only probe; never an e-mail, a plan or a token). */
export const ACCOUNT_STATE_LABEL: Readonly<Record<AccountState, string>> = {
  logged_in: 'conectado',
  logged_out: 'não conectado',
  not_installed: 'não instalado',
  unknown: 'instalado — o login é conferido pela própria ferramenta',
};

/** The fixed text of each refusal code of `open_account_login` (the daemon's error text IS the code; never shown raw). */
export const ACCOUNT_CODE_LABEL: Readonly<Record<AccountCode, string>> = {
  not_installed: 'a ferramenta não está instalada',
  launch_failed: 'não consegui abrir o terminal',
  unsupported_platform: 'abrir o terminal só funciona no Windows',
  busy: 'acabei de abrir o terminal; aguarde alguns segundos',
};

/** Anything that is not one of the codes (a timeout, a closed connection). */
export const ACCOUNT_FALLBACK_LABEL = 'não consegui falar com o Jarbas';

export const ACCOUNTS_INTRO =
  'O login acontece numa janela do terminal do Windows, fora do Jarbas. O Jarbas só confere se a ferramenta está instalada e conectada; ele não guarda senha, token nem chave.';

export const INSTALL_HINT: Readonly<Record<AccountProvider, string>> = {
  claude: 'Instale o Claude Code e clique em “Conferir de novo”.',
  codex: 'Instale o Codex e clique em “Conferir de novo”.',
  opencode: 'Instale o opencode e clique em “Conferir de novo”.',
};

/** The refusal code carried by an error from `open_account_login` (its message is the code), or undefined. */
export function accountCode(err: unknown): AccountCode | undefined {
  const message = err instanceof Error ? err.message.trim() : typeof err === 'string' ? err.trim() : '';
  const r = AccountCodeSchema.safeParse(message);
  return r.success ? r.data : undefined;
}

/** The step after `id` in `steps` (or `id` itself at the end). */
export function nextStep(id: StepId, steps: readonly StepId[] = STEP_ORDER): StepId {
  const i = steps.indexOf(id);
  return steps[Math.min(i + 1, steps.length - 1)] ?? id;
}

/** The step before `id` in `steps` (or `id` itself at the start). */
export function prevStep(id: StepId, steps: readonly StepId[] = STEP_ORDER): StepId {
  const i = steps.indexOf(id);
  return steps[Math.max(i - 1, 0)] ?? id;
}
