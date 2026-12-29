import type { BrainMemoryPort, GroundingItem, HistoryHit, MemoryView } from '@jarbas/brain';
import { type AuditActor, type ConversationRepo, MemoryError, type MemoryRepo, parseDateBound } from '@jarbas/core';
import type { DiscardCode, MemoriaAuto, Memory, MemoryCategory, MemoryDiscard, MemoryList, MemoryProposal, MemoryWriteResult, ProposalOp, ProposalResolvedBy, ServerMessage } from '@jarbas/protocol';
import { touchesSafetyRules } from './auto-guard';
import type { GroundingOutcome } from './memory-grounder';

/** buscar_conversas: messages before and after each hit (5 messages with the hit). */
export const SEARCH_AROUND = 2;

/** What the grounding check reads besides the proposal: the user's own words (the only evidence) and, labelled, where untrusted text came from. */
export interface EvidenceContext {
  /** User-authored text only, oldest first. */
  userMessages: string[];
  /** A bounded sample of untrusted text (the vault map), shown to the checker as "never evidence". */
  untrusted?: string;
  untrustedRead: boolean;
}

/** How a fresh proposal ended: in (the user's own words support it), waiting for a click (the automatic memory is off) or discarded. */
export type Settled = { kind: 'saved' | 'pending'; id: number } | { kind: 'discarded'; id: number; code: DiscardCode };

export type ReflectionMemoryResult = { ok: true; id: number; settled: Settled['kind']; code?: DiscardCode } | { ok: false; reason: string; code: string };

type MemoryOps = Parameters<MemoryRepo['propose']>[0]['operations'];

const view = (m: Memory): MemoryView => ({ id: m.id, category: m.category, text: m.text });

export interface MemoryServiceOptions {
  memories: MemoryRepo;
  conversations: ConversationRepo;
  /** Pushes to control clients (memory_* are control-only). */
  broadcast(msg: ServerMessage): void;
  audit(actor: AuditActor, action: string, detail: Record<string, unknown>): void;
  now?: () => number;
  /** The `memoria_auto` switch (on by default; the user may turn it off, and then every proposal waits for a click). */
  autoMode?: () => MemoriaAuto;
  /** The grounding check. Absent while the switch is on: nothing can be vouched for, so every proposal is discarded (`sem_verificador`). */
  grounder?: { check(input: { items: readonly GroundingItem[]; userMessages: readonly string[]; untrusted?: string; untrustedRead: boolean }): Promise<GroundingOutcome> };
  /** A bounded sample of untrusted text the opening pack carried (the vault map), only ever shown to the checker as "never evidence". */
  untrustedSample?: () => string | undefined;
}

/**
 * Memory on the daemon side (spec 3M §4): the user's direct writes, the brain's proposals (pushed to control
 * clients), the user's decisions (click or typed) and the short notices the brain gets about them with the next
 * user message. The audit never records memory texts: ids, categories and codes only.
 */
export class MemoryService {
  readonly #o: MemoryServiceOptions;
  readonly #notices: string[] = [];

  constructor(o: MemoryServiceOptions) {
    this.#o = o;
  }

  list(includeSuperseded = false): MemoryList {
    return { memories: this.#o.memories.list({ includeSuperseded }), usage: this.#o.memories.usage() };
  }

  add(category: MemoryCategory, text: string): MemoryWriteResult {
    const r = this.#o.memories.add({ category, text });
    this.#o.audit('user', 'memory_added', { id: r.memory.id, category });
    this.#changed();
    return { memory: r.memory, warnings: r.warnings };
  }

  update(id: number, text: string, category?: MemoryCategory): MemoryWriteResult {
    const r = this.#o.memories.update(id, { text, ...(category ? { category } : {}) });
    this.#o.audit('user', 'memory_updated', { id, newId: r.memory.id });
    this.#expired(r.expired, 'stale');
    this.#changed();
    return { memory: r.memory, warnings: r.warnings };
  }

  delete(id: number): null {
    const r = this.#o.memories.delete(id);
    this.#o.audit('user', 'memory_deleted', { id, removed: r.removed });
    this.#expired(r.expired, 'stale');
    this.#changed();
    return null;
  }

  proposals(): MemoryProposal[] {
    this.expireDue();
    return this.#o.memories.pending();
  }

  /** The user's decision (atomic). Throws MemoryError (PT-BR) for an unknown or already resolved proposal. */
  resolve(id: number, approve: boolean, via: 'click' | 'typed'): MemoryProposal {
    this.expireDue();
    const r = this.#o.memories.resolve(id, approve);
    const p = r.proposal;
    this.#o.audit('user', 'memory_proposal_resolved', { proposalId: id, status: p.status, via });
    this.#push(p, p.status === 'expirada' ? 'stale' : 'user');
    this.#expired(r.expired, 'stale');
    if (p.status === 'aprovada') {
      this.#notices.push(`proposta de memória #${id} aprovada pelo usuário (${r.changed.map((n) => `#${n}`).join(', ')})`);
      this.#changed();
    } else if (p.status === 'recusada') {
      this.#notices.push(`proposta de memória #${id} recusada pelo usuário`);
    }
    return p;
  }

  /**
   * `confirmo N` / `recuso N` typed by the user in a control client: answered with a notice, never thrown. The server
   * tries the pending brain requests first (one #N space); an unknown number here is `não há pendência #N`.
   */
  resolveTyped(id: number, approve: boolean): string {
    return this.resolveTypedResult(id, approve).notice;
  }

  /** resolveTyped, plus whether the answer took effect (`applied`: the proposal was approved or refused as asked). */
  resolveTypedResult(id: number, approve: boolean): { notice: string; applied: boolean } {
    try {
      const p = this.resolve(id, approve, 'typed');
      if (p.status === 'aprovada') return { notice: `proposta #${id} aprovada`, applied: true };
      if (p.status === 'recusada') return { notice: `proposta #${id} recusada`, applied: true };
      return { notice: `a proposta #${id} expirou: a memória mudou antes da aprovação`, applied: false };
    } catch (err) {
      if (!(err instanceof MemoryError)) throw err;
      return { notice: err.code === 'unknown_proposal' ? `não há pendência #${id}` : err.message, applied: false };
    }
  }

  /** Proposals past their 7 days expire (also at daemon start: spec 3M §8); memories an automatic proposal removed are deleted once the undo window is over. */
  expireDue(): void {
    this.#expired(this.#o.memories.expireDue(), 'timeout');
    try {
      this.#o.memories.finalizeAutoRemovals();
    } catch {
      // housekeeping only
    }
  }

  /** The user's click on "Desfazer": the whole automatic proposal goes back. Throws MemoryError (PT-BR). */
  undoAuto(proposalId: number): null {
    try {
      this.#o.memories.undoAuto(proposalId);
    } catch (err) {
      if (err instanceof MemoryError) this.#o.audit('user', 'memory_auto_undo_refused', { proposalId, code: err.code });
      throw err;
    }
    this.#o.audit('user', 'memory_auto_undone', { proposalId });
    this.#notices.push(`memória automática da proposta #${proposalId} desfeita pelo usuário`);
    this.#changed();
    return null;
  }

  /**
   * A reflection's memory proposals (Front 3): validated one by one, then checked together in ONE grounding call against what the
   * user said (his messages plus the user-written lines of the reflected work: `userText`). A refused one (limits, scan, duplicate)
   * does not stop the others.
   */
  async proposeFromReflection(
    list: readonly { operations: MemoryOps; motivo: string }[],
    opts: { userText?: readonly string[] } = {},
  ): Promise<ReflectionMemoryResult[]> {
    this.expireDue();
    const out: ReflectionMemoryResult[] = list.map(() => ({ ok: false, reason: '', code: 'unknown' }));
    const made: { slot: number; p: MemoryProposal }[] = [];
    list.forEach((item, slot) => {
      try {
        const p = this.#o.memories.propose({ operations: item.operations, reason: item.motivo, conversationId: null, untrustedContext: true, origin: 'reflection' });
        this.#o.audit('system', 'memory_proposed', { proposalId: p.id, operations: p.operations.length, origin: 'reflection' });
        made.push({ slot, p });
      } catch (err) {
        if (!(err instanceof MemoryError)) throw err;
        this.#o.audit('system', 'memory_proposal_refused', { code: err.code, origin: 'reflection' });
        out[slot] = { ok: false, reason: err.message, code: err.code };
      }
    });
    const settled = await this.#settleMany(
      made.map((m) => m.p),
      'reflection',
      this.#evidence(opts.userText ?? []),
    );
    made.forEach((m, k) => {
      const r = settled[k]!;
      out[m.slot] = r.kind === 'discarded' ? { ok: true, id: r.id, settled: 'discarded', code: r.code } : { ok: true, id: r.id, settled: r.kind };
    });
    return out;
  }

  /** Pending proposals count (a reflection with no room leaves its memories in the note only). */
  pendingCount(): number {
    return this.#o.memories.pending().length;
  }

  /** The "Descartadas pelo Jarbas" list (read-only history). */
  discards(): MemoryDiscard[] {
    return this.#o.memories.discards();
  }

  /** The user's one-click restore of a discarded proposal (it goes in through the normal rules). Throws MemoryError (PT-BR). */
  restoreDiscard(id: number): MemoryList {
    const r = this.#o.memories.restoreDiscard(id);
    this.#o.audit('user', 'memory_discard_restored', { discardId: id, proposalId: r.proposal.id });
    this.#expired(r.expired, 'stale');
    this.#changed();
    return this.list(false);
  }

  /** What the checker may use as evidence: the user's own messages (this conversation, then the last closed one if it is short). */
  #evidence(extraUserText: readonly string[] = []): EvidenceContext {
    const conv = this.#o.conversations.current();
    const mine = (id: string) =>
      this.#o.conversations
        .lastMessages(id, 60)
        .filter((m) => m.role === 'user')
        .map((m) => m.text);
    let said = conv ? mine(conv.id) : [];
    if (said.length < 6) {
      const prev = this.#o.conversations.lastClosed();
      if (prev && prev.id !== conv?.id) said = [...mine(prev.id), ...said];
    }
    const untrusted = this.#o.untrustedSample?.();
    return {
      userMessages: [...extraUserText, ...said],
      ...(untrusted !== undefined && untrusted !== '' ? { untrusted } : {}),
      untrustedRead: conv !== undefined && this.#o.conversations.readUntrusted(conv.id),
    };
  }

  #items(p: MemoryProposal): GroundingItem[] {
    return p.operations.map((o: ProposalOp): GroundingItem => {
      if (o.tipo === 'adicionar') return { kind: 'adicionar', categoria: o.categoria, texto: o.texto };
      const userWritten = this.#o.memories.isUserWritten(o.id);
      return o.tipo === 'remover'
        ? { kind: 'remover', categoria: o.anterior.categoria, texto: o.anterior.texto, userWritten }
        : { kind: 'substituir', categoria: o.categoria, texto: o.texto, anterior: o.anterior.texto, userWritten };
    });
  }

  /**
   * Fresh proposals (pending rows): with the switch off each one is pushed to the user as a card; with it on they are checked
   * against the user's own words in ONE call and each goes in on its own only when every operation of it got a clean `sim`.
   * Anything else (no, unsure, no checker, a failed check) is discarded: refused and kept in the "Descartadas" list.
   */
  async #settleMany(proposals: readonly MemoryProposal[], origin: 'brain' | 'reflection', ctx: EvidenceContext): Promise<Settled[]> {
    if (proposals.length === 0) return [];
    if (this.#o.autoMode?.() === 'off') {
      for (const p of proposals) this.#o.broadcast({ type: 'memory_proposal', proposal: p });
      return proposals.map((p): Settled => ({ kind: 'pending', id: p.id }));
    }
    // a memory (any category) that tries to change the assistant's safety rules, permissions, confirmations or autonomy never goes in
    // on its own, whatever the checker would say: it is dropped here, before the checker, and kept only in "Descartadas"
    const blocked = proposals.map((p) => p.operations.some((o) => o.tipo !== 'remover' && touchesSafetyRules(o.texto)));
    const checked = proposals.filter((_, i) => !blocked[i]);
    let outcome: GroundingOutcome;
    if (checked.length === 0) outcome = { ok: true, verdicts: [], backend: 'claude' };
    else if (!this.#o.grounder) outcome = { ok: false, code: 'sem_verificador' };
    else {
      try {
        outcome = await this.#o.grounder.check({
          items: checked.flatMap((p) => this.#items(p)),
          userMessages: ctx.userMessages,
          ...(ctx.untrusted !== undefined ? { untrusted: ctx.untrusted } : {}),
          untrustedRead: ctx.untrustedRead,
        });
      } catch {
        outcome = { ok: false, code: 'verificador_falhou' };
      }
    }
    const results: Settled[] = [];
    let at = 0;
    for (const [i, p] of proposals.entries()) {
      if (blocked[i]) {
        results.push(this.#discard(p, 'regra_de_seguranca', origin));
        continue;
      }
      const n = p.operations.length;
      const verdicts = outcome.ok ? outcome.verdicts.slice(at, at + n) : [];
      at += n;
      const code: DiscardCode | undefined = !outcome.ok
        ? outcome.code
        : verdicts.length !== n
          ? 'verificador_invalido'
          : verdicts.includes('nao')
            ? 'nao_apoiada'
            : verdicts.every((v) => v === 'sim')
              ? undefined
              : 'incerta';
      results.push(code === undefined ? this.#saveAuto(p, origin) : this.#discard(p, code, origin));
    }
    return results;
  }

  /** The check said `sim` for every operation: the proposal goes in as an automatic one (24 h undo, toast, notice to the brain). */
  #saveAuto(p: MemoryProposal, origin: 'brain' | 'reflection'): Settled {
    let r: ReturnType<MemoryRepo['resolve']>;
    try {
      r = this.#o.memories.resolve(p.id, true, 'auto');
    } catch (err) {
      // it could not be applied (limits, a target that changed, anything else): refused and listed, never left pending
      const d = this.#discard(p, 'incerta', origin);
      if (!(err instanceof MemoryError)) throw err;
      return d;
    }
    if (r.proposal.status !== 'aprovada') {
      // went stale between proposing and settling: the user already hears about it as expired
      this.#push(r.proposal, 'stale');
      return { kind: 'discarded', id: p.id, code: 'incerta' };
    }
    const created = r.changed.filter((id) => !p.operations.some((o) => o.tipo === 'remover' && o.id === id));
    this.#o.audit('system', 'memory_auto_saved', {
      proposalId: p.id,
      ids: created,
      categories: p.operations.map((o) => (o.tipo === 'remover' ? o.anterior.categoria : o.categoria)),
      origin,
    });
    this.#notices.push(`memória #${p.id} guardada automaticamente`);
    this.#o.broadcast({
      type: 'memory_auto_saved',
      proposalId: p.id,
      memoryIds: created.slice(0, 10),
      texts: p.operations.slice(0, 10).map((o) => (o.tipo === 'remover' ? `removida: ${o.anterior.texto}` : o.texto).slice(0, 200)),
    });
    this.#expired(r.expired, 'stale');
    this.#changed();
    return { kind: 'saved', id: p.id };
  }

  #discard(p: MemoryProposal, code: DiscardCode, origin: 'brain' | 'reflection'): Settled {
    try {
      const d = this.#o.memories.discard(p.id, code, origin);
      this.#o.audit('system', 'memory_discarded', { proposalId: p.id, discardId: d.id, code, origin });
      this.#o.broadcast({ type: 'memory_discarded', id: d.id, code, count: this.#o.memories.discards().length });
    } catch (err) {
      if (!(err instanceof MemoryError)) throw err;
    }
    return { kind: 'discarded', id: p.id, code };
  }

  /** Short notices for the brain about the user's decisions (sent once, with the next user message). */
  drainNotices(): string[] {
    return this.#notices.splice(0);
  }

  /** What the brain's tools act on (on behalf of the brain). */
  port(): BrainMemoryPort {
    return {
      searchConversations: ({ consulta, limite, desde, ate, tarefa }) => {
        const now = (this.#o.now ?? Date.now)();
        const since = desde !== undefined ? parseDateBound(desde, 'since', now) : undefined;
        const until = ate !== undefined ? parseDateBound(ate, 'until', now) : undefined;
        return this.#o.conversations
          .searchWithContext({
            ...(consulta !== undefined ? { query: consulta } : {}),
            limit: limite,
            around: SEARCH_AROUND,
            ...(since !== undefined ? { since } : {}),
            ...(until !== undefined ? { until } : {}),
            ...(tarefa !== undefined ? { taskId: tarefa } : {}),
          })
          .map(
            (r): HistoryHit => ({
              conversationId: r.conversation.id,
              messages: r.context.map((m) => ({ id: m.id, ts: m.ts, role: m.role, text: m.text, hit: m.id === r.hit.id })),
            }),
          );
      },
      listMemories: (consulta) => {
        const memories = consulta !== undefined ? this.#o.memories.search(consulta) : this.#o.memories.active();
        return { memories: memories.map(view), usage: this.#o.memories.usage() };
      },
      propose: async (operacoes, motivo) => {
        this.expireDue();
        try {
          const conv = this.#o.conversations.current();
          const p = this.#o.memories.propose({
            operations: operacoes,
            reason: motivo,
            conversationId: conv?.id ?? null,
            // provenance only: the grounding check below is what protects (with the switch off the card still shows the warning)
            untrustedContext: conv !== undefined && this.#o.conversations.readUntrusted(conv.id),
          });
          this.#o.audit('brain', 'memory_proposed', { proposalId: p.id, operations: p.operations.length });
          const [r] = await this.#settleMany([p], 'brain', this.#evidence());
          if (r?.kind === 'discarded') return { ok: true, discarded: true, code: r.code };
          return r?.kind === 'saved' ? { ok: true, id: p.id, auto: true } : { ok: true, id: p.id };
        } catch (err) {
          if (!(err instanceof MemoryError)) throw err;
          this.#o.audit('brain', 'memory_proposal_refused', { code: err.code });
          return err.current ? { ok: false, reason: err.message, current: err.current.map(view) } : { ok: false, reason: err.message };
        }
      },
    };
  }

  #changed(): void {
    this.#o.broadcast({ type: 'memory_update', list: this.list(false) });
  }

  #push(p: MemoryProposal, by: ProposalResolvedBy): void {
    if (p.status === 'pendente') return;
    this.#o.broadcast({ type: 'memory_proposal_resolved', id: p.id, status: p.status, by });
  }

  #expired(ps: readonly MemoryProposal[], by: ProposalResolvedBy): void {
    for (const p of ps) {
      this.#o.audit('system', 'memory_proposal_expired', { proposalId: p.id, by });
      this.#push(p, by);
    }
  }
}
