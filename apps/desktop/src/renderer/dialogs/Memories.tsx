import { sanitize } from '@jarbas/client';
import { MEMORY_CATEGORIES, MEMORY_TEXT_MAX, type Memory, type MemoryCategory, type MemoryDiscard } from '@jarbas/protocol';
import { type MouseEvent, useCallback, useEffect, useRef, useState } from 'react';
import { useNow } from '../island/useNow';
import type { MemoryActions } from '../memory/actions';
import { CATEGORY_LABEL, CATEGORY_ORDER, CATEGORY_SINGULAR, DISCARD_REASON, formatDay, proposalItems, proposalsNextTick, proposalsTimed } from '../memory/model';
import { ProposalCard } from '../memory/ProposalCard';
import { useProposalDecisions } from '../memory/useProposalDecisions';
import '../memory/memory.css';
import './mind.css';
import { isRealClick } from '../real-click';
import { errMsg } from '../rpc';
import type { UiAction, UiState } from '../state/types';
import type { VaultActions } from '../vault/actions';
import { undoDeletes, useUndoDeletes } from '../undo/undo-delete';
import { UndoToasts } from '../undo/UndoToasts';
import { Modal } from './Modal';

export const AUTO_LABEL = 'Lembrar sozinho';
export const AUTO_NOTE =
  'Só guarda o que você mesmo disse; o resto fica em Histórico, em "Descartadas". Para conferir, usa um Jev no OpenRouter (se você ligou o roteador) ou uma chamada curta ao seu Claude, sem ferramentas. Desligada, cada memória espera o seu clique.';
/** The usage bar only shows when the limit is close. */
const NEAR_LIMIT = 0.8;

export interface MemoriesDialogProps {
  state: Pick<UiState, 'memories' | 'memoryUsage' | 'proposals' | 'proposalResolutions'> & Partial<Pick<UiState, 'vaultSettings'>>;
  actions: MemoryActions;
  /** The automatic memory switch (a vault setting). Without it, the switch is not shown. */
  vault?: Pick<VaultActions, 'settings' | 'set'>;
  dispatch?(a: UiAction): void;
  onClose(): void;
  clock?: () => number;
  /** Only trusted events approve (tests turn it off: jsdom events are never trusted). */
  trustedOnly?: boolean;
}

/**
 * The daemon's limits (one sentence, one line, ≤ MEMORY_TEXT_MAX), checked here only to spare a round trip: the daemon
 * is authoritative and its refusal is shown as it comes.
 */
function localProblem(text: string): string | undefined {
  if (/[\r\n]/.test(text)) return 'A memória é uma frase em uma linha só.';
  if (text.trim().length > MEMORY_TEXT_MAX) return `A memória tem no máximo ${MEMORY_TEXT_MAX} caracteres.`;
  return undefined;
}

/**
 * "Memórias" (spec 3M §4): what the Jarbas knows, by category; the user writes directly here (same format and limits,
 * the scan only warns), edits (the old one stays in the history) and deletes (one click, then 30 s of "Desfazer"); the
 * Jarbas' pending proposals are decided here too, with the same card and armed click as in the island.
 */
export function MemoriesDialog({ state, actions, vault, dispatch, onClose, clock = Date.now, trustedOnly = true }: MemoriesDialogProps) {
  const [category, setCategory] = useState<MemoryCategory>('preferencia');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  /** Shown next to what caused it. */
  const [error, setError] = useState<{ at: 'form' | 'auto' | 'history'; text: string } | undefined>();
  const [warnings, setWarnings] = useState<string[]>([]);
  const [editing, setEditing] = useState<{ id: number; text: string; category: MemoryCategory } | undefined>();
  const [history, setHistory] = useState<Memory[] | undefined>();
  /** "Descartadas pelo Jarbas" (read-only history of what the grounding check did not let in), open or not. */
  const [discards, setDiscards] = useState<MemoryDiscard[] | undefined>();
  // The clock ticks while a proposal is time-dependent (it must stop being actionable at its expiry, then go away).
  const now = useNow((n) => proposalsTimed(state.proposals, state.proposalResolutions, n), clock, (n) => proposalsNextTick(state.proposals, n));
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // The memory being edited is gone (deleted or replaced elsewhere): that step closes.
  useEffect(() => {
    if (editing && !state.memories.some((m) => m.id === editing.id)) setEditing(undefined);
  }, [state.memories, editing]);
  const undo = useUndoDeletes('memoria');
  const memories = state.memories.filter((m) => !undo.isHidden(m.id));

  const auto = state.vaultSettings?.memoriaAuto;
  useEffect(() => {
    if (!vault || !dispatch || auto !== undefined) return;
    vault.settings().then(
      (v) => alive.current && dispatch({ type: 'ui:vault_settings_loaded', settings: v }),
      (e: unknown) => alive.current && setError({ at: 'auto', text: errMsg(e) }),
    );
  }, [vault, dispatch, auto]);

  const run = useCallback(<T,>(fn: () => Promise<T>, after?: (r: T) => void, at: 'form' | 'auto' | 'history' = 'form') => {
    setBusy(true);
    setError(undefined);
    fn().then(
      (r) => {
        if (!alive.current) return;
        setBusy(false);
        after?.(r);
      },
      (e: unknown) => {
        if (!alive.current) return;
        setBusy(false);
        setError({ at, text: errMsg(e) });
      },
    );
  }, []);

  /** The open "substituídas" list is re-read after a change (an edit adds to it; a delete may remove from it). */
  const historyOpen = useRef(false);
  historyOpen.current = history !== undefined;
  const refreshHistory = () => {
    if (!historyOpen.current) return;
    actions.history().then(
      (list) => {
        if (alive.current && historyOpen.current) setHistory(list.memories.filter((m) => m.status === 'substituida'));
      },
      (e: unknown) => {
        if (alive.current) setError({ at: 'history', text: errMsg(e) });
      },
    );
  };

  const add = () => {
    const problem = localProblem(text);
    if (problem) return setError({ at: 'form', text: problem });
    setWarnings([]);
    run(
      () => actions.add(category, text),
      (r) => {
        setText('');
        setWarnings(r.warnings);
      },
    );
  };
  const editedMemory = editing && state.memories.find((m) => m.id === editing.id);
  const editChanged = !!editing && !!editedMemory && (editing.text.trim() !== editedMemory.text || editing.category !== editedMemory.category);
  const save = () => {
    if (!editing || !editChanged) return;
    const problem = localProblem(editing.text);
    if (problem) return setError({ at: 'form', text: problem });
    if (!editing.text.trim()) return;
    setWarnings([]);
    run(
      () => actions.update(editing.id, editing.text, editing.category),
      (r) => {
        setEditing(undefined);
        setWarnings(r.warnings);
        refreshHistory();
      },
    );
  };
  /** One real click: the memory leaves the list now and is deleted for real after 30 s unless "Desfazer" comes first. */
  const remove = (e: MouseEvent<HTMLButtonElement>, id: number) => {
    if (busy || !isRealClick(e, trustedOnly)) return;
    setEditing(undefined);
    // Known limit: main keeps the memory until the 30 s end, so a brain opening pack built in that window still carries it
    // (a daemon-side "pending delete" mark would need a new message; the text is the user's own and the delete still happens).
    undoDeletes.schedule('memoria', id, `Memória #${id} apagada.`, () => actions.remove(id).then(refreshHistory));
  };
  /** "Histórico" reads both lists when it opens and forgets them when it closes. */
  const toggleHistory = (open: boolean) => {
    if (!open) {
      setHistory(undefined);
      setDiscards(undefined);
      return;
    }
    run(
      () => Promise.all([actions.history(), actions.discards()]),
      ([list, dropped]) => {
        setHistory(list.memories.filter((m) => m.status === 'substituida'));
        setDiscards(dropped);
      },
      'history',
    );
  };
  const restore = (id: number) =>
    run(
      () => actions.restoreDiscard(id),
      () =>
        actions.discards().then(
          (list) => {
            if (alive.current) setDiscards(list);
          },
          () => undefined,
        ),
      'history',
    );
  const autoSwitch = () => {
    if (!vault || !dispatch || busy) return;
    run(
      () => vault.set({ memoriaAuto: auto === 'automatica' ? 'off' : 'automatica' }),
      (v) => dispatch({ type: 'ui:vault_settings_loaded', settings: v }),
      'auto',
    );
  };
  const errorAt = (at: 'form' | 'auto' | 'history') =>
    error?.at === at && (
      <div className="jm-error" role="alert">
        {sanitize(error.text, 300)}
      </div>
    );

  const items = proposalItems(state.proposals, state.proposalResolutions, now);
  const epoch = items.map((i) => `${i.proposal.id}:${i.phase}`).join('|');

  const decisions = useProposalDecisions(actions.resolve, items);

  const u = state.memoryUsage;
  const ratio = Math.max(u.maxChars > 0 ? u.chars / u.maxChars : 0, u.maxCount > 0 ? u.count / u.maxCount : 0);

  return (
    <Modal title="Memórias do Jarbas" onClose={onClose} busy={busy} className="jm-dialog">
      <form
        className="jm-add"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim()) add();
        }}
      >
        <select aria-label="Categoria" value={category} onChange={(e) => setCategory(e.target.value as MemoryCategory)}>
          {MEMORY_CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {CATEGORY_SINGULAR[c]}
            </option>
          ))}
        </select>
        <input
          data-autofocus
          aria-label="Nova memória"
          value={text}
          maxLength={MEMORY_TEXT_MAX}
          placeholder="Algo para o Jarbas lembrar, em uma frase"
          onChange={(e) => setText(e.target.value)}
        />
        <span className="jm-count">
          {text.length}/{MEMORY_TEXT_MAX}
        </span>
        <button type="submit" className="jdlg-btn primary" disabled={busy || text.trim() === ''}>
          Adicionar
        </button>
      </form>
      {warnings.map((w, i) => (
        <div key={i} className="jm-warning" role="status">
          Aviso: {sanitize(w, 300)}
        </div>
      ))}
      {errorAt('form')}

      {items.length > 0 && (
        <section className="jm-section" aria-label="Propostas do Jarbas">
          <h3>Propostas do Jarbas</h3>
          {items.map((it) => (
            <ProposalCard
              key={it.proposal.id}
              proposal={it.proposal}
              phase={it.phase}
              clock={clock}
              busy={decisions.inflight.has(it.proposal.id)}
              error={decisions.errors[it.proposal.id]}
              onDecide={(approve) => decisions.decide(it.proposal.id, approve)}
              layoutEpoch={epoch}
              trustedOnly={trustedOnly}
            />
          ))}
        </section>
      )}

      {vault && auto !== undefined && (
        <section aria-label="Memória automática" className="jdlg-card jm-auto">
          <label className="jdlg-check">
            <input type="checkbox" role="switch" checked={auto === 'automatica'} disabled={busy} onChange={autoSwitch} />
            <span>{AUTO_LABEL}</span>
          </label>
          <span className="mind-note">{auto === 'automatica' ? 'Dá para desfazer por 24 h.' : 'Desligado: cada memória espera o seu clique.'}</span>
          <details className="mind-details">
            <summary>Como funciona</summary>
            <p className="mind-note">{AUTO_NOTE}</p>
          </details>
        </section>
      )}
      {errorAt('auto')}

      {ratio >= NEAR_LIMIT ? (
        <div className="jm-usage" role="meter" aria-label="Uso da memória" aria-valuemin={0} aria-valuemax={u.maxChars} aria-valuenow={u.chars}>
          <div className="jm-usage-bar">
            <div className="jm-usage-fill" style={{ width: `${Math.min(100, Math.round(ratio * 100))}%` }} />
          </div>
          <span>
            Quase no limite: {u.count}/{u.maxCount} memórias · {u.chars.toLocaleString('pt-BR')}/{u.maxChars.toLocaleString('pt-BR')} caracteres
          </span>
        </div>
      ) : (
        u.count > 0 && <span className="mind-count">{u.count === 1 ? '1 memória' : `${u.count} memórias`}</span>
      )}

      {CATEGORY_ORDER.map((c) => {
        const ms = memories.filter((m) => m.category === c);
        if (ms.length === 0) return null;
        return (
          <section key={c} className="jm-section" aria-label={CATEGORY_LABEL[c]}>
            <h3>{CATEGORY_LABEL[c]}</h3>
            <ul className="jm-list">
              {ms.map((m) => (
                <li key={m.id} className="jm-item">
                  {editing?.id === m.id ? (
                    <form
                      className="jm-edit"
                      onSubmit={(e) => {
                        e.preventDefault();
                        save();
                      }}
                    >
                      <select
                        aria-label={`Categoria da memória #${m.id}`}
                        value={editing.category}
                        onChange={(e) => setEditing({ ...editing, category: e.target.value as MemoryCategory })}
                      >
                        {MEMORY_CATEGORIES.map((cat) => (
                          <option key={cat} value={cat}>
                            {CATEGORY_SINGULAR[cat]}
                          </option>
                        ))}
                      </select>
                      <input
                        aria-label={`Texto da memória #${m.id}`}
                        value={editing.text}
                        maxLength={MEMORY_TEXT_MAX}
                        onChange={(e) => setEditing({ ...editing, text: e.target.value })}
                      />
                      <span className="jm-count">
                        {editing.text.length}/{MEMORY_TEXT_MAX}
                      </span>
                      <button type="submit" className="jdlg-btn" disabled={busy || editing.text.trim() === '' || !editChanged}>
                        Salvar
                      </button>
                      <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={() => setEditing(undefined)}>
                        Cancelar
                      </button>
                    </form>
                  ) : (
                    <>
                      <span className="jm-id">#{m.id}</span>
                      <span className="jm-text">{m.text}</span>
                      <button
                        type="button"
                        className="jdlg-btn ghost"
                        aria-label={`Editar #${m.id}`}
                        disabled={busy}
                        onClick={() => setEditing({ id: m.id, text: m.text, category: m.category })}
                      >
                        Editar
                      </button>
                      <button type="button" className="jdlg-btn danger mind-apart" aria-label={`Apagar #${m.id}`} disabled={busy} onClick={(e) => remove(e, m.id)}>
                        Apagar
                      </button>
                    </>
                  )}
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      {memories.length === 0 && <div className="jdlg-empty">Nenhuma memória ainda. Escreva uma acima, ou peça ao Jarbas: “lembre que eu prefiro respostas curtas”.</div>}
      <UndoToasts kind="memoria" />

      <details className="jdlg-more" onToggle={(e) => toggleHistory(e.currentTarget.open)}>
        <summary>Histórico</summary>
        <div className="jdlg-more-body">
          {errorAt('history')}
          {(!history || !discards) && error?.at !== 'history' && <span className="mind-note">Carregando…</span>}
          {history && (
            <section className="jm-section" aria-label="Substituídas">
              <h3>Substituídas</h3>
              <ul className="jm-history" aria-label="Memórias substituídas">
                {history.length === 0 && <li>Nenhuma memória substituída.</li>}
                {history.map((m) => (
                  <li key={m.id}>
                    <del>{sanitize(m.text, MEMORY_TEXT_MAX)}</del>{' '}
                    <span className="jm-meta">
                      #{m.id} · substituída por #{m.supersededBy ?? '?'} em {m.supersededAt !== null ? formatDay(m.supersededAt) : '?'}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {discards && (
            <section className="jm-section" aria-label="Descartadas pelo Jarbas">
              <h3>Descartadas pelo Jarbas</h3>
              <div className="jm-note">O Jarbas só guarda sozinho o que você mesmo disse. O resto fica aqui por 30 dias; restaurar é um clique.</div>
              <ul className="jm-history">
                {discards.length === 0 && <li>Nada foi descartado.</li>}
                {discards.map((d) => (
                  <li key={d.id}>
                    {d.operations.map((o, i) => (
                      <span key={i} className="jm-text">
                        {o.tipo === 'adicionar' ? sanitize(o.texto, MEMORY_TEXT_MAX) : o.tipo === 'remover' ? `remover: ${sanitize(o.anterior.texto, MEMORY_TEXT_MAX)}` : `trocar por: ${sanitize(o.texto, MEMORY_TEXT_MAX)}`}{' '}
                      </span>
                    ))}
                    <span className="jm-meta">
                      {formatDay(d.createdAt)} · {DISCARD_REASON[d.code] ?? d.code}
                      {d.origin === 'reflection' ? ' · veio de uma reflexão' : ''}
                      {d.restoredAt !== null ? ' · restaurada' : ''}
                    </span>{' '}
                    {d.restoredAt === null && (
                      <button type="button" className="jdlg-btn" aria-label={`Restaurar descartada #${d.id}`} disabled={busy} onClick={() => restore(d.id)}>
                        Restaurar
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </details>
      <div className="jdlg-buttons">
        <button type="button" className="jdlg-btn ghost" onClick={onClose}>
          Fechar
        </button>
      </div>
    </Modal>
  );
}
