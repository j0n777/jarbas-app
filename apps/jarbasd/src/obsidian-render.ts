import { formatLocalTs } from '@jarbas/brain';
import { foldText, stripControl } from '@jarbas/core';
import {
  type ExportWindow,
  frameRect,
  MEMORY_CATEGORIES,
  type Memory,
  type MemoryCategory,
  type SessionInfo,
  TASK_CARD_FIELDS,
  TASK_CARD_LABEL,
  TASK_NOTE_AUTHOR_LABEL,
  TASK_STATUS_LABEL,
  type Task,
  type TaskNote,
  type TaskStatus,
} from '@jarbas/protocol';

/**
 * Free text for Markdown / Canvas text nodes: HTML escaped (Obsidian renders HTML, `<img>` fetches), image and wiki
 * embeds disarmed (`![…](http…)` and `![[…]]` fetch or pull in other notes — an exfiltration channel for text the
 * brain or a session wrote, spec 3M §7), and backslashes, backticks and tildes escaped in one pass so no code fence
 * (a `dataviewjs` block) or inline code span (Dataview `= …` / `$= …`) can open — a backslash in the text can never
 * re-arm the backtick after it. Single-class regexes only (linear time).
 */
export function mdText(text: string): string {
  return stripControl(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\\`~]/g, '\\$&')
    .replace(/!\[/g, '!\\[');
}
/** One line of escaped Markdown: every run of whitespace (newlines included) becomes one space. */
const mdLine = (text: string): string => mdText(text).replace(/\s+/g, ' ').trim();
const plainLine = (text: string): string => stripControl(text).replace(/\s+/g, ' ').trim();
/** A YAML scalar: one line, JSON-quoted (JSON strings are valid YAML), so a value can never open another key or close the block. */
const yaml = (text: string): string => JSON.stringify(plainLine(text));
const day = (ts: number | null): string => (ts === null ? '""' : formatLocalTs(ts).slice(0, 10));

/** The first frontmatter key of every Markdown file the export writes: the writer overwrites only files carrying it. */
export const EXPORT_MARKER = 'jarbas: true';

const MEMORY_LABEL: Record<MemoryCategory, string> = { preferencia: 'Preferências', pessoa: 'Pessoas', projeto: 'Projetos', regra: 'Regras', fato: 'Fatos' };
const RESERVED = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/;
/** What a task file name may be (also the writer's allowlist for `tarefas/`). */
export const TASK_FILE = /^[a-z0-9][a-z0-9-]{0,80}\.md$/;
const SLUG_MAX = 60;

/** `<slug>-t<id>.md`: ASCII slug of the title (no accents, separators, dots or reserved names), unique by id. */
export function taskFileName(t: Pick<Task, 'id' | 'title'>): string {
  let slug = foldText(t.title)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-/, '')
    .slice(0, SLUG_MAX)
    .replace(/-$/, '');
  if (slug === '' || RESERVED.test(slug)) slug = 'tarefa';
  return `${slug}-t${t.id}.md`;
}

/** One task as Markdown: flat frontmatter (marker, status, projeto, branch, pasta, criada, concluida, tags), summary, card, notes. */
export function renderTaskMarkdown(t: Task, notes: readonly TaskNote[], projectName: string | null): string {
  const front = [
    '---',
    EXPORT_MARKER,
    `status: ${t.status}`,
    `projeto: ${yaml(projectName ?? '')}`,
    `branch: ${yaml(t.branch ?? '')}`,
    `pasta: ${yaml(t.cwd ?? '')}`,
    `criada: ${day(t.createdAt)}`,
    `concluida: ${day(t.doneAt)}`,
    'tags: [jarbas, tarefa]',
    '---',
  ];
  const body = [`# ${mdLine(t.title)}`, '', `**Status:** ${TASK_STATUS_LABEL[t.status]}${t.archivedAt !== null ? ' (arquivada)' : ''}`];
  if (t.summary.trim() !== '') body.push('', mdLine(t.summary));
  const card = t.card;
  const fields = card ? TASK_CARD_FIELDS.filter((f) => card[f].trim() !== '') : [];
  if (card && fields.length > 0) {
    body.push('', '## Cartão');
    for (const f of fields) body.push(`- **${TASK_CARD_LABEL[f]}:** ${mdLine(card[f])}`);
  }
  body.push('', '## Notas');
  if (notes.length === 0) body.push('- (nenhuma)');
  for (const n of notes) body.push(`- ${formatLocalTs(n.ts)} · ${TASK_NOTE_AUTHOR_LABEL[n.author]} · ${mdLine(n.text)}`);
  return `${[...front, '', ...body].join('\n')}\n`;
}

/** memoria.md: the active memories by category (the protocol's order), with their ids, under the export marker. */
export function renderMemories(memories: readonly Memory[]): string {
  const lines = ['---', EXPORT_MARKER, '---', '', '# Memórias do Jarbas', ''];
  const active = memories.filter((m) => m.status === 'ativa');
  if (active.length === 0) lines.push('(nenhuma memória aprovada)', '');
  for (const c of MEMORY_CATEGORIES) {
    const ms = active.filter((m) => m.category === c);
    if (ms.length === 0) continue;
    lines.push(`## ${MEMORY_LABEL[c]}`, ...ms.map((m) => `- #${m.id} ${mdLine(m.text)}`), '');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

export interface CanvasInput {
  /** Archived tasks and tasks without a known window are skipped (a frame exists only around windows). */
  tasks: readonly Task[];
  session(id: string): SessionInfo | undefined;
  /** Window rectangles as the canvas shows them (from the renderer). */
  windows: readonly ExportWindow[];
}

/** JSON Canvas preset colors: 1 red, 3 yellow, 4 green, 5 cyan, 6 purple. */
const STATUS_COLOR: Record<TaskStatus, string> = { a_fazer: '5', em_andamento: '4', em_espera: '3', concluida: '6', cancelada: '1' };

interface CanvasNode {
  id: string;
  type: 'group' | 'text';
  x: number;
  y: number;
  width: number;
  height: number;
  label?: string;
  color?: string;
  text?: string;
}

/**
 * JSON Canvas 1.0: each frame becomes a `group` (label, color by status) listed before its window `text` nodes. The
 * group is the desktop's frame box (`frameRect`, shared through the protocol), widened to whole pixels.
 */
export function renderCanvas(input: CanvasInput): string {
  const rects = new Map(input.windows.map((w) => [w.sessionId, w]));
  const nodes: CanvasNode[] = [];
  for (const t of input.tasks) {
    if (t.archivedAt !== null) continue;
    const members = t.sessionIds.flatMap((id) => {
      const w = rects.get(id);
      return w ? [{ id, w }] : [];
    });
    if (members.length === 0) continue;
    const box = frameRect(members.map((m) => m.w));
    const gx = Math.floor(box.x);
    const gy = Math.floor(box.y);
    nodes.push({
      id: `tarefa-${t.id}`,
      type: 'group',
      x: gx,
      y: gy,
      width: Math.ceil(box.x + box.w) - gx,
      height: Math.ceil(box.y + box.h) - gy,
      // A group label is plain text in Obsidian (never rendered as Markdown or HTML): kept literal, on one line.
      label: `${plainLine(t.title)} · ${TASK_STATUS_LABEL[t.status]}`,
      color: STATUS_COLOR[t.status],
    });
    for (const m of members) {
      const s = input.session(m.id);
      // Window nodes are snapped inward, so they stay inside the (outward-snapped) group.
      const x = Math.ceil(m.w.x);
      const y = Math.ceil(m.w.y);
      nodes.push({
        id: `sessao-${m.id}`,
        type: 'text',
        x,
        y,
        width: Math.floor(m.w.x + m.w.w) - x,
        height: Math.floor(m.w.y + m.w.h) - y,
        text: s ? `**${mdLine(s.title)}**\n${mdLine(s.preset)} · ${s.status}` : `sessão ${mdLine(m.id.slice(0, 8))}`,
      });
    }
  }
  return `${JSON.stringify({ nodes, edges: [] }, null, 2)}\n`;
}
