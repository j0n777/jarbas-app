import { sanitize } from '@jarbas/client';
import { READY_ROUTINES, type RoutinesState, type SessionStatus, type Task } from '@jarbas/protocol';
import type { SessionView } from '../../state/types';

/*
 * The island's state model: what the page shows, how big the pill is and what each view of the hub lists. Pure (vitest).
 * The window around it is main's (main/windows/island.ts): a fixed width, taller only for a card.
 */

export type IslandMode = 'rest' | 'hub' | 'active' | 'routine' | 'attention';

export interface IslandInput {
  /** A card or a notice waits for the user. */
  attention: boolean;
  /** The running routine's name. */
  routine?: string | undefined;
  /** Listening, transcribing, thinking or speaking (or the grace time after it, or a fresh error). */
  active: boolean;
  /** The pointer is over the pill, or the keyboard focus is inside it. */
  hover: boolean;
  /** The reactor was clicked: the hub stays open. */
  pinned?: boolean;
}

export interface IslandView {
  mode: IslandMode;
  /** The quick controls row is shown under a caption or a routine (the hub and a card have their own buttons). */
  controls: boolean;
  width: number;
  /** Undefined: as tall as its content (the card). */
  height: number | undefined;
}

export const ISLAND_SIZE = {
  rest: { width: 200, height: 34 },
  hub: { width: 440, height: 236 },
  active: { width: 440, height: 76 },
  routine: { width: 360, height: 48 },
  attention: { width: 460, height: undefined },
} as const satisfies Record<IslandMode, { width: number; height: number | undefined }>;
/** The controls row under an active or routine pill. */
export const CONTROLS_ROW_H = 40;

export function islandView({ attention, routine, active, hover, pinned = false }: IslandInput): IslandView {
  const mode: IslandMode = attention ? 'attention' : pinned ? 'hub' : active ? (routine !== undefined ? 'routine' : 'active') : routine !== undefined ? 'routine' : hover ? 'hub' : 'rest';
  const controls = hover && (mode === 'active' || mode === 'routine');
  const size = ISLAND_SIZE[mode];
  return { mode, controls, width: size.width, height: controls && size.height !== undefined ? size.height + CONTROLS_ROW_H : size.height };
}

export type IslandTone = 'idle' | 'listening' | 'thinking' | 'speaking' | 'error' | 'attention' | 'muted';

/** The colour of the reactor, the rim and the glow: what needs the user first, then the voice, then a muted microphone. */
export function islandTone({ attention, voice, waiting, muted }: { attention: boolean; voice: Exclude<IslandTone, 'attention' | 'muted'>; waiting: number; muted: boolean }): IslandTone {
  if (attention || (voice === 'idle' && waiting > 0)) return 'attention';
  return voice === 'idle' && muted ? 'muted' : voice;
}

/** The words under the reactor: they always say what the colour says. */
export const TONE_LABEL: Readonly<Record<IslandTone, string>> = {
  idle: 'pronto',
  listening: 'ouvindo',
  thinking: 'pensando',
  speaking: 'falando',
  error: 'erro na voz',
  attention: 'aguardando você',
  muted: 'sem microfone',
};

export const HUB_TABS = [
  { id: 'agora', label: 'Agora', icon: 'hud' },
  { id: 'sessoes', label: 'Sessões', icon: 'agents' },
  { id: 'tarefas', label: 'Tarefas', icon: 'tasks' },
  { id: 'mundo', label: 'Mundo', icon: 'map' },
  { id: 'rotinas', label: 'Rotinas', icon: 'routines' },
] as const;
export type HubTab = (typeof HUB_TABS)[number]['id'];

export const isHubTab = (v: unknown): v is HubTab => HUB_TABS.some((t) => t.id === v);

/** The tab an arrow key, Home or End moves to; undefined for any other key. */
export function tabForKey(current: HubTab, key: string): HubTab | undefined {
  const i = HUB_TABS.findIndex((t) => t.id === current);
  const n = HUB_TABS.length;
  if (key === 'ArrowRight') return HUB_TABS[(i + 1) % n]!.id;
  if (key === 'ArrowLeft') return HUB_TABS[(i + n - 1) % n]!.id;
  if (key === 'Home') return HUB_TABS[0].id;
  if (key === 'End') return HUB_TABS[n - 1]!.id;
  return undefined;
}

export const SESSION_MAX = 4;
export const TASK_ROWS = 4;
export const HEADLINE_MAX = 3;

const TERMINAL: ReadonlySet<SessionStatus> = new Set(['done', 'stopped', 'error']);
const AGENT_NAME: Readonly<Record<string, string>> = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini', opencode: 'OpenCode', shell: 'Terminal' };

export type SessionDot = 'waiting' | 'running' | 'stalled';
export interface SessionRow {
  id: string;
  agent: string;
  title: string;
  dot: SessionDot;
  state: string;
  at: number;
}

/** Live worker sessions: the ones waiting for the user first, then the most recently changed. */
export function sessionRows(sessions: Iterable<SessionView>, max = SESSION_MAX): { rows: SessionRow[]; extra: number } {
  const all: SessionRow[] = [];
  for (const s of sessions) {
    if (s.role !== 'worker' || TERMINAL.has(s.status)) continue;
    const dot: SessionDot = s.askingUser || s.status === 'waiting_user' ? 'waiting' : s.status === 'stalled' ? 'stalled' : 'running';
    const agent = sanitize(AGENT_NAME[s.preset] ?? s.preset, 20) || 'agente';
    all.push({ id: s.id, agent, title: sanitize(s.title, 60) || 'sessão', dot, state: dot === 'waiting' ? 'aguardando você' : dot === 'stalled' ? 'parada' : 'rodando', at: s.updatedAt });
  }
  all.sort((a, b) => Number(b.dot === 'waiting') - Number(a.dot === 'waiting') || b.at - a.at || a.id.localeCompare(b.id));
  return { rows: all.slice(0, max), extra: Math.max(0, all.length - max) };
}

export const tasksInProgress = (tasks: readonly Task[]): number => tasks.filter((t) => t.archivedAt === null && t.status === 'em_andamento').length;

/** The ready greetings ("Bom dia", "Boa tarde", "Boa noite") the user has added. */
export function readyGreetings(state: RoutinesState | undefined): { id: string; name: string }[] {
  if (!state) return [];
  return READY_ROUTINES.flatMap((ready) => {
    const r = state.routines.find((x) => x.id === ready.id);
    return r ? [{ id: r.id, name: sanitize(r.name, 40) }] : [];
  });
}
