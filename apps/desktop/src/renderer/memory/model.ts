import { MEMORY_CATEGORIES, type MemoryCategory, type MemoryProposal } from '@jarbas/protocol';
import type { ProposalOutcome, ProposalResolutionView } from '../state/types';

/** Display order of the categories: the protocol's own order. */
export const CATEGORY_ORDER: readonly MemoryCategory[] = MEMORY_CATEGORIES;
export const CATEGORY_LABEL: Record<MemoryCategory, string> = {
  preferencia: 'Preferências',
  pessoa: 'Pessoas',
  projeto: 'Projetos',
  regra: 'Regras',
  fato: 'Fatos',
};
export const CATEGORY_SINGULAR: Record<MemoryCategory, string> = {
  preferencia: 'preferência',
  pessoa: 'pessoa',
  projeto: 'projeto',
  regra: 'regra',
  fato: 'fato',
};
/** Why the Jarbas did not keep a proposal on its own (the grounding check), in the words the "Descartadas" list shows. */
export const DISCARD_REASON: Record<string, string> = {
  nao_apoiada: 'nada do que você disse apoia isso',
  incerta: 'o que você disse não bastou para ter certeza',
  sem_verificador: 'não havia como conferir (sem OpenRouter e sem Claude disponível)',
  limite_diario: 'o limite diário de conferências foi atingido',
  verificador_falhou: 'a conferência falhou',
  verificador_invalido: 'a conferência não respondeu direito',
  regra_de_seguranca: 'tenta mudar regras de segurança, permissões ou autonomia: isso o Jarbas nunca guarda sozinho',
};
export const OUTCOME_TEXT: Record<ProposalOutcome, string> = { aprovada: 'aprovada', recusada: 'recusada', expirada: 'expirou' };

export type ProposalPhase = 'pending' | ProposalOutcome;
export interface ProposalItem {
  proposal: MemoryProposal;
  phase: ProposalPhase;
}

/** How long a resolved proposal stays with its outcome before disappearing. */
export const PROPOSAL_FEEDBACK_MS = 2500;

/**
 * Pending proposals, pending ones past their expiry not yet resolved by the daemon (shown as "expirou" for
 * `feedbackMs`), then the recent resolutions with their outcome (for `feedbackMs`). Mirrors approvalItems: a
 * resolution wins over a stale pending copy of the same proposal (a re-list answer crossing the resolved push).
 */
export function proposalItems(
  proposals: readonly MemoryProposal[],
  resolutions: readonly ProposalResolutionView[],
  now: number,
  feedbackMs = PROPOSAL_FEEDBACK_MS,
): ProposalItem[] {
  const recent = resolutions.filter((r) => now - r.at < feedbackMs);
  const resolved = new Set(recent.map((r) => r.proposal.id));
  const out: ProposalItem[] = [];
  for (const proposal of proposals) {
    if (resolved.has(proposal.id)) continue;
    if (proposal.expiresAt > now) out.push({ proposal, phase: 'pending' });
    else if (now - proposal.expiresAt < feedbackMs) out.push({ proposal, phase: 'expirada' });
  }
  const seen = new Set<number>();
  for (const r of recent) {
    if (seen.has(r.proposal.id)) continue;
    seen.add(r.proposal.id);
    out.push({ proposal: r.proposal, phase: r.outcome });
  }
  return out;
}

const pad = (n: number) => String(n).padStart(2, '0');
/** `DD/MM/AAAA HH:mm`, local. */
export function formatDay(ts: number): string {
  const d = new Date(ts);
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** A proposal lasts days and shows no countdown: the clock only ticks for it this close to its expiry. */
const EXPIRY_LEAD_MS = 60_000;

/**
 * Whether the proposals on screen depend on the clock now: a pending one about to expire (it stops being actionable at
 * its expiry, then shows "expirou" for the feedback time) or a recent resolution (its outcome goes away after the
 * feedback time). The same window as proposalItems, used by the island, the dock and the Memórias dialog.
 */
export function proposalsTimed(
  proposals: readonly MemoryProposal[],
  resolutions: readonly ProposalResolutionView[],
  now: number,
  feedbackMs = PROPOSAL_FEEDBACK_MS,
): boolean {
  return proposals.some((p) => p.expiresAt - now <= EXPIRY_LEAD_MS && now - p.expiresAt < feedbackMs) || resolutions.some((r) => now - r.at < feedbackMs);
}

/** When the clock has to start ticking for a proposal that is still far from its expiry (undefined: none is). */
export function proposalsNextTick(proposals: readonly MemoryProposal[], now: number): number | undefined {
  const starts = proposals.map((p) => p.expiresAt - EXPIRY_LEAD_MS).filter((t) => t > now);
  return starts.length > 0 ? Math.min(...starts) : undefined;
}
