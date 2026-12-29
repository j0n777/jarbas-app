import { safeCut, scanMemoryText } from '@jarbas/core';
import { MEMORY_CATEGORIES, type MemoryCategory, PACK_TASKS } from '@jarbas/protocol';
import { type BrainTask, openTasksBody } from './task-format';
import { neutralizeTags, newNonce, untrusted } from './untrusted';

export const OPENING_PACK_BUDGET = 45_000;
/** Under budget pressure the vault map is cut down to this many characters before anything of the conversation goes. */
export const VAULT_MAP_REDUCED = 1500;
export const PACK_MESSAGES = 10;
export const PACK_HEADER = '[sistema Jarbas · pacote de abertura]';
export const PACK_FOOTER = '[fim do pacote de abertura]';

export interface PackMemory {
  id: number;
  category: MemoryCategory;
  text: string;
}
export interface PackMessage {
  ts: number;
  role: 'user' | 'jarbas';
  text: string;
}
export interface OpeningPackInput {
  memories: readonly PackMemory[];
  usage: { chars: number; maxChars: number };
  /** The previous conversation: its summary (if any) and its last messages, oldest first. */
  previous?: { summary: string | null; messages: readonly PackMessage[] };
  /**
   * Open tasks (spec §1.3, 3M-2), most recent activity first: at most PACK_TASKS go into `<tarefas_abertas>`, untrusted
   * data with their own nonce. Over the budget their cards are cut from the least recent task, after the old messages.
   */
  tasks?: readonly BrainTask[];
  /**
   * The vault map (Front 3: the automatic block of `Jarbas/JARBAS.md` plus the user's part, at most 6 000 characters):
   * untrusted data between `<memorias>` and `<tarefas_abertas>` with its own nonce. Under pressure it is cut to
   * VAULT_MAP_REDUCED after the old messages and the task cards, and removed after the newest message and before the tasks.
   */
  vaultMap?: string;
  /** For the tasks' "atividade" age (default Date.now()). */
  now?: number;
  nonce?: () => string;
  budget?: number;
  formatTs?: (ts: number) => string;
}

const CATEGORY_LABEL: Record<MemoryCategory, string> = {
  preferencia: 'preferências',
  pessoa: 'pessoas',
  projeto: 'projetos',
  regra: 'regras',
  fato: 'fatos',
};

/** 9000 → "9.000" (pt-BR grouping, without depending on ICU data). */
export const groupThousands = (n: number): string => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');

/** "45% — 9.000/20.000" (spec 3M §1.3). */
export function formatUsage(chars: number, max: number): string {
  const pct = max > 0 ? Math.round((chars / max) * 100) : 0;
  return `${pct}% — ${groupThousands(chars)}/${groupThousands(max)}`;
}

const pad = (n: number) => String(n).padStart(2, '0');
/** Local `AAAA-MM-DD HH:mm`. */
export function formatLocalTs(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** `#id texto`, or `#id [BLOQUEADA: motivo]` when the read-time scan flags it (the text never reaches the brain). */
export function memoryLine(m: PackMemory): string {
  const why = scanMemoryText(m.text);
  return why ? `#${m.id} [BLOQUEADA: ${why}]` : `#${m.id} ${neutralizeTags(m.text)}`;
}

/** Approved memories grouped by category, with ids and the usage header. Never cut. */
export function memoriesBlock(memories: readonly PackMemory[], usage: { chars: number; maxChars: number }, nonce: string): string {
  const lines: string[] = [];
  for (const c of MEMORY_CATEGORIES) {
    const ms = memories.filter((m) => m.category === c);
    if (ms.length === 0) continue;
    lines.push(`${CATEGORY_LABEL[c]}:`);
    for (const m of ms) lines.push(`- ${memoryLine(m)}`);
  }
  if (lines.length === 0) lines.push('(nenhuma memória aprovada)');
  return `<memorias uso="${formatUsage(usage.chars, usage.maxChars)}" id="${nonce}">\n${lines.join('\n')}\n</memorias id="${nonce}">`;
}

const who = (role: PackMessage['role']) => (role === 'user' ? 'Usuário' : 'Jarbas');

function previousBlock(summary: string | null, messages: readonly PackMessage[], nonce: string, fmt: (ts: number) => string): string {
  const parts: string[] = [];
  if (summary) parts.push(`resumo:\n${summary}`);
  if (messages.length > 0) parts.push(`últimas mensagens:\n${messages.map((m) => `[${fmt(m.ts)}] ${who(m.role)}: ${m.text}`).join('\n')}`);
  return untrusted('conversa_anterior', nonce, parts.join('\n\n'));
}

/** The map cut at a line boundary to at most VAULT_MAP_REDUCED characters (ASCII marker: NFKC cannot expand it). */
function reduceMap(map: string): string {
  if (map.length <= VAULT_MAP_REDUCED) return map;
  const room = VAULT_MAP_REDUCED - 4;
  const cut = safeCut(map, room);
  const nl = cut.lastIndexOf('\n');
  return `${nl > room / 2 ? cut.slice(0, nl) : cut}\n...`;
}

/**
 * The opening pack (spec 3M §1.3), built deterministically by the daemon and sent with the first text of a new brain
 * conversation. Over the budget, in this order: the old previous messages go (the newest stays), then the cards of the
 * least recent open tasks, then the vault map is cut to VAULT_MAP_REDUCED, then the newest message is cut and dropped,
 * then the map goes; the task lines go last. Memories are never cut.
 */
export function buildOpeningPack(input: OpeningPackInput): string {
  const nonce = input.nonce ?? newNonce;
  const fmt = input.formatTs ?? formatLocalTs;
  const budget = input.budget ?? OPENING_PACK_BUDGET;
  const now = input.now ?? Date.now();
  const memories = memoriesBlock(input.memories, input.usage, nonce());
  const prevNonce = nonce();
  const tasks = (input.tasks ?? []).slice(0, PACK_TASKS);
  const tasksNonce = tasks.length > 0 ? nonce() : '';
  // drawn last: a pack without a map consumes exactly the nonces it always did
  const map = input.vaultMap !== undefined && input.vaultMap.trim() !== '' ? input.vaultMap : undefined;
  const mapNonce = map !== undefined ? nonce() : '';
  const summary = input.previous?.summary ?? null;
  let mapMode: 'full' | 'reduced' | 'none' = map !== undefined ? 'full' : 'none';
  const mapText = (): string | undefined => (map === undefined || mapMode === 'none' ? undefined : mapMode === 'full' ? map : reduceMap(map));
  const assemble = (messages: readonly PackMessage[], cards: number, withTasks = true) => {
    const blocks = [PACK_HEADER, memories];
    const shown = mapText();
    if (shown !== undefined) blocks.push(untrusted('mapa_do_vault', mapNonce, shown));
    if (withTasks && tasks.length > 0) blocks.push(untrusted('tarefas_abertas', tasksNonce, openTasksBody(tasks, now, cards)));
    if (summary || messages.length > 0) blocks.push(previousBlock(summary, messages, prevNonce, fmt));
    blocks.push(PACK_FOOTER);
    return blocks.join('\n');
  };
  let cards = tasks.length;
  let messages = (input.previous?.messages ?? []).slice(-PACK_MESSAGES);
  let out = assemble(messages, cards);
  while (out.length > budget && messages.length > 1) {
    messages = messages.slice(1);
    out = assemble(messages, cards);
  }
  while (out.length > budget && cards > 0) {
    cards--;
    out = assemble(messages, cards);
  }
  if (out.length > budget && mapMode === 'full') {
    mapMode = 'reduced';
    out = assemble(messages, cards);
  }
  if (out.length > budget && messages.length === 1) {
    // Cut the raw text until the assembled pack fits; "..." is ASCII, so NFKC cannot turn the marker into more chars.
    const m = messages[0]!;
    let keep = Math.max(0, m.text.length - (out.length - budget) - 3);
    for (;;) {
      const kept = safeCut(m.text, keep);
      out = assemble([{ ...m, text: `${kept}...` }], cards);
      if (out.length <= budget || kept.length === 0) break;
      keep = Math.max(0, kept.length - Math.max(1, out.length - budget));
    }
  }
  if (out.length > budget) {
    messages = [];
    out = assemble(messages, cards);
  }
  if (out.length > budget && mapMode !== 'none') {
    mapMode = 'none';
    out = assemble(messages, cards);
  }
  if (out.length > budget) out = assemble(messages, 0, false);
  return out;
}
