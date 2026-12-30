import { sanitize, sanitizeBlock } from '@jarbas/client';
import { type Routine, type RoutinesState, type SessionStatus, TASK_STATUS_LABEL, type Task, type VoiceState } from '@jarbas/protocol';
import type { ReactorState } from '../../dock/model';
import type { CoreState } from '../../orb/core3d-params';
import type { SessionView, UiState } from '../../state/types';

/*
 * The HUD's view model (Modo Jarvis, phase 2): pure functions from the page's store to what the panels print. Everything
 * that ends up on screen passes through `sanitize` and is rendered as TEXT by the components — a session's output, a task
 * title or a card's summary are untrusted (they can come from a file, a web page, another model).
 */

export const PANEL_MAX = 6;
export const TASK_MAX = 5;
export const ROUTINE_MAX = 3;
export const CARD_MAX = 4;
export const TRANSCRIPT_MAX = 6;
export const LINE_MAX = 90;
export const NAME_MAX = 40;
const TERMINAL: ReadonlySet<SessionStatus> = new Set(['done', 'stopped', 'error']);

/** The three states a panel shows. */
export type PanelState = 'rodando' | 'aguardando' | 'parada';

export function panelState(status: SessionStatus): PanelState {
  if (status === 'running' || status === 'starting') return 'rodando';
  if (status === 'waiting_user') return 'aguardando';
  return 'parada';
}

export interface SessionPanel {
  id: string;
  name: string;
  project: string;
  preset: string;
  state: PanelState;
  /** The last non-empty output line, plain text, truncated ('' when there is none yet). */
  line: string;
}

/**
 * The last non-empty line of a terminal's raw output as plain text: escape sequences and control characters out
 * (a bare carriage return counts as a new line: the newest rewrite wins), whitespace collapsed, truncated with an ellipsis.
 */
export function lastLine(raw: string, max = LINE_MAX): string {
  const lines = sanitizeBlock(raw).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    const t = sanitize(l.replace(/\s+/g, ' ').trim(), max);
    if (t.length > 0) return t;
  }
  return '';
}

const baseName = (root: string): string => root.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? root;

/** The registered project's name, else the folder's name. */
export function projectLabel(root: string, projects: readonly { root: string; name: string }[]): string {
  const p = projects.find((x) => x.root === root);
  return sanitize(p?.name ?? baseName(root), NAME_MAX);
}

/**
 * The panels around the core: live worker sessions only (finished ones are history), oldest first so a panel never jumps
 * when another session starts; at most `max`, the rest is counted in `extra`.
 */
export function buildSessionPanels(sessions: Readonly<Record<string, SessionView>>, projects: readonly { root: string; name: string }[], lines: ReadonlyMap<string, string>, max = PANEL_MAX): { panels: SessionPanel[]; extra: number } {
  const live = Object.values(sessions)
    .filter((s) => s.role === 'worker' && !TERMINAL.has(s.status))
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const panels = live.slice(0, max).map(
    (s): SessionPanel => ({
      id: s.id,
      name: sanitize(s.title, NAME_MAX) || 'sessão',
      project: projectLabel(s.projectRoot, projects),
      preset: sanitize(s.preset, 40),
      state: panelState(s.status),
      line: lines.get(s.id) ?? '',
    }),
  );
  return { panels, extra: Math.max(0, live.length - panels.length) };
}

export interface TaskRow {
  id: number;
  title: string;
  status: string;
}

/** Active tasks (not closed, not archived): the ones in progress first, then the most recently touched. */
export function activeTasks(tasks: readonly Task[], max = TASK_MAX): { rows: TaskRow[]; extra: number } {
  const open = tasks.filter((t) => t.archivedAt === null && t.status !== 'concluida' && t.status !== 'cancelada');
  open.sort((a, b) => Number(b.status === 'em_andamento') - Number(a.status === 'em_andamento') || b.lastActivityAt - a.lastActivityAt || a.id - b.id);
  return { rows: open.slice(0, max).map((t) => ({ id: t.id, title: sanitize(t.title, 70), status: TASK_STATUS_LABEL[t.status] })), extra: Math.max(0, open.length - max) };
}

export interface RoutineRow {
  id: string;
  name: string;
  at: number;
  when: string;
}

const pad = (n: number) => String(n).padStart(2, '0');
const hhmm = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const dayStart = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/** "em 12 min", "hoje 18:00", "amanhã 08:00" or "08/12 08:00". */
export function whenLabel(at: number, now: Date): string {
  const d = new Date(at);
  const mins = Math.round((at - now.getTime()) / 60_000);
  if (mins >= 0 && mins < 60) return mins <= 0 ? 'agora' : `em ${mins} min`;
  const days = Math.round((dayStart(d) - dayStart(now)) / 86_400_000);
  if (days === 0) return `hoje ${hhmm(d)}`;
  if (days === 1) return `amanhã ${hhmm(d)}`;
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${hhmm(d)}`;
}

/** The next time of a routine that has a time (daily, interval); the other triggers fire on a word, a clap or an arrival: no time to show. */
function nextAt(r: Routine, now: Date): number | undefined {
  if (r.trigger.kind === 'daily') {
    const t = new Date(now.getFullYear(), now.getMonth(), now.getDate(), r.trigger.hour, r.trigger.minute, 0, 0);
    if (t.getTime() <= now.getTime()) t.setDate(t.getDate() + 1);
    return t.getTime();
  }
  if (r.trigger.kind === 'intervalo') return r.nextRunAt !== undefined && r.nextRunAt > 0 ? Math.max(r.nextRunAt, now.getTime()) : undefined;
  return undefined;
}

/** The next routines that fire by the clock, soonest first. */
export function nextRoutines(state: RoutinesState | undefined, now: Date, max = ROUTINE_MAX): RoutineRow[] {
  if (!state) return [];
  const rows: RoutineRow[] = [];
  for (const r of state.routines) {
    if (!r.enabled) continue;
    const at = nextAt(r, now);
    if (at !== undefined) rows.push({ id: r.id, name: sanitize(r.name, 50), at, when: whenLabel(at, now) });
  }
  return rows.sort((a, b) => a.at - b.at).slice(0, max);
}

export interface CardRow {
  id: string;
  /** `jarbas`: the Jarbas asks to do something; `claude` / `codex` / `antigravity` / `opencode`: a session of that agent asks for a permission. */
  kind: 'jarbas' | 'claude' | 'codex' | 'antigravity' | 'opencode';
  text: string;
}

const agentKind = (preset: string | undefined): 'claude' | 'codex' | 'antigravity' | 'opencode' =>
  preset === 'codex' || preset === 'antigravity' || preset === 'opencode' ? preset : 'claude';

/** The cards waiting for a click (read-only here: the decision stays on the island/dock). */
export function pendingCardRows(state: Pick<UiState, 'approvals' | 'permissionCards'> & Partial<Pick<UiState, 'sessions'>>, now: number, max = CARD_MAX): { rows: CardRow[]; count: number } {
  const all: CardRow[] = [
    ...state.approvals.filter((r) => r.expiresAt > now).map((r): CardRow => ({ id: `b:${r.id}`, kind: 'jarbas', text: sanitize(r.summary, 80) })),
    ...state.permissionCards.map((c): CardRow => ({ id: `p:${c.id}`, kind: agentKind(state.sessions?.[c.sessionId]?.preset), text: sanitize(`${c.tool}: ${c.summary}`, 80) })),
  ];
  return { rows: all.slice(0, max), count: all.length };
}

export interface TranscriptRow {
  id: number;
  who: 'voce' | 'jarbas';
  text: string;
}

/** The last lines of the live conversation (what was said and what Jarbas answered); notes, errors and partial blocks are left out. */
export function transcriptRows(conversation: UiState['conversation'], max = TRANSCRIPT_MAX): TranscriptRow[] {
  const rows: TranscriptRow[] = [];
  for (let i = conversation.length - 1; i >= 0 && rows.length < max; i--) {
    const c = conversation[i]!;
    if (c.kind === 'user' && c.failed !== true) rows.unshift({ id: c.id, who: 'voce', text: sanitize(c.text, 140) });
    else if (c.kind === 'jarbas' && c.partial !== true) rows.unshift({ id: c.id, who: 'jarbas', text: sanitize(c.text, 140) });
  }
  return rows;
}

/**
 * The core's state: an error is red, a waiting confirmation is amber, then what Jarbas is doing (listening, thinking,
 * speaking), then dim when the voice is off or muted and nothing else is going on, else the resting core.
 */
export function deriveCoreState(o: { reactor: ReactorState; pendingCards: number; voice: Pick<VoiceState, 'enabled' | 'muted'> | undefined }): CoreState {
  if (o.reactor === 'error') return 'error';
  if (o.pendingCards > 0) return 'confirm';
  if (o.reactor !== 'idle') return o.reactor;
  if (!o.voice || !o.voice.enabled || o.voice.muted) return 'muted';
  return 'idle';
}

/** "terça, 8 de dezembro" and "14:05" in the user's language. */
export function clockLabel(now: Date): { time: string; date: string } {
  const date = new Intl.DateTimeFormat('pt-BR', { weekday: 'long', day: 'numeric', month: 'long' }).format(now);
  return { time: hhmm(now), date };
}

/** "há 12 min", "há 3 h", "há 2 d"; under a minute (or a clock ahead of ours) is "agora". */
export function agoLabel(at: number, now: number): string {
  const min = Math.floor((now - at) / 60_000);
  if (min < 1) return 'agora';
  if (min < 60) return `há ${min} min`;
  return min < 24 * 60 ? `há ${Math.floor(min / 60)} h` : `há ${Math.floor(min / (24 * 60))} d`;
}

/** "Índice Ω 3 de 5 · tensão 4 de 5", with what there is. */
export function worldIndexLabel(w: { omega?: number; tension?: number }): string | undefined {
  const parts = [w.omega === undefined ? '' : `Índice Ω ${w.omega} de 5`, w.tension === undefined ? '' : `${w.omega === undefined ? 'Tensão' : 'tensão'} ${w.tension} de 5`].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}
