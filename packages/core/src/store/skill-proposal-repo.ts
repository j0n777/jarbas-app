import { SKILL_PROPOSAL_EXPIRY_MS, type SkillKind, type SkillProposal, type SkillProposalStatus } from '@jarbas/protocol';
import { stripControl } from '../text';
import type { Store } from './store';

export type SkillProposalErrorCode = 'invalid_name' | 'invalid_text' | 'duplicate_pending' | 'unknown' | 'not_pending' | 'expired' | 'invalid_base' | 'no_transaction';

/** A refusal with a PT-BR message (nothing from the proposal's text is echoed). */
export class SkillProposalError extends Error {
  constructor(
    readonly code: SkillProposalErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SkillProposalError';
  }
}

const NAME_OK = /^[a-z0-9][a-z0-9-]{1,39}$/;
const DESCRIPTION_MAX = 200;
const BODY_MAX = 4000;
const REASON_MAX = 200;
/** A skill body is plain, readable text: nothing `stripControl` would remove (controls, ANSI, invisible and bidi marks) may be in it. */
const clean = (text: string): boolean => stripControl(text) === text;
const SHA256 = /^[0-9a-f]{64}$/;

interface Row {
  id: number;
  status: string;
  name: string;
  description: string;
  body: string;
  reason: string;
  reflection_id: number | null;
  created_at: number;
  expires_at: number;
  kind: string;
  base_sha: string | null;
}
const COLS = 'id, status, name, description, body, reason, reflection_id, created_at, expires_at, kind, base_sha';
const toProposal = (r: Row): SkillProposal => ({
  id: r.id,
  status: r.status as SkillProposalStatus,
  name: r.name,
  description: r.description,
  body: r.body,
  reason: r.reason,
  reflectionId: r.reflection_id,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  kind: r.kind as SkillKind,
  baseSha: r.base_sha,
});

/**
 * The skill drafts a reflection proposes (Front 3, D6). The contract with the skills front: this front only creates
 * `pendente` rows and lets the user dismiss them (`recusada`); approving and installing belong to the skills front (Front 4),
 * which reads `pending()` and calls `approve` inside its install transaction. The body is stored as plain text and is never
 * executed here; a proposal is `melhoria` only when it carries the hash (`baseSha`) of the installed skill it improves.
 */
export class SkillProposalRepo {
  readonly #now: () => number;

  constructor(
    private readonly store: Store,
    opts: { now?: () => number } = {},
  ) {
    this.#now = opts.now ?? Date.now;
  }

  create(input: { name: string; description: string; body: string; reason: string; reflectionId: number | null; baseSha?: string }): SkillProposal {
    if (input.baseSha !== undefined && !SHA256.test(input.baseSha)) throw new SkillProposalError('invalid_base', 'hash base da proposta inválido');
    if (!NAME_OK.test(input.name)) throw new SkillProposalError('invalid_name', 'nome de skill inválido: minúsculas, números e hífen (2 a 40)');
    for (const [text, max] of [
      [input.description, DESCRIPTION_MAX],
      [input.body, BODY_MAX],
      [input.reason, REASON_MAX],
    ] as const) {
      if (text.trim() === '' || text.length > max || !clean(text)) throw new SkillProposalError('invalid_text', 'texto da proposta de skill inválido');
    }
    return this.store.transaction(() => {
      this.expireDue();
      const dup = this.store.db.prepare("SELECT 1 AS x FROM skill_proposals WHERE status = 'pendente' AND name = ?").get(input.name);
      if (dup) throw new SkillProposalError('duplicate_pending', 'já existe uma proposta pendente com esse nome');
      const now = this.#now();
      const r = this.store.db
        .prepare(`INSERT INTO skill_proposals (status, name, description, body, reason, reflection_id, created_at, expires_at, kind, base_sha) VALUES ('pendente', ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${COLS}`)
        .get(input.name, input.description, input.body, input.reason, input.reflectionId, now, now + SKILL_PROPOSAL_EXPIRY_MS, input.baseSha === undefined ? 'nova' : 'melhoria', input.baseSha ?? null) as unknown as Row;
      return toProposal(r);
    });
  }

  get(id: number): SkillProposal | undefined {
    const r = this.store.db.prepare(`SELECT ${COLS} FROM skill_proposals WHERE id = ?`).get(id) as unknown as Row | undefined;
    return r ? toProposal(r) : undefined;
  }

  /** The pending drafts, oldest first (what the skills front reads). Past their 30 days they expire first. */
  pending(): SkillProposal[] {
    this.expireDue();
    const rows = this.store.db.prepare(`SELECT ${COLS} FROM skill_proposals WHERE status = 'pendente' ORDER BY id`).all() as unknown as Row[];
    return rows.map(toProposal);
  }

  /** `pendente → recusada` only: the one transition this front performs. */
  dismiss(id: number): SkillProposal {
    return this.store.transaction(() => {
      const p = this.get(id);
      if (!p) throw new SkillProposalError('unknown', `não há proposta de skill #${id}`);
      if (p.status !== 'pendente') throw new SkillProposalError('not_pending', `a proposta de skill #${id} já não está pendente`);
      this.store.db.prepare("UPDATE skill_proposals SET status = 'recusada' WHERE id = ?").run(id);
      return this.get(id)!;
    });
  }

  /** A pending, unexpired proposal or a coded error (the one precondition of every change below). */
  #live(id: number): SkillProposal {
    const p = this.get(id);
    if (!p) throw new SkillProposalError('unknown', `não há proposta de skill #${id}`);
    if (p.status !== 'pendente') throw new SkillProposalError('not_pending', `a proposta de skill #${id} já não está pendente`);
    if (p.expiresAt <= this.#now()) throw new SkillProposalError('expired', `a proposta de skill #${id} expirou`);
    return p;
  }

  /** The user's edit of the draft (the other fields are not editable); revalidated like a new proposal. Only while pending. */
  setDraft(id: number, draft: { description: string; body: string }): SkillProposal {
    for (const [text, max] of [
      [draft.description, DESCRIPTION_MAX],
      [draft.body, BODY_MAX],
    ] as const) {
      if (text.trim() === '' || text.length > max || !clean(text)) throw new SkillProposalError('invalid_text', 'texto da proposta de skill inválido');
    }
    return this.store.transaction(() => {
      this.#live(id);
      this.store.db.prepare('UPDATE skill_proposals SET description = ?, body = ? WHERE id = ?').run(draft.description, draft.body, id);
      return this.get(id)!;
    });
  }

  /** Points the proposal at the installed skill it improves (`baseSha`), or back to a new skill (null). Only while pending. */
  setBase(id: number, baseSha: string | null): SkillProposal {
    if (baseSha !== null && !SHA256.test(baseSha)) throw new SkillProposalError('invalid_base', 'hash base da proposta inválido');
    return this.store.transaction(() => {
      this.#live(id);
      this.store.db.prepare('UPDATE skill_proposals SET kind = ?, base_sha = ? WHERE id = ?').run(baseSha === null ? 'nova' : 'melhoria', baseSha, id);
      return this.get(id)!;
    });
  }

  /**
   * `pendente → aprovada`, once. Only inside the install transaction of the skills service (`Store.transaction`): a call
   * outside one is refused, so no path approves a proposal without installing exactly what is recorded. `auto`: the Jarbas's own
   * reflection (a skill it made itself, validated by the same normalization), never anything from outside.
   */
  approve(id: number, _by: 'user' | 'auto'): SkillProposal {
    if (!this.store.db.isTransaction) throw new SkillProposalError('no_transaction', 'a aprovação só acontece dentro da instalação');
    const p = this.#live(id);
    if (p.kind === 'melhoria' && p.baseSha === null) throw new SkillProposalError('invalid_base', 'melhoria sem hash base');
    this.store.db.prepare("UPDATE skill_proposals SET status = 'aprovada', approved_at = ? WHERE id = ? AND status = 'pendente'").run(this.#now(), id);
    return this.get(id)!;
  }

  /** Marks the pending drafts past their 30 days as expired; returns how many. */
  expireDue(): number {
    const r = this.store.db.prepare("UPDATE skill_proposals SET status = 'expirada' WHERE status = 'pendente' AND expires_at <= ?").run(this.#now());
    return Number(r.changes);
  }
}
