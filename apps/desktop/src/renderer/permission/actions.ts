import type { AnswerDecision } from '@jarbas/protocol';
import type { Rpc } from '../rpc';
import type { UiAction } from '../state/types';

/**
 * The permission card's requests over the request channel. Only ids and the decision travel: the daemon recomputes what
 * a rule would store, so no command text ever goes back from here.
 */
export const permissionActions = (rpc: Rpc, dispatch: (a: UiAction) => void) => ({
  answerCard: (requestId: string, decision: AnswerDecision) => rpc.request({ type: 'answer_permission_card', requestId, decision }),
  /** The offer leaves the list once the daemon took the answer (accepted or not). */
  answerSuggestion: async (id: string, accept: boolean) => {
    try {
      await rpc.request({ type: 'answer_rule_suggestion', suggestionId: id, accept });
    } catch (e) {
      // an offer the daemon no longer holds can only be dropped
      if (/unknown or expired/i.test(e instanceof Error ? e.message : String(e))) dispatch({ type: 'ui:rule_suggestion_done', id });
      throw e;
    }
    dispatch({ type: 'ui:rule_suggestion_done', id });
    return null;
  },
});
