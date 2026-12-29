import { sanitize } from '@jarbas/client';
import { GitCard, GitCommitResult, GitDiff, type GitDiffFile, GitDraft, type GitFile, type GitHiddenReason, GitPrResult, GitPushResult, GitStatus, isProtectedBranch } from '@jarbas/protocol';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { errMsg, LONG_RPC_MS, type Rpc } from '../rpc';
import { DiffView } from '../skills/DiffView';
import type { ProjectView, SessionView } from '../state/types';
import './changes.css';

/** Whatever git or the daemon says is cut here: it is text built from git output. */
const MESSAGE_MAX = 500;
const KIND_LABEL: Record<GitFile['kind'], string> = { M: 'modificado', A: 'novo', D: 'removido', U: 'conflito' };
/** Why a file stays out (the daemon says; an older daemon says nothing, which was always the name). Never the content. */
const HIDDEN_LABEL: Record<GitHiddenReason, string> = { name: 'nome de segredo', content: 'conteúdo de segredo', link: 'aponta para fora da pasta' };
const HIDDEN_NOTE: Record<GitHiddenReason, string> = {
  name: 'o nome parece de um segredo.',
  content: 'o arquivo tem uma chave privada.',
  link: 'o arquivo aponta para fora da pasta do projeto.',
};

/** Whether the session's folder is a git repository the panel can open: an isolated branch, or a registered project the daemon saw as git. */
export function sessionHasGit(session: Pick<SessionView, 'worktree' | 'projectRoot'>, projects: readonly ProjectView[]): boolean {
  if (session.worktree) return true;
  const norm = (p: string) => p.replace(/[\\/]+$/, '').toLowerCase();
  return projects.some((p) => p.git === true && (norm(p.root) === norm(session.projectRoot) || norm(p.displayRoot) === norm(session.projectRoot) || norm(p.realRoot) === norm(session.projectRoot)));
}

type Pending = { kind: 'push' | 'pr'; card: GitCard } | undefined;
type Note = { tone: 'ok' | 'error'; text: string } | undefined;

const defaultBranch = (st: GitStatus, branch: string): boolean => isProtectedBranch(branch, st.defaultBranch);

/** "Mudanças" button of a session's bar plus the panel it opens. */
export function ChangesButton({ session, rpc, readOnly, proposal, onProposalTaken }: { session: SessionView; rpc: Rpc; readOnly?: boolean; proposal?: string; onProposalTaken?(): void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className="jw-btn"
        data-ui="changes"
        aria-haspopup="dialog"
        {...(proposal !== undefined && !open ? { 'data-proposal': 'true', title: 'Há uma proposta de mensagem de commit do Jarbas: abra para revisar' } : {})}
        onClick={() => setOpen(true)}
      >
        Mudanças
        {proposal !== undefined && !open && <span className="jch-dot" aria-hidden="true" />}
      </button>
      {open && (
        <ChangesPanel session={session} rpc={rpc} readOnly={readOnly} {...(proposal !== undefined ? { proposal } : {})} {...(onProposalTaken ? { onProposalTaken } : {})} onClose={() => setOpen(false)} />
      )}
    </>
  );
}

/**
 * The project diff panel and Commit / Push / PR of one session's folder. Everything git or the model wrote (file names, the diff,
 * the drafted message) is rendered as plain text. Commit is local and needs no card; the push and the PR need a real click, then the
 * daemon's card (branch, remote, number of commits) and a second real click on it. Nothing here is ever forced.
 */
export function ChangesPanel({
  session,
  rpc,
  onClose,
  readOnly = false,
  proposal,
  onProposalTaken,
}: {
  session: SessionView;
  rpc: Rpc;
  onClose(): void;
  readOnly?: boolean;
  /** The message the brain proposed (`propor_commit`): it only fills the box, and only when the box is empty. The user commits. */
  proposal?: string;
  /** Called once the panel took the proposal (the store forgets it). */
  onProposalTaken?(): void;
}) {
  const sessionId = session.id;
  const [status, setStatus] = useState<GitStatus | undefined>();
  const [loadError, setLoadError] = useState<string | undefined>();
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [current, setCurrent] = useState<string | undefined>();
  const [diffs, setDiffs] = useState<Readonly<Record<string, GitDiffFile>>>({});
  const [message, setMessage] = useState('');
  // the box holds the brain's proposal, still unedited; or the user had written something, so the proposal waits behind a button
  const [proposed, setProposed] = useState(false);
  const [offer, setOffer] = useState<string | undefined>();
  const [prTitle, setPrTitle] = useState('');
  const [prBody, setPrBody] = useState('');
  const [prDraft, setPrDraft] = useState(false);
  const [direct, setDirect] = useState(false);
  const [pending, setPending] = useState<Pending>();
  const [busy, setBusy] = useState<string | undefined>();
  const [note, setNote] = useState<Note>();
  const alive = useRef(true);
  useEffect(() => () => void (alive.current = false), []);

  const fail = (e: unknown) => setNote({ tone: 'error', text: sanitize(errMsg(e, MESSAGE_MAX), MESSAGE_MAX) });

  const load = useCallback(async () => {
    setLoadError(undefined);
    try {
      const st = GitStatus.parse(await rpc.request({ type: 'git_status', sessionId }, LONG_RPC_MS));
      if (!alive.current) return;
      setStatus(st);
      setDiffs({});
      setChecked((prev) => {
        const seen = prev.size > 0;
        return new Set(st.files.filter((f) => !f.secret && (!seen || prev.has(f.path))).map((f) => f.path));
      });
      setCurrent((c) => (c !== undefined && st.files.some((f) => f.path === c) ? c : st.files[0]?.path));
    } catch (e) {
      if (alive.current) setLoadError(sanitize(errMsg(e, MESSAGE_MAX), MESSAGE_MAX));
    }
  }, [rpc, sessionId]);
  useEffect(() => void load(), [load]);

  // the diff of the file being looked at, once
  useEffect(() => {
    if (current === undefined || diffs[current] !== undefined) return;
    let cancelled = false;
    rpc
      .request({ type: 'git_diff', sessionId, paths: [current] }, LONG_RPC_MS)
      .then((r) => {
        const f = GitDiff.parse(r).files[0];
        if (!cancelled && f) setDiffs((d) => ({ ...d, [f.path]: f }));
      })
      .catch((e) => !cancelled && fail(e));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, diffs, rpc, sessionId]);

  useEffect(() => {
    if (readOnly || proposal === undefined) return;
    if (message.trim() === '') {
      setMessage(proposal);
      setProposed(true);
      setOffer(undefined);
    } else {
      setOffer(proposal);
    }
    onProposalTaken?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proposal, readOnly]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const chosen = useMemo(() => (status ? status.files.filter((f) => checked.has(f.path)).map((f) => f.path) : []), [status, checked]);
  const branch = status?.branch ?? null;
  const onDefault = status !== undefined && branch !== null && defaultBranch(status, branch);
  const run = async (what: string, fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(what);
    setNote(undefined);
    try {
      await fn();
    } catch (e) {
      if (alive.current) fail(e);
    } finally {
      if (alive.current) setBusy(undefined);
    }
  };

  const toggle = (p: string) =>
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(p)) next.delete(p);
      else next.add(p);
      return next;
    });

  const draftMessage = () =>
    run('draft', async () => {
      const d = GitDraft.parse(await rpc.request({ type: 'git_draft_message', sessionId, paths: chosen }, LONG_RPC_MS));
      setMessage(d.body !== '' ? `${d.title}\n\n${d.body}` : d.title);
      setPrTitle(d.title);
      setPrBody(d.body);
      setNote({ tone: 'ok', text: d.source === 'cerebro' ? 'Mensagem gerada pelo cérebro a partir das mudanças: revise antes de usar.' : 'O cérebro não está disponível: montei a mensagem pela lista de arquivos. Revise antes de usar.' });
    });

  const commit = () =>
    run('commit', async () => {
      const r = GitCommitResult.parse(await rpc.request({ type: 'git_commit', sessionId, message, paths: chosen }, LONG_RPC_MS));
      setMessage('');
      setProposed(false);
      setPending(undefined);
      setNote({ tone: 'ok', text: [`Commit ${r.sha.slice(0, 10)} feito com ${r.committed} arquivo(s).`, ...r.warnings.map((w) => sanitize(w, MESSAGE_MAX))].join(' ') });
      await load();
    });

  /** First click: the daemon answers the card; the action happens only on the card's own confirm click. */
  const askPush = () =>
    run('push', async () => {
      const r = (await rpc.request({ type: 'git_push', sessionId, ...(direct ? { direto: true as const } : {}) }, LONG_RPC_MS)) as { card?: unknown };
      setPending({ kind: 'push', card: GitCard.parse(r.card) });
    });
  const askPr = () =>
    run('pr', async () => {
      const r = (await rpc.request({ type: 'git_pr', sessionId, title: prTitle, body: prBody, ...(prDraft ? { draft: true as const } : {}) }, LONG_RPC_MS)) as { card?: unknown };
      setPending({ kind: 'pr', card: GitCard.parse(r.card) });
    });
  const confirm = () => {
    const p = pending;
    if (!p) return;
    void run(p.kind, async () => {
      setPending(undefined);
      if (p.kind === 'push') {
        const r = GitPushResult.parse(await rpc.request({ type: 'git_push', sessionId, cardId: p.card.cardId, ...(p.card.direct ? { direto: true as const } : {}) }, LONG_RPC_MS));
        setNote({ tone: 'ok', text: sanitize(r.summary, MESSAGE_MAX) });
      } else {
        const r = GitPrResult.parse(
          await rpc.request({ type: 'git_pr', sessionId, title: prTitle, body: prBody, cardId: p.card.cardId, ...(prDraft ? { draft: true as const } : {}) }, LONG_RPC_MS),
        );
        setNote({ tone: 'ok', text: r.url !== '' ? `Pull request aberto${r.draft ? ' (rascunho)' : ''}: ${sanitize(r.url, 300)}` : 'Pull request aberto.' });
      }
      await load();
    });
  };

  const file = current !== undefined ? status?.files.find((f) => f.path === current) : undefined;
  const shownDiff = current !== undefined ? diffs[current] : undefined;
  const pushBlocked = !status || !status.hasOrigin || branch === null || (onDefault && !(direct && !status.isolated));
  // a PR never starts from the remote's own default branch (develop, release/* and the like may still be a PR's head)
  const prBlocked = !status || !status.hasOrigin || branch === null || branch === 'main' || branch === 'master' || branch === status.defaultBranch || prTitle.trim() === '';

  // why a button is off, said beside it ('' = it is on)
  const commitWhy = chosen.length === 0 ? 'Marque ao menos um arquivo.' : message.trim() === '' ? 'Escreva a mensagem (ou use "Gerar mensagem").' : '';
  const prWhy = !status?.hasOrigin ? '' : branch === null || branch === 'main' || branch === 'master' || branch === status.defaultBranch ? 'O PR precisa sair de um ramo que não é o principal.' : prTitle.trim() === '' ? 'Escreva o título do PR.' : '';

  const panel = (
    <div className="jch-backdrop" role="presentation">
      <div className="jch-panel" role="dialog" aria-modal="true" aria-label="Mudanças do projeto" data-ui="changes-panel">
        <div className="jch-head">
          <b>Mudanças</b>
          {status && (
            <span className="jch-meta">
              {branch !== null ? `ramo ${sanitize(branch, 80)}` : 'HEAD solto (sem ramo)'}
              {status.upstream ? ` · acompanha ${sanitize(status.upstream, 80)} (${status.ahead} à frente, ${status.behind} atrás)` : ' · ainda não enviado ao origin'}
              {status.isolated ? ' · ramo isolado' : ''}
            </span>
          )}
          <span className="jch-spacer" />
          <button type="button" className="jw-btn" disabled={busy !== undefined} onClick={() => void load()}>
            Atualizar
          </button>
          <button type="button" className="jw-btn" onClick={onClose}>
            Fechar
          </button>
        </div>
        {loadError && (
          <div className="jw-error" role="status">
            {loadError}
          </div>
        )}
        {!status && !loadError && <div className="jch-note">Lendo as mudanças…</div>}
        {status && (
          <div className="jch-body">
            <ul className="jch-files" aria-label="Arquivos alterados">
              {status.files.length === 0 && <li className="jch-note">Nenhuma mudança: a pasta está igual ao último commit.</li>}
              {status.files.map((f) => (
                <li key={f.path} className={f.path === current ? 'jch-file jch-current' : 'jch-file'}>
                  {!readOnly && (
                    <input
                      type="checkbox"
                      aria-label={`Incluir ${sanitize(f.path, 200)} no commit`}
                      checked={checked.has(f.path)}
                      disabled={f.secret || f.kind === 'U'}
                      onChange={() => toggle(f.path)}
                    />
                  )}
                  <button type="button" className="jch-name" onClick={() => setCurrent(f.path)}>
                    {sanitize(f.path, 300)}
                  </button>
                  <span className="jch-kind">{f.binary ? 'binário' : KIND_LABEL[f.kind]}</span>
                  {f.added !== null && (
                    <span className="jch-count">
                      +{f.added} -{f.removed ?? 0}
                    </span>
                  )}
                  {f.secret && <span className="jch-warn">{HIDDEN_LABEL[f.hidden ?? 'name']}: fica fora do commit</span>}
                </li>
              ))}
              {status.truncated && <li className="jch-note">Há mais arquivos do que o painel mostra.</li>}
            </ul>
            <div className="jch-diff">
              {file && !shownDiff && <div className="jch-note">Lendo o diff…</div>}
              {file && shownDiff?.secret && <div className="jch-note">Conteúdo oculto: {HIDDEN_NOTE[shownDiff.hidden ?? file.hidden ?? 'name']}</div>}
              {file && shownDiff?.binary && <div className="jch-note">Arquivo binário: o conteúdo não é mostrado.</div>}
              {shownDiff?.omitted && <div className="jch-note">Diff não mostrado (grande demais).</div>}
              {shownDiff && !shownDiff.secret && !shownDiff.binary && !shownDiff.omitted && (
                <>
                  <DiffView diff={shownDiff.diff} label={`Diferenças de ${sanitize(shownDiff.path, 120)}`} />
                  {shownDiff.truncated && <div className="jch-note">Diff cortado: só o começo é mostrado.</div>}
                </>
              )}
            </div>
          </div>
        )}
        {status && readOnly && (
          <div className="jch-note" data-ui="changes-readonly">
            Aqui só dá para ver as mudanças. Commit, envio (push) e PR são feitos na janela principal do Jarbas (o canvas).
          </div>
        )}
        {status && !readOnly && (
          <div className="jch-actions">
            <label className="jch-label" htmlFor="jch-message">
              Mensagem do commit
            </label>
            <textarea id="jch-message" className="jch-text" rows={4} value={message} maxLength={10_000} onChange={(e) => (setMessage(e.target.value), setProposed(false))} />
            {proposed && (
              <div className="jch-note" data-ui="git-proposal">
                Proposta do Jarbas: revise a mensagem antes de clicar em Commit. Nada foi commitado.
              </div>
            )}
            {offer !== undefined && (
              <div className="jch-note" data-ui="git-proposal-offer">
                O Jarbas propôs outra mensagem de commit.{' '}
                <button type="button" className="jw-btn" onClick={() => (setMessage(offer), setProposed(true), setOffer(undefined))}>
                  Usar a proposta
                </button>
              </div>
            )}
            <div className="jch-row">
              <button type="button" className="jw-btn" disabled={busy !== undefined || chosen.length === 0} onClick={() => void draftMessage()}>
                {busy === 'draft' ? 'Gerando…' : 'Gerar mensagem'}
              </button>
              <button type="button" className="jw-btn" disabled={busy !== undefined || chosen.length === 0 || message.trim() === ''} onClick={() => void commit()}>
                {busy === 'commit' ? 'Fazendo o commit…' : `Commit (${chosen.length})`}
              </button>
              {commitWhy && <span className="jch-hint">{commitWhy}</span>}
            </div>
            <div className="jch-row jch-publish">
              {onDefault && !status.isolated && (
                <label className="jch-check">
                  <input type="checkbox" checked={direct} onChange={(e) => setDirect(e.target.checked)} /> enviar direto para {sanitize(branch ?? '', 80)}
                </label>
              )}
              {onDefault && <span className="jch-warn">{status.isolated ? 'Este é o ramo principal: o Jarbas não envia daí.' : 'Este é o ramo principal: por padrão o Jarbas não envia direto para ele.'}</span>}
              {!status.hasOrigin && <span className="jch-warn">Sem o remoto "origin": não dá para enviar nem abrir PR.</span>}
              {status.files.length > 0 && <span className="jch-hint">O envio leva só os commits, não as mudanças ainda sem commit.</span>}
              <button type="button" className="jw-btn" data-ui="git-push" disabled={busy !== undefined || pushBlocked} onClick={(e) => e.detail > 0 && void askPush()}>
                Enviar (push)
              </button>
            </div>
            <label className="jch-label" htmlFor="jch-pr-title">
              Título do PR
            </label>
            <input id="jch-pr-title" className="jch-text" value={prTitle} maxLength={256} onChange={(e) => setPrTitle(e.target.value)} />
            <label className="jch-label" htmlFor="jch-pr-body">
              Corpo do PR
            </label>
            <textarea id="jch-pr-body" className="jch-text" rows={4} value={prBody} maxLength={20_000} onChange={(e) => setPrBody(e.target.value)} />
            <div className="jch-row">
              <label className="jch-check">
                <input type="checkbox" checked={prDraft} onChange={(e) => setPrDraft(e.target.checked)} /> rascunho (draft)
              </label>
              <button type="button" className="jw-btn" data-ui="git-pr" disabled={busy !== undefined || prBlocked} onClick={(e) => e.detail > 0 && void askPr()}>
                Abrir PR
              </button>
              {prWhy && <span className="jch-hint">{prWhy}</span>}
            </div>
          </div>
        )}
        {/* stays in view while the panel scrolls: the question and the result are never below the fold */}
        <div className="jch-foot">
            {pending && status && !readOnly && (
              <div className="jch-card" role="alertdialog" aria-label={pending.kind === 'push' ? 'Confirmar o envio' : 'Confirmar o pull request'}>
                <div className="jch-card-text">{sanitize(pending.card.text, 1000)}</div>
                <div className="jch-row">
                  {/* Only a real click confirms: a keyboard "click" (detail 0) is ignored. */}
                  <button type="button" className="jw-btn jw-btn-danger" disabled={busy !== undefined} onClick={(e) => e.detail > 0 && confirm()}>
                    {pending.kind === 'push' ? 'Confirmar envio' : 'Confirmar PR'}
                  </button>
                  <button type="button" className="jw-btn" autoFocus onClick={() => setPending(undefined)}>
                    Cancelar
                  </button>
                </div>
              </div>
            )}
          {note && (
            <div className={note.tone === 'error' ? 'jw-error' : 'jch-ok'} role="status">
              {note.text}
            </div>
          )}
        </div>
      </div>
    </div>
  );
  // the canvas world is a transformed layer: the panel goes to the page's body so it is not scaled with the windows
  return createPortal(panel, document.body);
}
