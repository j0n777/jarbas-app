import { AUTONOMY_LABEL, type AutonomyLevel, type AutonomyState, BRIEFING_MAX, BRIEFING_TITLES, type SessionInfo, TERMINAL_STATUSES, type Task, isClosedStatus } from '@jarbas/protocol';
import { normalizeForSpeech, safeCut, speakTitle } from '@jarbas/voice';

/** What the briefing is made of; a missing part is simply not spoken (spec §4: a failed listing is omitted). */
export interface BriefingParts {
  tasks?: readonly Task[];
  requests?: number;
  sessions?: number;
  autonomy?: AutonomyLevel;
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
const joinPt = (xs: readonly string[]): string => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} e ${xs[xs.length - 1]}`);
const isActive = (t: Task): boolean => !isClosedStatus(t.status) && t.archivedAt === null;

/** By the LOCAL hour of `now`: "Bom dia" before 12:00, "Boa tarde" 12:00-17:59, "Boa noite" otherwise. */
export function greeting(now: number): string {
  const h = new Date(now).getHours();
  if (h < 12) return 'Bom dia';
  if (h >= 12 && h < 18) return 'Boa tarde';
  return 'Boa noite';
}

/**
 * "‹Bom dia›. Você tem N tarefas ativas, M pedidos aguardando e K sessões abertas. Autonomia global: perguntar.
 * Tarefas: ‹até 3 títulos›." The greeting follows the local hour of `now` (ms). Titles go through the voice's title
 * sanitization (speakTitle: URLs → domain, no spoofing punctuation, no reserved lead-in); the whole thing through
 * normalizeForSpeech and is cut at BRIEFING_MAX. `greeted`: the routine already greeted the user (Modo Jarvis), so it starts at the counts.
 */
export function briefingText(p: BriefingParts, now: number, greeted = false): string {
  const active = p.tasks?.filter(isActive);
  const counts: string[] = [];
  if (active) counts.push(plural(active.length, 'tarefa ativa', 'tarefas ativas'));
  if (p.requests !== undefined) counts.push(plural(p.requests, 'pedido aguardando', 'pedidos aguardando'));
  if (p.sessions !== undefined) counts.push(plural(p.sessions, 'sessão aberta', 'sessões abertas'));
  const parts = greeted ? [] : [`${greeting(now)}.`];
  if (counts.length > 0) parts.push(`Você tem ${joinPt(counts)}.`);
  if (p.autonomy !== undefined) parts.push(`Autonomia global: ${AUTONOMY_LABEL[p.autonomy].toLowerCase()}.`);
  if (active && active.length > 0) {
    const titles = active
      .slice(0, BRIEFING_TITLES)
      .map((t) => speakTitle(t.title))
      .filter((t): t is string => t !== undefined);
    if (titles.length > 0) parts.push(`Tarefas: ${titles.join(', ')}.`);
  }
  return safeCut(normalizeForSpeech(parts.join(' ')).speak, BRIEFING_MAX);
}

/** The daemon listings the briefing reads (the runner's bridge fits). */
export interface BriefingSources {
  listTasks(): Promise<readonly Task[]>;
  listBrainRequests(): Promise<readonly unknown[]>;
  listSessions(): Promise<readonly SessionInfo[]>;
  getAutonomy(): Promise<AutonomyState>;
}

/** Every listing in parallel; one that failed is left out of the sentence and the result is `partial` (briefing_partial). */
export async function composeBriefing(src: BriefingSources, now: number, greeted = false): Promise<{ text: string; partial: boolean }> {
  const [tasks, requests, sessions, autonomy] = await Promise.allSettled([src.listTasks(), src.listBrainRequests(), src.listSessions(), src.getAutonomy()]);
  const parts: BriefingParts = {};
  if (tasks.status === 'fulfilled' && Array.isArray(tasks.value)) parts.tasks = tasks.value;
  if (requests.status === 'fulfilled' && Array.isArray(requests.value)) parts.requests = requests.value.length;
  if (sessions.status === 'fulfilled' && Array.isArray(sessions.value)) parts.sessions = sessions.value.filter((s) => s.role !== 'brain' && !TERMINAL_STATUSES.includes(s.status)).length;
  if (autonomy.status === 'fulfilled' && autonomy.value && typeof autonomy.value === 'object') parts.autonomy = autonomy.value.global;
  const partial = parts.tasks === undefined || parts.requests === undefined || parts.sessions === undefined || parts.autonomy === undefined;
  return { text: briefingText(parts, now, greeted), partial };
}
