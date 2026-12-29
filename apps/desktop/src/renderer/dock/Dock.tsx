import { sanitize } from '@jarbas/client';
import { memo, useCallback, useEffect, useId, useRef, useState } from 'react';
import { BrainSayResult, MessagePage, MessageSearchResult } from '@jarbas/protocol';
import { LONG_RPC_MS, type Rpc, errMsg } from '../rpc';
import type { Caption as CaptionState, ConversationItem, HistoryState, UiAction } from '../state/types';
import { useComposePrefill } from '../commands/compose';
import { Caption } from './Caption';
import { Composer, MAX_DRAFT, MAX_SAY } from './Composer';
import { ConversationPanel } from './ConversationPanel';
import { PanelHeader, SearchResults } from './HistoryTools';
import { ERROR_STAGE_MS, brainErrorHint, captionLabel, captionLine, isBrainConfigFailure, reactorState, stageVisible } from './model';
import { Reactor } from './Reactor';
import { useOrbPresence } from '../orb/hooks';
import { orbActive } from '../orb/model';
import { OrbStage } from '../orb/Orb';
import '../voice/voice.css';
import './dock.css';
import './stage.css';

const LIVE_MAX = 500;
const SENT_MS = 1500;
/** The panel's collapse animation (dock.css `jd-collapse`); it unmounts when it ends. */
const COLLAPSE_MS = 220;

export interface DockProps {
  /** Store slices the dock needs (Canvas passes them as-is so the memoized dock skips unrelated updates). */
  conversation: readonly ConversationItem[];
  caption: CaptionState;
  /** A modal dialog is open (Ctrl+J then does nothing). */
  modalOpen?: boolean;
  /** `brain_say` (raw text). */
  say(text: string): Promise<unknown>;
  /** The stored history's state (pagination, the open conversation). */
  history: HistoryState;
  /** `new_conversation` (closing turn + summary; the history stays). */
  newConversation(): Promise<unknown>;
  /** `brain_stop`. */
  stop(): Promise<unknown>;
  /** `list_messages` before a message id. */
  loadOlder(before: number): Promise<unknown>;
  /** `search_messages` (validated answer). */
  search(query: string): Promise<MessageSearchResult>;
  deleteConversation(id: string): Promise<unknown>;
  deleteAll(): Promise<unknown>;
  /** Opens the Memórias dialog. */
  openMemories(): void;
  /** Opens the Cérebro dialog (the "Abrir Cérebro" action of a brain error). */
  openBrain?(): void;
  /** A send failed for a configuration reason: the one notice pinned at the top of the chat (the daemon's fixed text). */
  sendBlock?: string;
  /** Store dispatch (records the user's line, notices and older pages). */
  dispatch(action: UiAction): void;
  /** Plan 3B: the microphone is capturing (reactor pulses). */
  listening?: boolean;
  /** Plan 3B: Jarbas is speaking (reactor wave). */
  speaking?: boolean;
  /** Plan 3B: live utterance, corrected part (white). */
  heard?: string;
  /** Plan 3B: live utterance, provisional part (grey italic). */
  partial?: string;
  /** Plan 3B: the voice's error, a fixed PT-BR label ("não enviado", "o motor de fala parou"). */
  voiceError?: string;
  /** Plan 3B: the voice's standing notice, a fixed PT-BR label ("transcrição em CPU"), shown with the state label. */
  voiceNotice?: string;
  /** A bridge answer is pending (the reactor keeps thinking; the island says who is being waited for). */
  waiting?: boolean;
  /** Plan 3B: stops Jarbas speaking now (voice_stop_speaking). */
  onStopSpeaking?(): void;
  /** Orb: the mic level 0…1 while listening, when the voice service forwards one (the spectrum then follows the voice). */
  level?: number;
  /** Session windows (or the Navegador) are on the canvas: the big reactor is compact, above the bar, with no veil. */
  windows?: boolean;
  /** An approval or permission card waits for a click: no big reactor, and the panel stays below the island. */
  pending?: boolean;
}

/** Stored messages per "carregar anteriores" page. */
const PAGE_SIZE = 50;
/** Search hits per query (the protocol's maximum). */
const SEARCH_LIMIT = 20;

/**
 * The dock's actions over the request channel. brain_say and new_conversation may hold for a rotation's closing turn
 * (up to 90 s on the daemon), and the deletions may queue behind one, so they wait LONG_RPC_MS; the search answer is
 * validated.
 */
export const conversationActions = (rpc: Rpc) => ({
  say: (text: string) => rpc.request({ type: 'brain_say', text }, LONG_RPC_MS),
  newConversation: () => rpc.request({ type: 'new_conversation' }, LONG_RPC_MS),
  stop: () => rpc.request({ type: 'brain_stop' }),
  loadOlder: (before: number) => rpc.request({ type: 'list_messages', before, limit: PAGE_SIZE }),
  search: async (query: string) => {
    const r = MessageSearchResult.safeParse(await rpc.request({ type: 'search_messages', query, limit: SEARCH_LIMIT }));
    if (!r.success) throw new Error('resposta inválida');
    return r.data;
  },
  deleteConversation: (id: string) => rpc.request({ type: 'delete_conversation', id }, LONG_RPC_MS),
  deleteAll: () => rpc.request({ type: 'delete_all_history' }, LONG_RPC_MS),
});

const isToggle = (e: KeyboardEvent) => (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'j';
let sayCounter = 0;

/**
 * The reactor (Jarbas' presence) and its caption. At rest it is a discreet bar at the bottom; while Jarbas listens,
 * thinks or speaks it moves to the centre of the screen as a big "JARVIS" reactor with the caption under it. Clicking
 * it or Ctrl+J expands the conversation panel (history + composer, translucent) centred above the reactor; Esc, a press
 * outside or the toggle collapses it back into the reactor. The canvas keeps a bottom inset for the bar; the panel
 * overlays the canvas with its own scroll.
 *
 * Ctrl+J trade-off: it is an app shortcut, so terminals never receive it (xterm passes it through; in a shell it
 * would be a line feed — Enter does the same). It does nothing while a modal dialog is open.
 *
 * The draft and the send live here (not in the Composer, which unmounts when the panel collapses): the user line is
 * recorded once `brain_say` is queued even if the panel was closed meanwhile, and the draft survives a collapse.
 */
export const Dock = memo(function Dock({
  conversation,
  caption,
  history,
  modalOpen,
  say,
  newConversation,
  stop,
  loadOlder,
  search,
  deleteConversation,
  deleteAll,
  openMemories,
  openBrain,
  sendBlock,
  dispatch,
  listening,
  speaking,
  heard,
  partial,
  voiceError,
  voiceNotice,
  waiting,
  onStopSpeaking,
  level,
  windows,
  pending,
}: DockProps) {
  const [open, setOpen] = useState(false);
  /** The panel is shrinking into the reactor (still mounted, inert) after it was closed. */
  const [collapsing, setCollapsing] = useState(false);
  /** A new error keeps the big reactor in the centre for a moment. */
  const [errorFresh, setErrorFresh] = useState(false);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [sendError, setSendError] = useState<string | undefined>();
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [historyError, setHistoryError] = useState<string | undefined>();
  const [results, setResults] = useState<{ query: string; hits?: MessageSearchResult['hits']; error?: string } | undefined>();
  /** One "carregar anteriores" at a time (a scroll burst fires before the state re-renders). */
  const loadingRef = useRef(false);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  const sentTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const bar = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  /** Where the focus was when the panel opened (e.g. a terminal): closing by keyboard gives it back. */
  const returnFocus = useRef<HTMLElement | null>(null);
  const panelId = useId();

  const vError = voiceError ? sanitize(voiceError, LIVE_MAX) || undefined : undefined;
  const rs = reactorState(caption.status, { listening, speaking, error: vError !== undefined, waiting });
  // Live transcript (3B) is shown like everything else: sanitized, single line, React text.
  const live = { heard: heard ? sanitize(heard, LIVE_MAX) : undefined, partial: partial ? sanitize(partial, LIVE_MAX) : undefined };
  const line = captionLine(caption, rs, live, vError);
  const vNotice = voiceNotice ? sanitize(voiceNotice, 100) || undefined : undefined;
  // The state is the reactor's motion and glyph, never a word: the label row exists only for a standing notice. The
  // announcement for screen readers (below) keeps the plain state word.
  const stateWord = captionLabel(rs, vNotice);
  const label = vNotice ? stateWord : '';
  // After the activity ends the orb stays up ORB_IDLE_MS so the reply / transcript can be read, then collapses to the
  // small idle orb (only when there is a line to read; an error has its own timer).
  const held = useOrbPresence(orbActive(rs, errorFresh)) && rs !== 'error' && line.who !== 'none';
  const busy = stageVisible(rs, { open: false, errorFresh }) || held;
  // the closed dock becomes the stage; with the panel open the bar stays put and the big reactor floats above the panel
  const stage = busy && !open && !collapsing && !pending;
  const float = (open || collapsing) && !pending && (busy || !windows);
  // Frozen while the panel is open (its log speaks): blanking it would make the same status be read again on every close.
  const spoken = useRef('');
  if (!open) spoken.current = `Jarbas: ${stateWord}${rs === 'error' ? `. ${vError ?? brainErrorHint(caption.detail).message}` : ''}`;
  const announce = spoken.current;

  useEffect(
    () => () => {
      mounted.current = false;
      clearTimeout(sentTimer.current);
    },
    [],
  );

  useEffect(() => {
    if (rs !== 'error') {
      setErrorFresh(false);
      return;
    }
    setErrorFresh(true);
    const t = setTimeout(() => setErrorFresh(false), ERROR_STAGE_MS);
    return () => clearTimeout(t);
  }, [rs]);

  // The panel stays mounted (inert) while it shrinks into the reactor, then goes.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open) {
      wasOpen.current = true;
      setCollapsing(false);
      return;
    }
    if (!wasOpen.current) return;
    wasOpen.current = false;
    setCollapsing(true);
    const t = setTimeout(() => setCollapsing(false), COLLAPSE_MS);
    return () => clearTimeout(t);
  }, [open]);

  const submit = useCallback(() => {
    if (inFlight.current) return;
    const value = draft;
    if (value.trim().length === 0) return;
    if (value.length > MAX_SAY) {
      setSendError(`Mensagem longa demais (máx. ${MAX_SAY.toLocaleString('pt-BR')} caracteres).`);
      return;
    }
    inFlight.current = true;
    setSending(true);
    setSendError(undefined);
    setSent(false);
    // Recorded before the request, so the line precedes the brain's output; marked failed if the send is rejected.
    // Both happen from here (not from the Composer), so they hold even if the panel closes meanwhile.
    const ref = `say:${++sayCounter}`;
    dispatch({ type: 'ui:user_say', text: value, at: Date.now(), ref });
    say(value).then(
      (result) => {
        inFlight.current = false;
        // A typed "confirmo N" / "recuso N" is answered by the daemon itself: its notice goes into the history as a
        // system line and marks the typed line as local (it never becomes a stored message).
        const r = BrainSayResult.safeParse(result);
        dispatch({ type: 'ui:send_ok' });
        if (r.success && r.data !== null && r.data.notice !== undefined) dispatch({ type: 'ui:notice', text: r.data.notice, ref });
        if (!mounted.current) return;
        setDraft((d) => (d === value ? '' : d));
        setSending(false);
        setSent(true);
        clearTimeout(sentTimer.current);
        sentTimer.current = setTimeout(() => mounted.current && setSent(false), SENT_MS);
      },
      (e: unknown) => {
        inFlight.current = false;
        // a configuration failure (no key, no model, the brain cannot start) is one pinned notice, not a bubble per attempt
        // (the text stays in the draft); anything else is the "não enviado" bubble
        const why = errMsg(e);
        dispatch(isBrainConfigFailure(why) ? { type: 'ui:user_say_blocked', ref, detail: why } : { type: 'ui:user_say_failed', ref });
        if (!mounted.current) return;
        setSending(false);
        setSendError(`Não foi enviado: ${why}`);
      },
    );
  }, [draft, say, dispatch]);

  // "Reenviar": the failed typed lines again, in order; the first one that fails stops the rest (they stay as they were)
  const onResend = useCallback(
    async (lines: { text: string }[]) => {
      if (inFlight.current) return;
      inFlight.current = true;
      try {
        for (const line of lines) {
          const ref = `say:${++sayCounter}`;
          dispatch({ type: 'ui:user_say', text: line.text, at: Date.now(), ref });
          try {
            await say(line.text);
            dispatch({ type: 'ui:send_ok' });
          } catch (e) {
            const why = errMsg(e);
            dispatch(isBrainConfigFailure(why) ? { type: 'ui:user_say_blocked', ref, detail: why } : { type: 'ui:user_say_failed', ref });
            return;
          }
        }
      } finally {
        inFlight.current = false;
      }
    },
    [say, dispatch],
  );

  const onChange = useCallback((v: string) => {
    setDraft(v);
    setSendError(undefined);
  }, []);
  // A rotation: the daemon pushes the divider (conversation_closed); the history is never cleared here.
  const onNewConversation = useCallback(() => newConversation(), [newConversation]);
  // Older pages go through the reducer, which keeps only what is older than what is shown (stale pages are dropped).
  const onReachTop = useCallback(() => {
    if (loadingRef.current || !history.hasMore || history.oldestId === undefined) return;
    loadingRef.current = true;
    setLoadingOlder(true);
    setHistoryError(undefined);
    loadOlder(history.oldestId).then(
      (r) => {
        loadingRef.current = false;
        const page = MessagePage.safeParse(r);
        if (page.success) dispatch({ type: 'ui:history_prepended', page: page.data });
        if (!mounted.current) return;
        setLoadingOlder(false);
        if (!page.success) setHistoryError('Não foi possível carregar: resposta inválida');
      },
      (e: unknown) => {
        loadingRef.current = false;
        if (!mounted.current) return;
        setLoadingOlder(false);
        setHistoryError(`Não foi possível carregar: ${errMsg(e)}`);
      },
    );
  }, [history.hasMore, history.oldestId, loadOlder, dispatch]);
  const onSearch = useCallback(
    (query: string) => {
      setResults({ query });
      search(query).then(
        (r) => mounted.current && setResults((cur) => (cur?.query === query ? { query, hits: r.hits } : cur)),
        (e: unknown) => mounted.current && setResults((cur) => (cur?.query === query ? { query, error: `Falhou: ${errMsg(e)}` } : cur)),
      );
    },
    [search],
  );
  const closeResults = useCallback(() => setResults(undefined), []);
  // After a deletion the shown hits may point at what is gone: back to the conversation.
  const onDeleteCurrent = useCallback(
    (id: string) =>
      deleteConversation(id).then((r) => {
        if (mounted.current) setResults(undefined);
        return r;
      }),
    [deleteConversation],
  );
  const onDeleteAll = useCallback(
    () =>
      deleteAll().then((r) => {
        if (mounted.current) setResults(undefined);
        return r;
      }),
    [deleteAll],
  );

  const toggle = useCallback(() => setOpen((o) => !o), []);

  // "Usar" (O que pedir, Primeiros passos): the text goes into the draft (after what is already typed, never over it), the panel
  // opens and the box takes the focus. Nothing is sent: the user reviews and presses Enter.
  const [focusTick, setFocusTick] = useState(0);
  const onPrefill = useCallback((text: string) => {
    setDraft((d) => (d.trim() === '' ? text : `${d}\n${text}`).slice(0, MAX_DRAFT));
    setSendError(undefined);
    setOpen(true);
    setFocusTick((t) => t + 1);
  }, []);
  useComposePrefill(onPrefill);
  useEffect(() => {
    if (focusTick === 0) return;
    const el = input.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [focusTick]);

  // Focus the composer when the panel opens (remembering where the focus was).
  useEffect(() => {
    if (!open) return;
    const prev = document.activeElement;
    returnFocus.current = prev instanceof HTMLElement && prev !== document.body && !bar.current?.contains(prev) ? prev : null;
    input.current?.focus();
  }, [open]);

  const closeByKeyboard = useCallback(() => {
    setOpen(false);
    const el = returnFocus.current;
    returnFocus.current = null;
    if (el?.isConnected) el.focus();
  }, []);

  // Ctrl+J from anywhere (the terminals let it through), Esc to collapse.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isToggle(e)) {
        if (modalOpen || document.querySelector('[aria-modal="true"]')) return;
        e.preventDefault();
        if (open) closeByKeyboard();
        else setOpen(true);
        return;
      }
      if (e.key !== 'Escape' || !open) return;
      // Esc typed into a session window belongs to that terminal (vim, Claude…).
      const t = e.target instanceof Element ? e.target : null;
      if (t?.closest('[data-window]')) return;
      closeByKeyboard();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, modalOpen, closeByKeyboard]);

  // A press outside the dock and the panel collapses it.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: Event) => {
      const t = e.target as Node | null;
      if (t && (bar.current?.contains(t) || panel.current?.contains(t))) return;
      returnFocus.current = null; // the press decides where the focus goes
      setOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [open]);

  return (
    <div className="jd-root" data-open={open || collapsing || undefined} data-compact={windows || undefined} data-pending={pending || undefined}>
      {(open || collapsing) && (
        <div
          ref={panel}
          id={panelId}
          className={collapsing && !open ? 'jd-panel is-closing' : 'jd-panel'}
          data-ui="dock-panel"
          role="dialog"
          aria-label="Conversa com o Jarbas"
          {...(collapsing && !open ? { inert: true } : {})}
        >
          {float && (
            <div className="jd-float" aria-hidden="true">
              <OrbStage state={rs} line={{ who: 'none' }} {...(level !== undefined ? { level } : {})} />
            </div>
          )}
          <PanelHeader
            {...(history.currentConversationId !== undefined ? { currentConversationId: history.currentConversationId } : {})}
            onSearch={onSearch}
            onDeleteCurrent={onDeleteCurrent}
            onDeleteAll={onDeleteAll}
            onOpenMemories={openMemories}
            onClose={closeByKeyboard}
          />
          {results ? (
            <SearchResults query={results.query} hits={results.hits} {...(results.error ? { error: results.error } : {})} onClose={closeResults} />
          ) : (
            <ConversationPanel
              items={conversation}
              hasMore={history.hasMore}
              loadingOlder={loadingOlder}
              onReachTop={onReachTop}
              onResend={onResend}
              {...(openBrain ? { onOpenBrain: openBrain } : {})}
              {...(sendBlock !== undefined ? { sendBlock } : {})}
              {...(historyError ? { error: historyError } : {})}
            />
          )}
          <Composer
            ref={input}
            value={draft}
            onChange={onChange}
            onSubmit={submit}
            sending={sending}
            sent={sent && rs !== 'error'}
            error={sendError}
            onNewConversation={onNewConversation}
            onStop={stop}
            thinking={caption.status === 'thinking'}
          />
        </div>
      )}
      <div ref={bar} className="jd-dock" data-ui="dock" data-open={open || undefined} data-stage={stage || undefined} data-state={rs}>
        <button
          type="button"
          className="jd-toggle"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          aria-label="Conversa com o Jarbas (Ctrl+J)"
          onClick={toggle}
        >
          {stage ? (
            <OrbStage state={rs} line={line} {...(label ? { notice: label } : {})} {...(level !== undefined ? { level } : {})} />
          ) : (
            <>
              <Reactor state={rs} />
              <Caption label={label} line={line} />
            </>
          )}
        </button>
        {speaking && onStopSpeaking && (
          <button type="button" className="jd-stop-speaking" onClick={onStopSpeaking}>
            Parar fala
          </button>
        )}
        {/* Screen readers: brain status changes while the panel is closed (the open panel's log speaks for itself). */}
        <span className="jd-sr" role="status" aria-live="polite">
          {announce}
        </span>
      </div>
    </div>
  );
});
