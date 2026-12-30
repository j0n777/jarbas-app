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

/** How many titles a recap names in each sentence. */
const named = (titles: readonly (string | undefined)[]): string => {
  const t = titles.flatMap((x) => speakTitle(x ?? '') ?? []).slice(0, BRIEFING_TITLES);
  return t.length === 0 ? '' : `: ${t.join(', ')}`;
};

export type RecapSources = Pick<BriefingSources, 'listTasks' | 'listBrainRequests' | 'listSessions'>;

/**
 * The `recap` action, one sentence each, from the app's own lists (never the brain). 'morning': what waits for the user and the sessions
 * that ended today. 'day': the tasks concluded today, what still runs and what stays for tomorrow. "Today" is the local day of `now`; a
 * session that ended is dated by its last update. A listing that failed leaves its sentences out (`partial`).
 */
export async function composeRecap(src: RecapSources, since: 'morning' | 'day', now: number): Promise<{ lines: string[]; partial: boolean }> {
  const [t, r, s] = await Promise.allSettled([src.listTasks(), src.listBrainRequests(), src.listSessions()]);
  const tasks = t.status === 'fulfilled' && Array.isArray(t.value) ? t.value : undefined;
  const requests = r.status === 'fulfilled' && Array.isArray(r.value) ? r.value.length : undefined;
  const sessions = s.status === 'fulfilled' && Array.isArray(s.value) ? s.value.filter((x) => x.role !== 'brain') : undefined;
  const start = new Date(now).setHours(0, 0, 0, 0);
  const lines: string[] = [];
  const running = sessions?.filter((x) => x.status === 'running' || x.status === 'starting' || x.status === 'stalled').length;
  if (since === 'morning') {
    const waiting = sessions?.filter((x) => x.status === 'waiting_user').length;
    const wait = [...(requests ? [plural(requests, 'pedido', 'pedidos')] : []), ...(waiting ? [plural(waiting, 'sessão', 'sessões')] : [])];
    if (wait.length > 0) lines.push(`Esperando você: ${joinPt(wait)}.`);
    else if (requests !== undefined || waiting !== undefined) lines.push('Nada esperando você.');
    if (sessions) {
      const done = sessions.filter((x) => x.status === 'done' && x.updatedAt >= start);
      const failed = sessions.filter((x) => x.status === 'error' && x.updatedAt >= start);
      lines.push(done.length === 0 ? 'Nenhuma sessão terminou hoje.' : `Hoje ${done.length === 1 ? 'terminou' : 'terminaram'} ${plural(done.length, 'sessão', 'sessões')}${named(done.map((x) => x.title))}.`);
      if (failed.length > 0) lines.push(`${plural(failed.length, 'sessão parou', 'sessões pararam')} com erro${named(failed.map((x) => x.title))}.`);
    }
  } else {
    const active = tasks?.filter(isActive);
    if (tasks) {
      const done = tasks.filter((x) => x.status === 'concluida' && x.doneAt !== null && x.doneAt >= start);
      lines.push(done.length === 0 ? 'Nenhuma tarefa concluída hoje.' : `Hoje você concluiu ${plural(done.length, 'tarefa', 'tarefas')}${named(done.map((x) => x.title))}.`);
    }
    const doing = active?.filter((x) => x.status === 'em_andamento').length;
    const still = [...(running ? [plural(running, 'sessão', 'sessões')] : []), ...(doing ? [plural(doing, 'tarefa em andamento', 'tarefas em andamento')] : [])];
    if (still.length > 0) lines.push(`Ainda rodando: ${joinPt(still)}.`);
    const later = active?.filter((x) => x.status !== 'em_andamento') ?? [];
    const rest = [...(later.length > 0 ? [plural(later.length, 'tarefa', 'tarefas')] : []), ...(requests ? [plural(requests, 'pedido aguardando', 'pedidos aguardando')] : [])];
    if (rest.length > 0) lines.push(`Para amanhã ficam ${joinPt(rest)}${named(later.map((x) => x.title))}.`);
  }
  return { lines: lines.map((l) => safeCut(normalizeForSpeech(l).speak, BRIEFING_MAX)), partial: !tasks || requests === undefined || !sessions };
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
