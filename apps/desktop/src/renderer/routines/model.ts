/** Pure helpers of the routines in the renderer (Plan 3R): fixed PT-BR labels, ids, the island's running name. */
import { ROUTINE_PRESET_LABEL, AUTONOMY_LABEL, JARVIS_ROUTINE, type RoutineAction, type RoutineNewsSource, type RoutineInput, type RoutineTrigger, type RoutinesState } from '@jarbas/protocol';
import type { RoutineProblemCode } from '@jarbas/voice';

export const TRIGGER_KIND_LABEL: Record<RoutineTrigger['kind'], string> = {
  phrase: 'frase depois da ativação',
  claps3: 'três palmas',
  daily: 'todo dia num horário',
  start: 'ao abrir o app',
  intervalo: 'a cada N minutos',
  chegada: 'quando eu chegar (câmera)',
};
export const ACTION_KIND_LABEL: Record<RoutineAction['kind'], string> = {
  speak: 'falar',
  briefing: 'resumo do dia',
  open_project: 'abrir sessão do projeto',
  focus_task: 'trazer tarefa à frente',
  lower_autonomy: 'baixar a autonomia',
  voice: 'voz',
  new_conversation: 'conversa nova',
  brain_say: 'mandar texto ao Jarbas',
  run_skill: 'rodar skill',
  greet: 'cumprimentar pelo nome',
  music: 'tocar música no Spotify',
  open_sites: 'abrir sites',
  news: 'ler notícias e mercado',
};
export const NEWS_SOURCE_LABEL: Record<RoutineNewsSource, string> = { jornal_bitcoin: 'Jornal Bitcoin', gasnow: 'GasNow (Bitcoin e medo e ganância)', endtimes: 'EndTimes (mundo agora)' };
/** The track of the ready-made Modo Jarvis: the one that has a name on screen. */
const JARVIS_TRACK = JARVIS_ROUTINE.actions.find((a) => a.kind === 'music');
const siteHost = (url: string): string => {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
};
export const pad2 = (n: number): string => String(n).padStart(2, '0');

export function triggerLabel(t: RoutineTrigger): string {
  switch (t.kind) {
    case 'phrase':
      return `frase “${t.text}”`;
    case 'claps3':
      return 'três palmas';
    case 'daily':
      return `todo dia às ${pad2(t.hour)}:${pad2(t.minute)}`;
    case 'start':
      return 'ao abrir o app';
    case 'chegada':
      return `quando eu chegar, depois de ${t.awayHours} ${t.awayHours === 1 ? 'hora' : 'horas'} fora (câmera)`;
    case 'intervalo':
      return t.minutes % 60 === 0 ? `a cada ${t.minutes / 60} ${t.minutes === 60 ? 'hora' : 'horas'}` : `a cada ${t.minutes} minutos`;
  }
}

export interface ActionContext {
  projectName(root: string): string | undefined;
  taskTitle(id: number): string | undefined;
  /** run_skill: true when the skill is no longer installed (the routine is kept, shown as such). */
  skillMissing?(name: string): boolean;
}

/** The voice action as one choice in the editor (two booleans would make four confusing checkboxes). */
export type VoiceOption = 'on' | 'off' | 'mute' | 'unmute';
export const VOICE_OPTION_LABEL: Record<VoiceOption, string> = { on: 'ligar a voz', off: 'desligar a voz', mute: 'silenciar o microfone', unmute: 'reativar o microfone' };
export const VOICE_ACTION_OPTIONS: readonly VoiceOption[] = ['on', 'off', 'mute', 'unmute'];
export function voiceActionOf(opt: VoiceOption): Extract<RoutineAction, { kind: 'voice' }> {
  switch (opt) {
    case 'on':
      return { kind: 'voice', enabled: true };
    case 'off':
      return { kind: 'voice', enabled: false };
    case 'mute':
      return { kind: 'voice', muted: true };
    case 'unmute':
      return { kind: 'voice', muted: false };
  }
}
export function voiceOptionOf(a: Extract<RoutineAction, { kind: 'voice' }>): VoiceOption {
  if (a.enabled !== undefined) return a.enabled ? 'on' : 'off';
  return a.muted ? 'mute' : 'unmute';
}

export function actionLabel(a: RoutineAction, ctx: ActionContext): string {
  switch (a.kind) {
    case 'speak':
      return `falar “${a.text}”`;
    case 'briefing':
      return 'resumo do dia';
    case 'open_project':
      return `abrir sessão do projeto ${ctx.projectName(a.projectId) ?? '(projeto removido)'}${a.preset !== undefined ? ` (${ROUTINE_PRESET_LABEL[a.preset]})` : ''}`;
    case 'focus_task':
      return `trazer a tarefa ${ctx.taskTitle(a.taskId) ?? `#${a.taskId} (não encontrada)`} à frente`;
    case 'lower_autonomy':
      return `baixar a autonomia para ${AUTONOMY_LABEL[a.level]}`;
    case 'voice':
      return VOICE_OPTION_LABEL[voiceOptionOf(a)];
    case 'new_conversation':
      return 'conversa nova';
    case 'brain_say':
      return `mandar ao Jarbas “${a.text}”`;
    case 'run_skill':
      return `rodar a skill ${a.skill}${ctx.skillMissing?.(a.skill) ? ' (skill removida)' : ''} no projeto ${ctx.projectName(a.projectId) ?? '(projeto removido)'}${a.args !== undefined ? ` com o pedido “${a.args}”` : ''}`;
    case 'greet':
      return 'cumprimentar pelo nome';
    case 'music':
      return `tocar ${JARVIS_TRACK?.kind === 'music' && JARVIS_TRACK.track === a.track ? 'Back in Black' : a.track} no Spotify por ${a.seconds} s`;
    case 'open_sites':
      return `abrir ${a.urls.map(siteHost).join(', ')}`;
    case 'news':
      return `ler notícias e mercado (${a.sources.map((s) => NEWS_SOURCE_LABEL[s]).join(', ')}; ${a.items} ${a.items === 1 ? 'item' : 'itens'} de cada)`;
  }
}

/** The list problems (@jarbas/voice routineProblems) as the user reads them. */
export const ROUTINE_PROBLEM_LABEL: Record<RoutineProblemCode, string> = {
  too_many: 'no máximo 20 rotinas',
  duplicate_id: 'identificador repetido',
  phrase_empty: 'a frase precisa de pelo menos uma palavra',
  phrase_words: 'a frase tem no máximo 5 palavras',
  phrase_reserved: 'essa frase é um comando da voz (parar, cancela, repete, confirmo…): escolha outra',
  phrase_duplicate: 'já existe uma rotina com essa frase',
  claps3_duplicate: 'só uma rotina pode usar três palmas',
  start_duplicate: 'só uma rotina pode rodar ao abrir o app',
  brain_say_reserved: 'uma rotina nunca confirma nem recusa pedidos: o texto ao Jarbas não pode começar com confirmo ou recuso',
};
/** The one-line rule of a skill request (the same the protocol and the daemon apply). */
export const SKILL_ARGS_PROBLEM = 'o pedido da skill é uma linha, sem aspas, % ou !';
export const INVALID_ROUTINE = 'rotina inválida: confira os campos';
export const NO_STATE = 'Rotinas indisponíveis: o estado ainda não chegou.';

export function newRoutineId(existing: readonly { id: string }[]): string {
  for (let n = 1; ; n++) {
    const id = `rotina-${n}`;
    if (!existing.some((r) => r.id === id)) return id;
  }
}

export const emptyRoutine = (id: string): RoutineInput => ({ id, name: 'Nova rotina', enabled: true, trigger: { kind: 'phrase', text: '' }, actions: [{ kind: 'speak', text: '' }] });

/** The island's "rotina: ‹nome›" while a routine runs. */
export function runningRoutineName(s: RoutinesState | undefined): string | undefined {
  if (s?.running === undefined) return undefined;
  const id = s.running;
  return s.routines.find((r) => r.id === id)?.name;
}
