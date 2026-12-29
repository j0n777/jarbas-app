import { useIdActions } from '../island/useIdActions';
import type { ProposalItem } from './model';

export interface ProposalDecisions {
  /** Proposals whose answer is in flight (or answered: on success the card stays disabled until the push removes it). */
  inflight: ReadonlySet<number>;
  /** The last failure per proposal, shown on its card. */
  errors: Readonly<Record<number, string>>;
  decide(id: number, approve: boolean): void;
}

/**
 * Answering memory proposals (`resolve_memory_proposal`), shared by the island and the Memórias dialog: in-flight set,
 * per-proposal errors (cleared on a new attempt), and both forgotten once the proposal is no longer listed.
 */
export function useProposalDecisions(resolve: (id: number, approve: boolean) => Promise<unknown>, items: readonly ProposalItem[]): ProposalDecisions {
  const { inflight, errors, run } = useIdActions(resolve, items.map((i) => i.proposal.id));
  return { inflight, errors, decide: run };
}
