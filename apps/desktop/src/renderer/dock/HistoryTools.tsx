import { sanitize, sanitizeBlock } from '@jarbas/client';
import type { MessageSearchResult } from '@jarbas/protocol';
import { type MouseEvent, useEffect, useRef, useState } from 'react';
import { formatDay } from '../memory/model';
import { menuButtonKeyDown, menuKeyDown, useQuickMenu } from '../quick-menu/QuickMenu';
import { isRealClick } from '../real-click';
import { errMsg } from '../rpc';

export interface PanelHeaderProps {
  /** The open conversation, if any ("Apagar esta conversa"). */
  currentConversationId?: string;
  onSearch(query: string): void;
  onDeleteCurrent(id: string): Promise<unknown>;
  onDeleteAll(): Promise<unknown>;
  onOpenMemories(): void;
  /** The ✕ (the same as Esc). */
  onClose(): void;
}

/** `current` keeps the conversation chosen when the deletion was asked: a rotation meanwhile never retargets it. */
type Ask = { kind: 'none' } | { kind: 'current'; id: string } | { kind: 'all' };
const NONE: Ask = { kind: 'none' };

/** Security review 3M-1, F1: the brain's Claude CLI keeps its own (unredacted) transcripts, which "apagar" never reaches. */
export const CLI_TRANSCRIPTS_NOTE =
  'O Claude CLI usado pelo cérebro guarda as próprias transcrições na pasta de configuração do Claude, fora do Jarbas: apagar aqui não as apaga.';
const NOTE_ID = 'jd-cli-transcripts-note';

/** The panel's header: title, literal search, "Memórias" and the deletion menu (each deletion asks first). */
export function PanelHeader({ currentConversationId, onSearch, onDeleteCurrent, onDeleteAll, onOpenMemories, onClose }: PanelHeaderProps) {
  const [query, setQuery] = useState('');
  const [ask, setAsk] = useState<Ask>(NONE);
  const menu = useQuickMenu();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const alive = useRef(true);
  const confirmRef = useRef<HTMLDivElement>(null);
  const confirming = ask.kind === 'current' || ask.kind === 'all';
  // The open conversation changed (a rotation, or it closed) while "Apagar esta conversa" was being confirmed: that
  // confirmation no longer names what the user chose, so it closes.
  useEffect(() => {
    if (ask.kind === 'current' && ask.id !== currentConversationId) setAsk(NONE);
  }, [ask, currentConversationId]);
  // The confirmation takes the focus when it opens (its "apagar" still needs a real mouse click).
  useEffect(() => {
    if (confirming) confirmRef.current?.focus();
  }, [confirming]);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );
  const run = (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    fn().then(
      () => {
        if (!alive.current) return;
        setBusy(false);
        setAsk(NONE);
      },
      (e: unknown) => {
        if (!alive.current) return;
        setBusy(false);
        setError(`Falhou: ${errMsg(e)}`);
      },
    );
  };
  const choose = (next: Ask) => {
    menu.close();
    setAsk(next);
  };
  const confirmDelete = (e: MouseEvent<HTMLButtonElement>) => {
    if (busy || !isRealClick(e, false)) return;
    if (ask.kind === 'current') {
      const { id } = ask;
      if (id === currentConversationId) run(() => onDeleteCurrent(id));
    } else if (ask.kind === 'all') run(onDeleteAll);
  };
  return (
    <div className="jd-head">
      <span className="jd-title">CONVERSA</span>
      <form
        className="jd-search"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          const q = query.trim();
          if (q) onSearch(q);
        }}
      >
        <input
          type="search"
          className="jd-search-input"
          value={query}
          maxLength={200}
          placeholder="Buscar no histórico…"
          aria-label="Buscar no histórico"
          onChange={(e) => setQuery(e.target.value)}
        />
      </form>
      <button type="button" className="jd-btn" onClick={onOpenMemories}>
        Memórias
      </button>
      <button
        ref={menu.button}
        type="button"
        className="jd-btn"
        aria-label="Mais ações"
        aria-haspopup="menu"
        aria-expanded={menu.open}
        disabled={busy}
        onKeyDown={menuButtonKeyDown(menu)}
        // a keyboard "click" (Enter/Space) has detail 0: it moves the focus into the menu
        onClick={(e) => {
          setError(undefined);
          if (menu.open) return menu.close();
          if (ask.kind !== 'none') return setAsk(NONE);
          menu.show(e.detail === 0 ? 'first' : null);
        }}
      >
        ⋯
      </button>
      {menu.open && (
        <div ref={menu.menu} className="jd-menu" onKeyDown={menuKeyDown(menu)}>
          <div className="jd-menu-items" role="menu" aria-describedby={NOTE_ID}>
            <button
              type="button"
              role="menuitem"
              disabled={currentConversationId === undefined}
              onClick={() => currentConversationId !== undefined && choose({ kind: 'current', id: currentConversationId })}
            >
              Apagar esta conversa
            </button>
            <button type="button" role="menuitem" onClick={() => choose({ kind: 'all' })}>
              Apagar todo o histórico
            </button>
          </div>
          {/* outside role="menu": a menu may own only menuitems */}
          <p id={NOTE_ID} className="jd-menu-note" role="note">
            {CLI_TRANSCRIPTS_NOTE}
          </p>
        </div>
      )}
      <button type="button" className="jd-btn jd-close" aria-label="Fechar (Esc)" title="Fechar (Esc)" onClick={onClose}>
        ✕
      </button>
      {confirming && (
        <div ref={confirmRef} tabIndex={-1} className="jd-confirm jd-head-confirm" role="alertdialog" aria-label="Confirmar exclusão">
          <span>{ask.kind === 'current' ? 'Apagar esta conversa?' : 'Apagar todo o histórico?'} Não dá para desfazer. As memórias ficam. {CLI_TRANSCRIPTS_NOTE}</span>
          <button type="button" className="jd-btn jd-danger" disabled={busy} title="só com clique do mouse" onClick={confirmDelete}>
            Apagar
          </button>
          <button type="button" className="jd-btn" disabled={busy} onClick={() => setAsk(NONE)}>
            Cancelar
          </button>
        </div>
      )}
      {error && <span className="jd-error">{error}</span>}
    </div>
  );
}

export interface SearchResultsProps {
  query: string;
  /** Undefined while searching. */
  hits: MessageSearchResult['hits'] | undefined;
  error?: string;
  onClose(): void;
}

/** Search hits with date and author, as React text (sanitized). */
export function SearchResults({ query, hits, error, onClose }: SearchResultsProps) {
  const q = sanitize(query, 200);
  return (
    <div className="jd-list jd-results" role="region" aria-label={`Resultados da busca por ${q}`}>
      <div className="jd-results-head">
        <span>Busca: “{q}”</span>
        <button type="button" className="jd-btn" onClick={onClose}>
          Voltar à conversa
        </button>
      </div>
      {error && <div className="jd-error">{error}</div>}
      {hits === undefined && !error && <div className="jd-sys">buscando…</div>}
      {hits?.length === 0 && <div className="jd-sys">Nada encontrado.</div>}
      {hits?.map(({ message }) => (
        <div key={message.id} className={`jd-hit ${message.role === 'user' ? 'me' : 'jb'}`}>
          <span className="jd-hit-meta">
            {formatDay(message.ts)} · {message.role === 'user' ? 'você' : 'Jarbas'}
          </span>
          <div className="jd-hit-text">{sanitizeBlock(message.text)}</div>
        </div>
      ))}
    </div>
  );
}
