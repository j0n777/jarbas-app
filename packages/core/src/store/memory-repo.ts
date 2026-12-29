import {
  MEMORY_MAX_ACTIVE,
  MEMORY_MAX_CHARS,
  MEMORY_REASON_MAX,
  type DiscardCode,
  type Memory,
  type MemoryCategory,
  type MemoryDiscard,
  type MemoryProposal,
  type MemoryStatus,
  type MemoryUsage,
  type ProposalOp,
  type ProposalStatus,
} from '@jarbas/protocol';
import { cleanMemoryText, memoryHash, scanMemoryText } from '../memory-rules';
import { stripControl } from '../text';
import { ftsQuery } from './fts';
import type { Store } from './store';

export type MemoryErrorCode =
  | 'invalid_text'
  | 'unknown_memory'
  | 'repeated_target'
  | 'over_limit'
  | 'duplicate'
  | 'scan'
  | 'invalid_reason'
  | 'invalid_operations'
  | 'too_many_pending'
  | 'too_many_in_conversation'
  | 'unknown_proposal'
  | 'not_pending'
  | 'not_auto'
  | 'already_undone'
  | 'undo_changed'
  | 'undo_expired';

/** A refusal with a PT-BR message; `current` is the active list when the final state would not fit (spec §4.2 step 3). */
export class MemoryError extends Error {
  constructor(
    readonly code: MemoryErrorCode,
    message: string,
    readonly current?: Memory[],
  ) {
    super(message);
    this.name = 'MemoryError';
  }
}

/** What the brain may propose (spec §4.2). Ids are validated, texts cleaned and the previous texts captured. */
export type ProposalInput =
  | { tipo: 'adicionar'; categoria: MemoryCategory; texto: string }
  | { tipo: 'substituir'; id: number; texto: string; categoria?: MemoryCategory }
  | { tipo: 'remover'; id: number };

export const OVER_LIMIT_HINT = 'proponha substituir ou remover junto';
const MAX_OPERATIONS = 10;
export const PROPOSAL_TTL_MS = 7 * 24 * 60 * 60_000;
export const MAX_PENDING_PROPOSALS = 5;
export const MAX_PROPOSALS_PER_CONVERSATION = 10;
/** An automatic proposal can be undone for this long; a memory it removed is only hidden until then (then deleted for real). */
export const AUTO_UNDO_WINDOW_MS = 24 * 60 * 60_000;
/** The "Descartadas pelo Jarbas" list keeps this many entries, none older than the TTL. */
export const MAX_DISCARDS = 50;
export const DISCARD_TTL_MS = 30 * 24 * 60 * 60_000;
/** Replaces the text of a deleted memory inside stored proposals (the schema needs a non-empty `texto`). */
const SCRUBBED = '—';

interface MemRow {
  id: number;
  category: string;
  text: string;
  status: string;
  created_at: number;
  approved_at: number;
  superseded_at: number | null;
  superseded_by: number | null;
  source_conversation_id: string | null;
}
interface PropRow {
  id: number;
  status: string;
  operations: string;
  reason: string;
  created_at: number;
  expires_at: number;
  resolved_at: number | null;
  source_conversation_id: string | null;
  untrusted_context: number;
}

const MEM_COLS = ['id', 'category', 'text', 'status', 'created_at', 'approved_at', 'superseded_at', 'superseded_by', 'source_conversation_id'];
const MEM = MEM_COLS.join(', ');
const MEM_M = MEM_COLS.map((c) => `m.${c}`).join(', ');
const PROP = 'id, status, operations, reason, created_at, expires_at, resolved_at, source_conversation_id, untrusted_context';

interface DiscardRow {
  id: number;
  created_at: number;
  origin: string;
  code: string;
  operations: string;
  restored_at: number | null;
}
const toDiscard = (r: DiscardRow): MemoryDiscard => ({
  id: r.id,
  createdAt: r.created_at,
  origin: r.origin as MemoryDiscard['origin'],
  code: r.code as DiscardCode,
  operations: JSON.parse(r.operations) as ProposalOp[],
  restoredAt: r.restored_at,
});

const toMemory = (r: MemRow): Memory => ({
  id: r.id,
  category: r.category as MemoryCategory,
  text: r.text,
  status: r.status as MemoryStatus,
  createdAt: r.created_at,
  approvedAt: r.approved_at,
  supersededAt: r.superseded_at,
  supersededBy: r.superseded_by,
  sourceConversationId: r.source_conversation_id,
});
const toProposal = (r: PropRow): MemoryProposal => ({
  id: r.id,
  status: r.status as ProposalStatus,
  operations: JSON.parse(r.operations) as ProposalOp[],
  reason: r.reason,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  resolvedAt: r.resolved_at,
  sourceConversationId: r.source_conversation_id,
  untrustedContext: r.untrusted_context !== 0,
});

function clean(text: string): string {
  const r = cleanMemoryText(text);
  if (!r.ok) throw new MemoryError('invalid_text', r.reason);
  return r.text;
}

/** The user's own writes are never blocked by the scan, only warned: the brain will see that memory as BLOQUEADA. */
function warnings(raw: string): string[] {
  const why = scanMemoryText(raw);
  return why ? [`${why}: o Jarbas vai ver esta memória como BLOQUEADA`] : [];
}

/**
 * Long-term memory (spec 3M §4): at most 100 active memories and 20 000 characters, one sentence each. Replacing
 * keeps the old one as history (`substituida`, linked to its successor); deleting removes a memory and the history
 * chain behind it for real. Proposals (Task 4) are validated by the same rules, against the final state.
 */
export class MemoryRepo {
  protected readonly now: () => number;

  constructor(
    protected readonly store: Store,
    opts: { now?: () => number } = {},
  ) {
    this.now = opts.now ?? Date.now;
  }

  protected get db() {
    return this.store.db;
  }

  /** Active memories (by id); with `includeSuperseded`, the history after them. */
  list(opts: { includeSuperseded?: boolean } = {}): Memory[] {
    const where = opts.includeSuperseded ? '' : "WHERE status = 'ativa'";
    const rows = this.db.prepare(`SELECT ${MEM} FROM memories ${where} ORDER BY CASE status WHEN 'ativa' THEN 0 ELSE 1 END, id`).all() as unknown as MemRow[];
    return rows.map(toMemory);
  }

  active(): Memory[] {
    return this.list();
  }

  get(id: number): Memory | undefined {
    const r = this.db.prepare(`SELECT ${MEM} FROM memories WHERE id = ?`).get(id) as unknown as MemRow | undefined;
    return r ? toMemory(r) : undefined;
  }

  /**
   * The memory is the user's own: written by hand, edited by him, approved by his click or restored from "Descartadas" (anything that is
   * not an automatic proposal). Replacing or removing it needs an explicit user statement.
   */
  isUserWritten(id: number): boolean {
    const r = this.db.prepare('SELECT proposal_id AS pid, auto FROM memories WHERE id = ?').get(id) as unknown as { pid: number | null; auto: number } | undefined;
    return r !== undefined && (r.pid === null || r.auto !== 1);
  }

  /** Counted in JS string length, the same unit as MEMORY_TEXT_MAX (SQLite's length() counts code points). */
  usage(): MemoryUsage {
    const a = this.active();
    return { chars: a.reduce((n, m) => n + m.text.length, 0), maxChars: MEMORY_MAX_CHARS, count: a.length, maxCount: MEMORY_MAX_ACTIVE };
  }

  /** Active memories matching a literal query (accent and case insensitive), best first. */
  search(query: string): Memory[] {
    const match = ftsQuery(query);
    if (match === undefined) return [];
    const rows = this.db
      .prepare(
        `SELECT ${MEM_M} FROM memories_fts JOIN memories m ON m.id = memories_fts.rowid ` +
          "WHERE memories_fts MATCH ? AND m.status = 'ativa' ORDER BY bm25(memories_fts) LIMIT ?",
      )
      .all(match, MEMORY_MAX_ACTIVE) as unknown as MemRow[];
    return rows.map(toMemory);
  }

  add(input: { category: MemoryCategory; text: string }): { memory: Memory; warnings: string[] } {
    return this.store.transaction(() => {
      const [op] = this.plan([{ tipo: 'adicionar', categoria: input.category, texto: input.text }]);
      if (op?.tipo !== 'adicionar') throw new Error('unreachable');
      const id = this.insert(op.categoria, op.texto, null, this.now());
      return { memory: this.get(id)!, warnings: warnings(input.text) };
    });
  }

  /** The user editing: the old memory is superseded (kept as history); pending proposals touching it expire. */
  update(id: number, input: { text: string; category?: MemoryCategory }): { memory: Memory; warnings: string[]; expired: MemoryProposal[] } {
    return this.store.transaction(() => {
      const [op] = this.plan([{ tipo: 'substituir', id, texto: input.text, ...(input.category ? { categoria: input.category } : {}) }]);
      if (op?.tipo !== 'substituir') throw new Error('unreachable');
      const newId = this.replace(id, op.categoria, op.texto, null, this.now());
      return { memory: this.get(newId)!, warnings: warnings(input.text), expired: this.expireTouching([id]) };
    });
  }

  /** The user deleting: real deletion of the memory and its history chain; pending proposals touching it expire. */
  delete(id: number): { removed: number; expired: MemoryProposal[] } {
    const out = this.store.transaction(() => {
      const m = this.get(id);
      if (!m || m.status !== 'ativa') throw new MemoryError('unknown_memory', `a memória #${id} não existe ou não está ativa`);
      return { removed: this.deleteChain(id), expired: this.expireTouching([id]) };
    });
    this.compact();
    return out;
  }

  getProposal(id: number): MemoryProposal | undefined {
    const r = this.db.prepare(`SELECT ${PROP} FROM memory_proposals WHERE id = ?`).get(id) as unknown as PropRow | undefined;
    return r ? toProposal(r) : undefined;
  }

  /**
   * A visible pending number (#N, spec 3M §5.4) for something that is not a memory proposal (a brain request). It comes
   * from the proposals' own AUTOINCREMENT sequence (SQLite never hands out a rowid at or below `sqlite_sequence.seq`),
   * so a number is never shared with a proposal nor reused, not even after a restart.
   */
  reserveNumber(): number {
    return this.store.transaction(() => {
      const seq = this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'memory_proposals'").get() as { seq: number } | undefined;
      const max = this.db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM memory_proposals').get() as { m: number };
      const n = Math.max(Number(seq?.seq ?? 0), Number(max.m)) + 1;
      const updated = this.db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'memory_proposals'").run(n);
      if (Number(updated.changes) === 0) this.db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('memory_proposals', ?)").run(n);
      return n;
    });
  }

  /**
   * The brain proposes (spec §4.2): steps 1–4 (plan), 5 (scan, blocking here), 6 (≤ 5 pending, ≤ 10 per
   * conversation). Nothing is written to the memories until the user approves.
   */
  propose(input: {
    operations: readonly ProposalInput[];
    reason: string;
    conversationId: string | null;
    /** The conversation read untrusted content (shown to the user with the proposal). */
    untrustedContext?: boolean;
    /** Who proposed it (Front 3): the brain in a conversation, or a reflection after finished work. */
    origin?: 'brain' | 'reflection';
  }): MemoryProposal {
    return this.store.transaction(() => {
      this.expireDueRows();
      const reason = stripControl(input.reason).replace(/\s+/g, ' ').trim();
      if (reason.length === 0 || reason.length > MEMORY_REASON_MAX) {
        throw new MemoryError('invalid_reason', `o motivo deve ter de 1 a ${MEMORY_REASON_MAX} caracteres`);
      }
      const ops = this.plan(input.operations);
      for (const op of input.operations) {
        if (op.tipo === 'remover') continue;
        const why = scanMemoryText(op.texto);
        if (why) throw new MemoryError('scan', `recusada pela varredura: ${why}`);
      }
      const pending = Number((this.db.prepare("SELECT count(*) AS n FROM memory_proposals WHERE status = 'pendente'").get() as unknown as { n: number }).n);
      if (pending >= MAX_PENDING_PROPOSALS) {
        throw new MemoryError('too_many_pending', `já há ${MAX_PENDING_PROPOSALS} propostas aguardando o usuário — espere ele decidir antes de propor outra`);
      }
      if (input.conversationId !== null) {
        const n = Number(
          (this.db.prepare('SELECT count(*) AS n FROM memory_proposals WHERE source_conversation_id = ?').get(input.conversationId) as unknown as { n: number }).n,
        );
        if (n >= MAX_PROPOSALS_PER_CONVERSATION) {
          throw new MemoryError('too_many_in_conversation', `limite de ${MAX_PROPOSALS_PER_CONVERSATION} propostas nesta conversa atingido`);
        }
      }
      const now = this.now();
      const r = this.db
        .prepare(
          "INSERT INTO memory_proposals (status, operations, reason, created_at, expires_at, source_conversation_id, untrusted_context, origin) VALUES ('pendente', ?, ?, ?, ?, ?, ?, ?) RETURNING id",
        )
        .get(JSON.stringify(ops), reason, now, now + PROPOSAL_TTL_MS, input.conversationId, input.untrustedContext === true ? 1 : 0, input.origin ?? 'brain') as unknown as { id: number };
      return this.getProposal(r.id)!;
    });
  }

  /** Pending proposals, oldest first (those past their 7 days are expired first). */
  pending(): MemoryProposal[] {
    this.expireDue();
    return this.pendingRows();
  }

  /** Marks the pending proposals past their 7 days as expired; returns them (the caller announces it). */
  expireDue(): MemoryProposal[] {
    return this.store.transaction(() => this.expireDueRows());
  }

  /**
   * The user's decision, atomic for the whole proposal. Approval re-checks everything first: a target that changed or
   * a final state that no longer fits makes the proposal expire (stale) instead of applying any of it.
   */
  resolve(id: number, approve: boolean, by: 'user' | 'auto' = 'user'): { proposal: MemoryProposal; changed: number[]; expired: MemoryProposal[] } {
    const auto = by === 'auto';
    let deleted = false;
    const out = this.store.transaction(() => {
      const expired = this.expireDueRows();
      const p = this.getProposal(id);
      if (!p) throw new MemoryError('unknown_proposal', `não há proposta #${id}`);
      if (p.status !== 'pendente') {
        throw new MemoryError('not_pending', p.status === 'expirada' ? `a proposta #${id} expirou` : `a proposta #${id} já foi ${p.status}`);
      }
      if (!approve) {
        this.setStatus(id, 'recusada');
        return { proposal: this.getProposal(id)!, changed: [], expired };
      }
      if (!this.stillApplies(p)) {
        this.setStatus(id, 'expirada');
        return { proposal: this.getProposal(id)!, changed: [], expired };
      }
      // Removals and superseded targets leave the active set first (unique active hash), then the inserts run.
      // An automatic removal only hides the memory (so it can be undone); the real deletion comes after the undo window.
      const changed: number[] = [];
      for (const op of p.operations) {
        if (op.tipo === 'remover') {
          if (auto) this.db.prepare("UPDATE memories SET status = 'substituida', superseded_at = ? WHERE id = ?").run(this.now(), op.id);
          else {
            this.deleteChain(op.id);
            deleted = true;
          }
        } else if (op.tipo === 'substituir') {
          this.db.prepare("UPDATE memories SET status = 'substituida', superseded_at = ? WHERE id = ?").run(this.now(), op.id);
        }
      }
      for (const op of p.operations) {
        if (op.tipo === 'remover') changed.push(op.id);
        else {
          const newId = this.insert(op.categoria, op.texto, p.sourceConversationId, p.createdAt, { proposalId: id, auto });
          if (op.tipo === 'substituir') this.db.prepare('UPDATE memories SET superseded_by = ? WHERE id = ?').run(newId, op.id);
          changed.push(newId);
        }
      }
      this.setStatus(id, 'aprovada');
      if (auto) this.db.prepare('UPDATE memory_proposals SET auto = 1 WHERE id = ?').run(id);
      const targets = p.operations.flatMap((o) => (o.tipo === 'adicionar' ? [] : [o.id]));
      return { proposal: this.getProposal(id)!, changed, expired: [...expired, ...this.expireTouching(targets, id)] };
    });
    if (deleted) this.compact();
    return out;
  }

  /**
   * Undoes an automatic proposal as a whole, in one transaction: what it added is deleted, what it replaced is active
   * again, what it removed comes back. Only a proposal that went in on its own (`auto`), only once, only inside the undo
   * window, and only while nothing it touched was changed by the user since ("já foi alterada").
   */
  undoAuto(proposalId: number): MemoryProposal {
    const out = this.store.transaction(() => {
      const row = this.db.prepare('SELECT auto, undone_at AS undoneAt, resolved_at AS resolvedAt, status FROM memory_proposals WHERE id = ?').get(proposalId) as unknown as
        | { auto: number; undoneAt: number | null; resolvedAt: number | null; status: string }
        | undefined;
      if (!row) throw new MemoryError('unknown_proposal', `não há proposta #${proposalId}`);
      if (row.auto !== 1 || row.status !== 'aprovada') throw new MemoryError('not_auto', 'só dá para desfazer o que o Jarbas guardou sozinho');
      if (row.undoneAt !== null) throw new MemoryError('already_undone', `a proposta #${proposalId} já foi desfeita`);
      if (row.resolvedAt === null || this.now() - row.resolvedAt > AUTO_UNDO_WINDOW_MS) {
        throw new MemoryError('undo_expired', 'o prazo para desfazer passou: apague ou edite em Memórias');
      }
      const p = this.getProposal(proposalId)!;
      const changedMsg = 'já foi alterada: apague ou edite em Memórias';
      const created = this.db.prepare('SELECT id, text, category, status, superseded_by AS sup FROM memories WHERE proposal_id = ? ORDER BY id').all(proposalId) as unknown as {
        id: number;
        text: string;
        category: string;
        status: string;
        sup: number | null;
      }[];
      // 1) check everything first: nothing is touched unless the whole proposal can be undone
      const steps: { del?: number; revive?: number }[] = [];
      for (const op of p.operations) {
        if (op.tipo === 'remover') {
          const old = this.get(op.id);
          if (!old || old.status !== 'substituida' || old.supersededBy !== null || old.text !== op.anterior.texto || old.category !== op.anterior.categoria) {
            throw new MemoryError('undo_changed', changedMsg);
          }
          steps.push({ revive: op.id });
          continue;
        }
        const mine = created.find((m) => m.text === op.texto && m.category === op.categoria);
        if (!mine || mine.status !== 'ativa' || mine.sup !== null) throw new MemoryError('undo_changed', changedMsg);
        if (op.tipo === 'substituir') {
          const old = this.get(op.id);
          if (!old || old.status !== 'substituida' || old.supersededBy !== mine.id) throw new MemoryError('undo_changed', changedMsg);
          steps.push({ del: mine.id, revive: op.id });
        } else steps.push({ del: mine.id });
      }
      // 2) the new rows go first (an old text may equal a new one: the active hash is unique), then the old ones come back
      const deleted = steps.flatMap((s) => (s.del !== undefined ? [s.del] : []));
      const gone = deleted.map((id) => this.get(id)!.text);
      for (const id of deleted) this.db.prepare('DELETE FROM memories WHERE id = ?').run(id);
      for (const s of steps) {
        if (s.revive === undefined) continue;
        try {
          this.db.prepare("UPDATE memories SET status = 'ativa', superseded_at = NULL, superseded_by = NULL WHERE id = ?").run(s.revive);
        } catch {
          throw new MemoryError('undo_changed', 'já existe uma memória igual: apague ou edite em Memórias');
        }
      }
      if (deleted.length > 0) this.scrubProposals(new Set(deleted), gone);
      this.db.prepare('UPDATE memory_proposals SET undone_at = ? WHERE id = ?').run(this.now(), proposalId);
      return this.getProposal(proposalId)!;
    });
    this.compact();
    return out;
  }

  /** Memories an automatic proposal removed stay hidden for the undo window; after it they are deleted for real. */
  finalizeAutoRemovals(): number {
    const cutoff = this.now() - AUTO_UNDO_WINDOW_MS;
    const stale = this.db
      .prepare("SELECT id FROM memories WHERE status = 'substituida' AND superseded_by IS NULL AND superseded_at IS NOT NULL AND superseded_at <= ?")
      .all(cutoff) as unknown as { id: number }[];
    if (stale.length === 0) return 0;
    const n = this.store.transaction(() => stale.reduce((sum, m) => sum + this.deleteChain(m.id), 0));
    this.compact();
    return n;
  }

  /**
   * The grounding check did not let a pending proposal in: it is refused (never applied) and kept, with a reason code, in the
   * short read-only "Descartadas" list. Only a pending proposal can be discarded. The oldest entries (past 30 days, or beyond 50) go.
   */
  discard(proposalId: number, code: DiscardCode, origin: 'brain' | 'reflection' = 'brain'): MemoryDiscard {
    return this.store.transaction(() => {
      const p = this.getProposal(proposalId);
      if (!p) throw new MemoryError('unknown_proposal', `não há proposta #${proposalId}`);
      if (p.status !== 'pendente') throw new MemoryError('not_pending', `a proposta #${proposalId} já foi ${p.status}`);
      this.setStatus(proposalId, 'recusada');
      const now = this.now();
      const r = this.db
        .prepare('INSERT INTO memory_discards (created_at, origin, code, operations) VALUES (?, ?, ?, ?) RETURNING id, created_at, origin, code, operations, restored_at')
        .get(now, origin, code, JSON.stringify(p.operations)) as unknown as DiscardRow;
      this.db.prepare('DELETE FROM memory_discards WHERE created_at < ? OR id NOT IN (SELECT id FROM memory_discards ORDER BY id DESC LIMIT ?)').run(now - DISCARD_TTL_MS, MAX_DISCARDS);
      return toDiscard(r);
    });
  }

  /** The discarded proposals, newest first. */
  discards(): MemoryDiscard[] {
    this.db.prepare('DELETE FROM memory_discards WHERE created_at < ?').run(this.now() - DISCARD_TTL_MS);
    return (this.db.prepare('SELECT id, created_at, origin, code, operations, restored_at FROM memory_discards ORDER BY id DESC').all() as unknown as DiscardRow[]).map(toDiscard);
  }

  /**
   * The user's one-click restore: the discarded operations go through the normal validation (limits, duplicates, targets
   * unchanged) as a fresh proposal that the user approves right away. Throws MemoryError when they no longer fit.
   */
  restoreDiscard(id: number): { proposal: MemoryProposal; changed: number[]; expired: MemoryProposal[] } {
    const row = this.db.prepare('SELECT id, created_at, origin, code, operations, restored_at FROM memory_discards WHERE id = ?').get(id) as unknown as DiscardRow | undefined;
    if (!row) throw new MemoryError('unknown_proposal', `não há descarte #${id}`);
    if (row.restored_at !== null) throw new MemoryError('not_pending', `o descarte #${id} já foi restaurado`);
    const ops = (JSON.parse(row.operations) as ProposalOp[]).map(
      (o): ProposalInput =>
        o.tipo === 'adicionar'
          ? { tipo: 'adicionar', categoria: o.categoria, texto: o.texto }
          : o.tipo === 'remover'
            ? { tipo: 'remover', id: o.id }
            : { tipo: 'substituir', id: o.id, categoria: o.categoria, texto: o.texto },
    );
    const p = this.propose({ operations: ops, reason: 'restaurada pelo usuário', conversationId: null });
    const r = this.resolve(p.id, true, 'user');
    if (r.proposal.status !== 'aprovada') throw new MemoryError('invalid_operations', 'a memória mudou desde o descarte: não dá para restaurar');
    this.db.prepare('UPDATE memory_discards SET restored_at = ? WHERE id = ?').run(this.now(), id);
    return r;
  }

  /** Every target still active and unchanged, and the whole proposal still within the limits and duplicate-free. */
  private stillApplies(p: MemoryProposal): boolean {
    for (const op of p.operations) {
      if (op.tipo === 'adicionar') continue;
      const m = this.get(op.id);
      if (!m || m.status !== 'ativa' || m.text !== op.anterior.texto || m.category !== op.anterior.categoria) return false;
    }
    try {
      this.checkFinal(p.operations, this.active());
      return true;
    } catch (err) {
      if (err instanceof MemoryError) return false;
      throw err;
    }
  }

  private expireDueRows(): MemoryProposal[] {
    const now = this.now();
    const rows = this.db
      .prepare(`UPDATE memory_proposals SET status = 'expirada', resolved_at = ? WHERE status = 'pendente' AND expires_at <= ? RETURNING ${PROP}`)
      .all(now, now) as unknown as PropRow[];
    return rows.map(toProposal);
  }

  /** Spec §4.2 steps 1–4 against the active memories: clean texts, existing active ids, final-state limits, no duplicates. */
  protected plan(input: readonly ProposalInput[]): ProposalOp[] {
    if (input.length === 0 || input.length > MAX_OPERATIONS) throw new MemoryError('invalid_operations', `proponha de 1 a ${MAX_OPERATIONS} operações`);
    const active = new Map(this.active().map((m) => [m.id, m]));
    const touched = new Set<number>();
    const ops: ProposalOp[] = [];
    for (const op of input) {
      if (op.tipo === 'adicionar') {
        ops.push({ tipo: 'adicionar', categoria: op.categoria, texto: clean(op.texto) });
        continue;
      }
      const old = active.get(op.id);
      if (!old) throw new MemoryError('unknown_memory', `a memória #${op.id} não existe ou não está ativa`);
      if (touched.has(op.id)) throw new MemoryError('repeated_target', `a memória #${op.id} aparece mais de uma vez`);
      touched.add(op.id);
      const anterior = { categoria: old.category, texto: old.text };
      ops.push(
        op.tipo === 'remover'
          ? { tipo: 'remover', id: op.id, anterior }
          : { tipo: 'substituir', id: op.id, categoria: op.categoria ?? old.category, texto: clean(op.texto), anterior },
      );
    }
    this.checkFinal(ops, [...active.values()]);
    return ops;
  }

  /** Step 3 (≤ 100 active, ≤ 20 000 chars, with the current list on refusal), then step 4 (no duplicate of an active one). */
  protected checkFinal(ops: readonly ProposalOp[], active: readonly Memory[]): void {
    const changed = new Set(ops.flatMap((o) => (o.tipo === 'adicionar' ? [] : [o.id])));
    const remaining = active.filter((m) => !changed.has(m.id));
    const added = ops.flatMap((o) => (o.tipo === 'remover' ? [] : [o.texto]));
    const count = remaining.length + added.length;
    const chars = [...remaining.map((m) => m.text), ...added].reduce((n, t) => n + t.length, 0);
    if (count > MEMORY_MAX_ACTIVE || chars > MEMORY_MAX_CHARS) {
      throw new MemoryError(
        'over_limit',
        `não cabe: ficariam ${count} memórias e ${chars} caracteres (máximo ${MEMORY_MAX_ACTIVE} e ${MEMORY_MAX_CHARS}) — ${OVER_LIMIT_HINT}`,
        [...active],
      );
    }
    const existing = new Map(remaining.map((m) => [memoryHash(m.text), m.id]));
    const seen = new Set<string>();
    for (const t of added) {
      const h = memoryHash(t);
      const dup = existing.get(h);
      if (dup !== undefined) throw new MemoryError('duplicate', `já existe como #${dup}`);
      if (seen.has(h)) throw new MemoryError('duplicate', 'a mesma frase aparece duas vezes');
      seen.add(h);
    }
  }

  protected insert(category: MemoryCategory, text: string, source: string | null, createdAt: number, from?: { proposalId: number; auto: boolean }): number {
    const r = this.db
      .prepare(
        "INSERT INTO memories (category, text, status, hash, created_at, approved_at, source_conversation_id, proposal_id, auto) VALUES (?, ?, 'ativa', ?, ?, ?, ?, ?, ?) RETURNING id",
      )
      .get(category, text, memoryHash(text), createdAt, this.now(), source, from?.proposalId ?? null, from?.auto ? 1 : 0) as unknown as { id: number };
    return r.id;
  }

  /** Supersedes `oldId` with a new active memory. The old row leaves the active set first (unique active hash). */
  protected replace(oldId: number, category: MemoryCategory, text: string, source: string | null, createdAt: number): number {
    this.db.prepare("UPDATE memories SET status = 'substituida', superseded_at = ? WHERE id = ?").run(this.now(), oldId);
    const id = this.insert(category, text, source, createdAt);
    this.db.prepare('UPDATE memories SET superseded_by = ? WHERE id = ?').run(id, oldId);
    return id;
  }

  /**
   * Real deletion of a memory and of every older version it superseded. Returns the rows removed. The deleted texts
   * are also scrubbed from the stored proposals (privacy: a deleted memory must not survive in memory_proposals).
   */
  protected deleteChain(id: number): number {
    const gone = this.db
      .prepare(
        'WITH RECURSIVE chain(id) AS (SELECT ? UNION SELECT m.id FROM memories m JOIN chain c ON m.superseded_by = c.id) ' +
          'SELECT m.id, m.text FROM memories m WHERE m.id IN (SELECT id FROM chain)',
      )
      .all(id) as unknown as { id: number; text: string }[];
    const ids = gone.map((g) => g.id);
    if (ids.length === 0) return 0;
    this.db.prepare(`DELETE FROM memories WHERE id IN (${ids.map(() => '?').join(', ')})`).run(...ids);
    this.scrubProposals(new Set(ids), gone.map((g) => g.text));
    return ids.length;
  }

  /**
   * Stored proposals lose the deleted texts, compared normalized (memoryHash): in every proposal, ops that target a
   * deleted id; in finished proposals, any op whose text matches a deleted one (approved ones keep what they added).
   * Pending ops that merely propose the same text are the brain's own idea and stay. A scrubbed proposal also loses
   * its `reason`, which may quote the memory.
   */
  private scrubProposals(ids: ReadonlySet<number>, texts: readonly string[]): void {
    const hashes = new Set(texts.map(memoryHash));
    const hit = (t: string) => hashes.has(memoryHash(t));
    // the discarded list never keeps what the user deleted: an entry that targets a deleted memory or repeats its text goes
    for (const d of this.db.prepare('SELECT id, operations FROM memory_discards').all() as unknown as { id: number; operations: string }[]) {
      const touches = (JSON.parse(d.operations) as ProposalOp[]).some((o) => (o.tipo === 'adicionar' ? hit(o.texto) : ids.has(o.id) || hit(o.anterior.texto) || (o.tipo === 'substituir' && hit(o.texto))));
      if (touches) this.db.prepare('DELETE FROM memory_discards WHERE id = ?').run(d.id);
    }
    const rows = this.db.prepare(`SELECT ${PROP} FROM memory_proposals`).all() as unknown as PropRow[];
    const upd = this.db.prepare('UPDATE memory_proposals SET operations = ?, reason = ? WHERE id = ?');
    for (const row of rows) {
      const finished = row.status !== 'pendente';
      let dirty = false;
      const ops = (JSON.parse(row.operations) as ProposalOp[]).map((o): ProposalOp => {
        if (o.tipo === 'adicionar') {
          if (!finished || !hit(o.texto)) return o;
          dirty = true;
          return { ...o, texto: SCRUBBED };
        }
        const byId = ids.has(o.id);
        const oldHit = byId || (finished && hit(o.anterior.texto));
        const newHit = o.tipo === 'substituir' && (byId || (finished && hit(o.texto)));
        if (!oldHit && !newHit) return o;
        dirty = true;
        const anterior = oldHit ? { ...o.anterior, texto: SCRUBBED } : o.anterior;
        return o.tipo === 'remover' ? { ...o, anterior } : { ...o, texto: newHit ? SCRUBBED : o.texto, anterior };
      });
      if (dirty) upd.run(JSON.stringify(ops), SCRUBBED, row.id);
    }
  }

  /** After a deletion: merge the FTS segments and fold the WAL back so deleted bytes do not linger (best effort). */
  private compact(): void {
    try {
      this.db.exec("INSERT INTO memories_fts(memories_fts) VALUES ('optimize')");
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // another reader may hold the WAL; the pages are already overwritten (secure_delete)
    }
  }

  protected pendingRows(): MemoryProposal[] {
    const rows = this.db.prepare(`SELECT ${PROP} FROM memory_proposals WHERE status = 'pendente' ORDER BY id`).all() as unknown as PropRow[];
    return rows.map(toProposal);
  }

  protected setStatus(id: number, status: ProposalStatus): void {
    this.db.prepare('UPDATE memory_proposals SET status = ?, resolved_at = ? WHERE id = ?').run(status, this.now(), id);
  }

  /** Pending proposals that change any of `ids` expire (spec §4.2: a memory they change changed first). */
  protected expireTouching(ids: readonly number[], exceptId?: number): MemoryProposal[] {
    if (ids.length === 0) return [];
    const hit = new Set(ids);
    const touched = this.pendingRows().filter((p) => p.id !== exceptId && p.operations.some((o) => o.tipo !== 'adicionar' && hit.has(o.id)));
    for (const p of touched) this.setStatus(p.id, 'expirada');
    return touched.map((p) => this.getProposal(p.id)!);
  }

}
