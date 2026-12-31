import { sanitize } from '@jarbas/client';
import type { BoardGroup, BoardItem, BoardRef, SessionStatus } from '@jarbas/protocol';

export const ROW_H = 30;
/** Rows drawn above and below the visible ones. */
export const OVERSCAN = 8;
export const PINNED = '__pinned';
export const NO_GROUP = '__none';

export const itemKey = (ref: BoardRef) => `${ref.source}:${ref.id}`;

const FINISHED = new Set<SessionStatus>(['done', 'error', 'stopped']);
export const isLive = (i: BoardItem) => i.status !== undefined && !FINISHED.has(i.status);

export const STATUS_LABEL: Record<SessionStatus, string> = {
  starting: 'iniciando',
  running: 'rodando',
  waiting_user: 'aguardando você',
  stalled: 'parada',
  done: 'concluída',
  error: 'erro',
  stopped: 'encerrada',
};

const TOOLS: Record<string, { label: string; mark: string }> = {
  claude: { label: 'Claude Code', mark: 'CC' },
  codex: { label: 'Codex', mark: 'CX' },
  opencode: { label: 'OpenCode', mark: 'OC' },
  hermes: { label: 'Hermes', mark: 'HE' },
  antigravity: { label: 'Gemini', mark: 'GE' },
  gemini: { label: 'Gemini CLI', mark: 'GC' },
  shell: { label: 'Shell', mark: 'SH' },
};

export function tool(agent: string): { id: string; label: string; mark: string } {
  const id = sanitize(agent, 40).toLowerCase();
  const known = TOOLS[id];
  return known ? { id, ...known } : { id, label: id || 'outra', mark: (id.slice(0, 2) || '··').toUpperCase() };
}

export const nameOf = (i: BoardItem) => sanitize(i.name, 200) || '(sem título)';

export function detailOf(i: BoardItem): string {
  const title = sanitize(i.originalTitle ?? i.name, 200);
  const folder = i.cwd !== undefined ? sanitize(i.cwd, 1024) : '';
  return [title, folder].filter(Boolean).join(' — ');
}

export const fold = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

export function relativeTime(at: number, now: number): string {
  const min = Math.floor((now - at) / 60_000);
  if (at <= 0) return '';
  if (min < 1) return 'agora';
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d} d`;
  const m = Math.floor(d / 30);
  return m < 12 ? `${m} mês${m > 1 ? 'es' : ''}` : `${Math.floor(d / 365) || 1} a`;
}

/** `all`, `open` (a live Jarbas session) or a tool's id. */
export type Filter = string;

export interface Query {
  text: string;
  filter: Filter;
  showHidden: boolean;
  /** Sections folded in this page only ("Fixadas", "Sem grupo"). */
  folded: ReadonlySet<string>;
  /** A row is being dragged: an empty "Sem grupo" shows as somewhere to drop it. */
  dragging?: boolean;
}

export interface SectionRow {
  type: 'section';
  key: string;
  section: string;
  name: string;
  emoji: string;
  count: number;
  collapsed: boolean;
  group?: BoardGroup;
  pos: number;
  size: number;
}
export interface ItemRow {
  type: 'item';
  key: string;
  section: string;
  item: BoardItem;
  pos: number;
  size: number;
}
export type Row = SectionRow | ItemRow;

export function matches(i: BoardItem, q: Query): boolean {
  if (i.hidden && !q.showHidden) return false;
  const t = tool(i.agent);
  if (q.filter === 'open' ? !isLive(i) : q.filter !== 'all' && t.id !== q.filter) return false;
  const words = fold(q.text).split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = fold(`${i.name} ${i.originalTitle ?? ''} ${i.cwd ?? ''} ${t.label}`);
  return words.every((w) => hay.includes(w));
}

/** The tree as a flat list: "Fixadas", the groups in order, "Sem grupo" last; a search unfolds everything. */
export function buildRows(groups: readonly BoardGroup[], items: readonly BoardItem[], q: Query): Row[] {
  const searching = q.text.trim() !== '' || q.filter !== 'all';
  const known = new Set(groups.map((g) => g.id));
  const bySection = new Map<string, BoardItem[]>();
  for (const i of items) {
    if (!matches(i, q)) continue;
    const s = i.pinned ? PINNED : i.groupId !== undefined && known.has(i.groupId) ? i.groupId : NO_GROUP;
    const list = bySection.get(s);
    if (list) list.push(i);
    else bySection.set(s, [i]);
  }
  for (const list of bySection.values()) list.sort((a, b) => Number(isLive(b)) - Number(isLive(a)) || b.updatedAt - a.updatedAt);

  const sections: Omit<SectionRow, 'pos' | 'size' | 'type' | 'count' | 'key'>[] = [];
  const fold_ = (s: string) => !searching && q.folded.has(s);
  if (bySection.has(PINNED)) sections.push({ section: PINNED, name: 'Fixadas', emoji: '📌', collapsed: fold_(PINNED) });
  for (const g of [...groups].sort((a, b) => a.position - b.position)) {
    if (searching && !bySection.has(g.id)) continue; // an empty group stays visible (a drop target) unless searching
    sections.push({ section: g.id, name: sanitize(g.name, 40), emoji: g.emoji, collapsed: !searching && g.collapsed, group: g });
  }
  if (bySection.has(NO_GROUP) || (q.dragging === true && groups.length > 0)) sections.push({ section: NO_GROUP, name: 'Sem grupo', emoji: '🗂️', collapsed: fold_(NO_GROUP) });

  const rows: Row[] = [];
  sections.forEach((s, n) => {
    const list = bySection.get(s.section) ?? [];
    rows.push({ ...s, type: 'section', key: `section:${s.section}`, count: list.length, pos: n + 1, size: sections.length });
    if (s.collapsed) return;
    list.forEach((item, k) => rows.push({ type: 'item', key: itemKey(item.ref), section: s.section, item, pos: k + 1, size: list.length }));
  });
  return rows;
}

/** The indexes to draw: the window around the scroll position, plus the focused row. */
export function windowOf(total: number, scrollTop: number, height: number, active: number): number[] {
  const first = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN);
  const last = Math.min(total - 1, Math.ceil((scrollTop + height) / ROW_H) + OVERSCAN);
  const out: number[] = [];
  for (let i = first; i <= last; i++) out.push(i);
  if (active >= 0 && active < total && (active < first || active > last)) out.push(active);
  return out;
}
