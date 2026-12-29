import type { SkillDetail, SkillBrowseResult, SkillPreview, SkillProposal, SkillSourceRecord, SkillView } from '@jarbas/protocol';
import { OPENCLAW_SOURCE, SKILL_ARGS_MAX, SKILL_BODY_MAX, SKILL_DESCRIPTION_MAX, SkillSource, isOpenClawSource } from '@jarbas/protocol';
import { type KeyboardEvent, type MouseEvent, useCallback, useEffect, useId, useRef, useState } from 'react';
import { isRealClick, isUserActivation } from '../real-click';
import { errMsg } from '../rpc';
import { DiffView } from '../skills/DiffView';
import type { SkillActions } from '../skills/actions';
import {
  ORIGIN_LABEL,
  RUN_ARGS_PROBLEM,
  SESSIONS_ONLY_CLAUDE,
  STALE_MARK,
  STALE_TEXT,
  TAMPERED_NOTE,
  cleanError,
  kb,
  parseRepoLink,
  runArgsProblem,
  showHidden,
  sourceLabel,
  when,
} from '../skills/model';
import type { UiAction, UiState } from '../state/types';
import { Modal } from './Modal';
import './abilities.css';

type Tab = 'instaladas' | 'propostas' | 'fontes';
const TAB_LABEL: Record<Tab, string> = { instaladas: 'Instaladas', propostas: 'Propostas', fontes: 'Fontes' };
const TABS = Object.keys(TAB_LABEL) as Tab[];
export const LINK_PROBLEM = 'não reconheci o link: cole o endereço do repositório, como github.com/dono/nome';

/** The preview on screen: what the daemon would install, with who asked for it (a proposal id, a source). */
interface Shown {
  pv: SkillPreview;
  proposalId?: number;
}

export interface SkillsDialogProps {
  state: Pick<UiState, 'skills' | 'skillProposals' | 'projects' | 'routines'>;
  actions: SkillActions;
  dispatch(a: UiAction): void;
  onClose(): void;
  /** Only browser-generated (trusted) clicks act; tests turn it off. */
  trustedOnly?: boolean;
}

/**
 * Menu → Capacidades → Skills. Every text of a skill, a proposal or a source is React text (nothing is HTML, Markdown or a link), with
 * hidden characters made visible. No Instalar/Aprovar/Atualizar button works before the whole preview is on screen, and the
 * approval is a real click (what comes from outside also waits for main's native confirmation). Nothing here runs a script.
 */
export function SkillsDialog({ state, actions, dispatch, onClose, trustedOnly = true }: SkillsDialogProps) {
  const [tab, setTab] = useState<Tab>('instaladas');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [note, setNote] = useState<string | undefined>();
  const [shown, setShown] = useState<Shown | undefined>();
  const [detail, setDetail] = useState<{ d: SkillDetail; part: 'skill' | 'historico' } | undefined>();
  const [confirmRemove, setConfirmRemove] = useState<string | undefined>();
  const [running, setRunning] = useState<string | undefined>();
  const prefix = useId();
  const tabEls = useRef(new Map<Tab, HTMLButtonElement>());
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const reload = useCallback(() => {
    actions.list().then(
      (s) => alive.current && dispatch({ type: 'ui:skills_loaded', skills: s }),
      () => {},
    );
    actions.proposals().then(
      (p) => alive.current && dispatch({ type: 'ui:skill_proposals_loaded', proposals: p }),
      () => {},
    );
  }, [actions, dispatch]);
  useEffect(reload, [reload]);

  const run = (job: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    setNote(undefined);
    job().then(
      () => alive.current && setBusy(false),
      (e: unknown) => {
        if (!alive.current) return;
        setBusy(false);
        setError(cleanError(errMsg(e)));
      },
    );
  };
  /** A mouse click or keyboard activation, never a double click or a synthetic event (switches, opening things). */
  const act = (fn: () => void) => (e: MouseEvent<HTMLElement>) => {
    if (busy || !isUserActivation(e, trustedOnly)) return;
    fn();
  };
  /** Real single mouse clicks only: the approvals, removals and source changes. */
  const real = (fn: () => void) => (e: MouseEvent<HTMLElement>) => {
    if (busy || !isRealClick(e, trustedOnly)) return;
    fn();
  };

  const show = (job: () => Promise<SkillPreview>, proposalId?: number) =>
    run(async () => {
      const pv = await job();
      if (alive.current) setShown({ pv, ...(proposalId !== undefined ? { proposalId } : {}) });
    });
  const approve = (s: Shown) =>
    run(async () => {
      const view = await actions.approve(s.pv.previewId, s.pv.contentSha256);
      if (!alive.current) return;
      setShown(undefined);
      setNote(`Skill ${showHidden(view.nome)} ${s.pv.kind === 'melhoria' ? 'atualizada' : 'instalada'}.`);
      reload();
    });

  const routinesUsing = (name: string): number => state.routines?.routines.filter((r) => r.actions.some((a) => a.kind === 'run_skill' && a.skill === name)).length ?? 0;

  // ------------------------------------------------------------------ the preview (the same for every origin)
  if (shown) {
    const { pv } = shown;
    const stale = pv.aviso.some((a) => a.includes(STALE_MARK));
    const verb = pv.kind === 'melhoria' ? 'Atualizar' : 'Aprovar e instalar';
    const used = pv.kind === 'melhoria' ? routinesUsing(pv.nome) : 0;
    return (
      <Modal title="Skills" onClose={() => setShown(undefined)} busy={busy} className="jdlg-wide">
        <h3 className="jdlg-subtitle">{`${pv.kind === 'melhoria' ? 'Atualização' : 'Nova skill'}: ${showHidden(pv.nome)}`}</h3>
        <p className="jdlg-hint">
          {`Origem: ${ORIGIN_LABEL[pv.origem]}${pv.fonte ? ` · ${showHidden(pv.fonte.rotulo)}` : ''} · ${pv.arquivos.length} ${pv.arquivos.length === 1 ? 'arquivo' : 'arquivos'} (${kb(pv.bytes)}) · hash ${pv.contentSha256.slice(0, 12)}`}
        </p>
        <p className="jdlg-warning" role="note">
          <span aria-hidden="true">⚠ </span>
          <span>Uma skill é instrução para o agente: leia o texto inteiro abaixo. Ela nunca muda a autonomia, mas o agente a obedece.</span>
        </p>
        {used > 0 && <p className="jdlg-hint">{`usada por ${used} ${used === 1 ? 'rotina' : 'rotinas'} (ela continua pelo nome)`}</p>}
        {pv.aviso.map((a, i) => (
          <p key={i} className="jdlg-warning" role="note">
            {showHidden(a)}
          </p>
        ))}
        {pv.removidoNaNormalizacao.length > 0 && (
          <div className="jdlg-field">
            <span className="jdlg-label">Removido na normalização</span>
            <ul>
              {pv.removidoNaNormalizacao.map((r, i) => (
                <li key={i}>{`removido: ${showHidden(r)}`}</li>
              ))}
            </ul>
          </div>
        )}
        <div className="jdlg-field">
          <span className="jdlg-label">Arquivos</span>
          <ul aria-label="Arquivos da skill">
            {pv.arquivos.map((f) => (
              <li key={f.caminho}>{`${showHidden(f.caminho)} (${kb(f.bytes)})`}</li>
            ))}
          </ul>
        </div>
        {pv.arquivos
          .filter((f) => f.conteudo !== undefined)
          .map((f) => (
            <div className="jdlg-field" key={f.caminho}>
              <span className="jdlg-label">{`Conteúdo completo: ${showHidden(f.caminho)}`}</span>
              <pre className="jsk-text" aria-label={`Conteúdo de ${showHidden(f.caminho)}`}>
                {showHidden(f.conteudo!)}
              </pre>
            </div>
          ))}
        {pv.diff !== null && <DiffView diff={pv.diff} />}
        <div className="jdlg-field">
          <span className="jdlg-label">Conteúdo completo (SKILL.md final)</span>
          <pre className="jsk-text" aria-label="Conteúdo da skill">
            {showHidden(pv.skillMdFinal)}
          </pre>
        </div>
        {stale && <p className="jdlg-error">{STALE_TEXT}</p>}
        <div className="jdlg-buttons">
          {error && (
            <div role="alert" className="jdlg-error jab-error">
              {error}
            </div>
          )}
          <button type="button" className="jdlg-btn primary" disabled={busy || stale} onClick={real(() => approve(shown))}>
            {verb}
          </button>
          <button type="button" className="jdlg-btn ghost" onClick={() => setShown(undefined)} data-autofocus>
            Voltar
          </button>
        </div>
      </Modal>
    );
  }

  // ------------------------------------------------------------------ a skill's text or history
  if (detail) {
    const { d, part } = detail;
    return (
      <Modal title="Skills" onClose={() => setDetail(undefined)} busy={busy} className="jdlg-wide">
        <h3 className="jdlg-subtitle">{`${part === 'skill' ? 'Conteúdo' : 'Histórico'}: ${showHidden(d.view.nome)}`}</h3>
        {error && (
          <div role="alert" className="jdlg-error">
            {error}
          </div>
        )}
        {part === 'skill' ? (
          <>
            <ul aria-label="Arquivos da skill">
              {d.arquivos.map((f) => (
                <li key={f.caminho}>{`${showHidden(f.caminho)} (${kb(f.bytes)})`}</li>
              ))}
            </ul>
            <pre className="jsk-text" aria-label="Conteúdo da skill">
              {showHidden(d.skillMd)}
            </pre>
            {d.arquivos
              .filter((f) => f.conteudo !== undefined)
              .map((f) => (
                <div key={f.caminho}>
                  <span className="jdlg-label">{showHidden(f.caminho)}</span>
                  <pre className="jsk-text" aria-label={`Conteúdo de ${showHidden(f.caminho)}`}>
                    {showHidden(f.conteudo!)}
                  </pre>
                </div>
              ))}
          </>
        ) : d.historico.length === 0 ? (
          <p className="jdlg-empty">Nenhuma versão anterior guardada.</p>
        ) : (
          <ul aria-label="Versões anteriores">
            {d.historico.map((h) => (
              <li key={h.sha12}>
                {`${h.sha12} · ${when(h.em)}${h.sha12 === d.view.versao ? ' (instalada)' : ''} `}
                {h.sha12 !== d.view.versao && (
                  <button
                    type="button"
                    className="jdlg-btn ghost"
                    disabled={busy}
                    aria-label={`Reverter para ${h.sha12}`}
                    onClick={act(() => {
                      setDetail(undefined);
                      show(() => actions.restore(d.view.nome, h.sha12));
                    })}
                  >
                    Reverter…
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
        <div className="jdlg-buttons">
          <button type="button" className="jdlg-btn ghost" onClick={() => setDetail(undefined)} data-autofocus>
            Voltar
          </button>
        </div>
      </Modal>
    );
  }

  const installed = state.skills;
  const names = new Set(installed.map((s) => s.nome));
  const pending = state.skillProposals.filter((p) => p.status === 'pendente');

  const onTabKey = (e: KeyboardEvent) => {
    const at = TABS.indexOf(tab);
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: TABS.length - 1 }[e.key];
    if (to === undefined || busy) return;
    e.preventDefault();
    const next = TABS[(to + TABS.length) % TABS.length]!;
    setTab(next);
    tabEls.current.get(next)?.focus();
  };

  return (
    <Modal title="Skills" onClose={onClose} busy={busy} className="jdlg-wide jdlg-abilities">
      <p className="jdlg-hint">Receitas que o agente segue. Nada é instalado sem você ver e clicar.</p>
      <div role="tablist" aria-label="Skills" className="jdlg-tabs" onKeyDown={onTabKey}>
        {TABS.map((t) => (
          <button
            key={t}
            ref={(el) => void (el ? tabEls.current.set(t, el) : tabEls.current.delete(t))}
            id={`${prefix}tab-${t}`}
            type="button"
            role="tab"
            className="jdlg-tab"
            aria-selected={tab === t}
            aria-controls={`${prefix}panel`}
            tabIndex={tab === t ? 0 : -1}
            onClick={() => setTab(t)}
          >
            {t === 'propostas' && pending.length > 0 ? `${TAB_LABEL[t]} (${pending.length})` : TAB_LABEL[t]}
          </button>
        ))}
      </div>
      <div id={`${prefix}panel`} role="tabpanel" aria-labelledby={`${prefix}tab-${tab}`} className="jab-tabpanel">
      {tab === 'instaladas' && (
        <InstalledTab
          skills={installed}
          projects={state.projects}
          busy={busy}
          confirmRemove={confirmRemove}
          running={running}
          setRunning={setRunning}
          act={act}
          real={real}
          onDetail={(name, part) => run(async () => alive.current && setDetail({ d: await actions.get(name), part }))}
          onFlags={(name, flags) => run(async () => void (await actions.setFlags(name, flags)))}
          onRemove={(name) => {
            if (confirmRemove !== name) return setConfirmRemove(name);
            setConfirmRemove(undefined);
            run(async () => {
              await actions.remove(name);
              if (alive.current) setNote('Skill removida.');
            });
          }}
          onRestoreApproved={(s) => show(() => actions.restore(s.nome, s.versao))}
          onAcceptAltered={(s) =>
            show(async () => {
              const d = await actions.get(s.nome);
              if (!d.alteradaSha12) throw new Error('a cópia alterada não foi encontrada');
              return actions.restore(s.nome, d.alteradaSha12);
            })
          }
          onCheckUpdate={(name) =>
            run(async () => {
              const r = await actions.checkUpdate(name);
              if (!alive.current) return;
              if ('semNovidade' in r) setNote('Sem novidade: a skill já está na versão mais recente da fonte.');
              else setShown({ pv: r });
            })
          }
          onRun={(name, projectRoot, args, versao) =>
            run(async () => {
              const s = await actions.run(name, projectRoot, args, versao);
              if (!alive.current) return;
              setRunning(undefined);
              setNote(`Sessão aberta: ${showHidden(s.title)}.`);
            })
          }
        />
      )}
      {tab === 'propostas' && (
        <ProposalsTab
          proposals={pending}
          skills={installed}
          busy={busy}
          act={act}
          real={real}
          onPreview={(p, draft) => show(() => actions.previewProposal(p.id, draft), p.id)}
          onDismiss={(p) =>
            run(async () => {
              await actions.dismissProposal(p.id);
              reload();
            })
          }
        />
      )}
      {tab === 'fontes' && (
        <SourcesTab
          actions={actions}
          busy={busy}
          alive={alive}
          names={names}
          act={act}
          real={real}
          run={run}
          onPreview={(job) => show(job)}
        />
      )}
      </div>
      <div className="jdlg-buttons">
        {error && (
          <div role="alert" className="jdlg-error jab-error">
            {error}
          </div>
        )}
        {note && (
          <p role="status" className="jdlg-status jab-error">
            {note}
          </p>
        )}
        <button type="button" className="jdlg-btn ghost" onClick={onClose} disabled={busy}>
          Fechar
        </button>
      </div>
    </Modal>
  );
}

type Act = (fn: () => void) => (e: MouseEvent<HTMLElement>) => void;

interface InstalledProps {
  skills: SkillView[];
  projects: UiState['projects'];
  busy: boolean;
  confirmRemove: string | undefined;
  running: string | undefined;
  setRunning(name: string | undefined): void;
  act: Act;
  real: Act;
  onDetail(name: string, part: 'skill' | 'historico'): void;
  onFlags(name: string, flags: { disponivelParaSessoes?: boolean; automatica?: boolean }): void;
  onRemove(name: string): void;
  onRestoreApproved(s: SkillView): void;
  onAcceptAltered(s: SkillView): void;
  onCheckUpdate(name: string): void;
  onRun(name: string, projectRoot: string, args: string | undefined, versao: string): void;
}

function InstalledTab(p: InstalledProps) {
  const [root, setRoot] = useState('');
  const [args, setArgs] = useState('');
  const problem = runArgsProblem(args);
  const blockId = useId();
  if (p.skills.length === 0) return <p className="jdlg-empty">Nenhuma skill instalada ainda. Veja as abas Propostas e Fontes.</p>;
  // a skill that is intact and on for sessions but still cannot run: the reason is the computer's, said once for all
  const blocks = [...new Set(p.skills.filter((s) => s.estado === 'ok' && s.disponivelParaSessoes).flatMap((s) => s.bloqueio ?? []))];
  return (
    <>
      {blocks.map((b) => (
        <p key={b} id={blockId} className="jdlg-warning" role="note">
          {showHidden(b)}
        </p>
      ))}
      <ul className="jr-list" aria-label="Skills instaladas">
        {p.skills.map((s) => {
          const altered = s.estado === 'alterada_fora';
          return (
            <li key={s.nome} className="jdlg-card">
              <b className="jab-name">{showHidden(s.nome)}</b>
              <span className="jab-line jab-clamp" title={showHidden(s.descricao)}>
                {showHidden(s.descricao)}
              </span>
              {altered && (
                <span className="jdlg-error" role="note">
                  {TAMPERED_NOTE}
                </span>
              )}
              <div className="jab-head">
                {!altered && (
                  <label className="jdlg-check">
                    <input type="checkbox" aria-label={`Usar nas sessões: ${s.nome}`} checked={s.disponivelParaSessoes} disabled={p.busy} onClick={p.act(() => p.onFlags(s.nome, { disponivelParaSessoes: !s.disponivelParaSessoes }))} onChange={() => {}} />
                    Usar nas sessões
                  </label>
                )}
                <button type="button" className="jdlg-btn ghost jab-end" disabled={p.busy} aria-label={`Ver: ${s.nome}`} onClick={p.act(() => p.onDetail(s.nome, 'skill'))}>
                  Ver
                </button>
                {altered ? (
                  <>
                    <button type="button" className="jdlg-btn primary" disabled={p.busy} aria-label={`Restaurar a aprovada: ${s.nome}`} onClick={p.act(() => p.onRestoreApproved(s))}>
                      Restaurar a aprovada
                    </button>
                    <button type="button" className="jdlg-btn ghost" disabled={p.busy} aria-label={`Aceitar esta: ${s.nome}`} onClick={p.act(() => p.onAcceptAltered(s))}>
                      Aceitar esta…
                    </button>
                  </>
                ) : (
                  <button type="button" className="jdlg-btn" disabled={p.busy || s.bloqueio !== undefined} aria-label={`Rodar: ${s.nome}`} aria-describedby={s.bloqueio !== undefined && blocks.includes(s.bloqueio) ? blockId : undefined} title={s.bloqueio !== undefined && !s.disponivelParaSessoes ? 'Ligue “Usar nas sessões” para rodar' : undefined} onClick={p.act(() => (p.running === s.nome ? p.setRunning(undefined) : p.setRunning(s.nome)))}>
                    Rodar…
                  </button>
                )}
              </div>
              {p.running === s.nome && s.bloqueio === undefined && (
              <div className="jdlg-field" role="group" aria-label={`Rodar ${s.nome}`}>
                <label className="jdlg-label" htmlFor={`jsk-root-${s.nome}`}>
                  Projeto
                </label>
                <select id={`jsk-root-${s.nome}`} aria-label="Projeto" value={root} onChange={(e) => setRoot(e.target.value)}>
                  <option value="">(escolha o projeto)</option>
                  {p.projects.map((pr) => (
                    <option key={pr.root} value={pr.root}>
                      {pr.name}
                    </option>
                  ))}
                </select>
                <label className="jdlg-label" htmlFor={`jsk-args-${s.nome}`}>
                  Pedido (opcional)
                </label>
                <input id={`jsk-args-${s.nome}`} aria-label="Pedido" value={args} maxLength={SKILL_ARGS_MAX} onChange={(e) => setArgs(e.target.value)} />
                {problem && <span className="jdlg-error">{RUN_ARGS_PROBLEM}</span>}
                <div className="jdlg-buttons">
                  <button type="button" className="jdlg-btn primary" disabled={p.busy || root === '' || problem !== undefined} onClick={p.real(() => p.onRun(s.nome, root, args.trim() === '' ? undefined : args.trim(), s.versao))}>
                    Abrir sessão
                  </button>
                </div>
              </div>
            )}
              <details className="jdlg-more">
                <summary>Detalhes</summary>
                <div className="jdlg-more-body">
                  <span className="jdlg-hint">{`${ORIGIN_LABEL[s.origem]}${s.fonte ? ` · ${showHidden(s.fonte.rotulo)}` : ''} · versão ${s.versao} · ${when(s.instaladaEm)}`}</span>
                  <span className="jdlg-hint">
                    {`${SESSIONS_ONLY_CLAUDE}. Numa sessão aberta pelo Jarbas: `}
                    <span className="jab-code">{`/jarbas-skills:${s.nome}`}</span>
                  </span>
                  {!altered && (
                    <label className="jdlg-check">
                      <input type="checkbox" aria-label={`Usar sem eu pedir: ${s.nome}`} checked={s.automatica} disabled={p.busy} onClick={p.act(() => p.onFlags(s.nome, { automatica: !s.automatica }))} onChange={() => {}} />
                      Usar sem eu pedir
                    </label>
                  )}
                  <div className="jab-head">
                    <button type="button" className="jdlg-btn ghost" disabled={p.busy} aria-label={`Histórico: ${s.nome}`} onClick={p.act(() => p.onDetail(s.nome, 'historico'))}>
                      Histórico
                    </button>
                    {s.fonte?.tipo === 'github' && (
                      <button type="button" className="jdlg-btn ghost" disabled={p.busy} aria-label={`Verificar atualização: ${s.nome}`} onClick={p.act(() => p.onCheckUpdate(s.nome))}>
                        Verificar atualização
                      </button>
                    )}
                    {p.confirmRemove === s.nome ? (
                      <button type="button" className="jdlg-btn danger jab-end" disabled={p.busy} aria-label={`Confirmar: remover ${s.nome}`} onClick={p.real(() => p.onRemove(s.nome))}>
                        Confirmar: remover
                      </button>
                    ) : (
                      <button type="button" className="jdlg-btn danger jab-end" disabled={p.busy} aria-label={`Remover: ${s.nome}`} onClick={p.real(() => p.onRemove(s.nome))}>
                        Remover
                      </button>
                    )}
                  </div>
                </div>
              </details>
            </li>
          );
        })}
      </ul>
    </>
  );
}

interface ProposalsProps {
  proposals: SkillProposal[];
  skills: SkillView[];
  busy: boolean;
  act: Act;
  real: Act;
  onPreview(p: SkillProposal, draft?: { description: string; body: string }): void;
  onDismiss(p: SkillProposal): void;
}

function ProposalsTab({ proposals, skills, busy, act, real, onPreview, onDismiss }: ProposalsProps) {
  const [editing, setEditing] = useState<{ id: number; description: string; body: string } | undefined>();
  if (proposals.length === 0) return <p className="jdlg-empty">Nenhuma proposta pendente. As skills que o Jarbas cria e não instala sozinho aparecem aqui por 30 dias.</p>;
  return (
    <ul className="jr-list" aria-label="Propostas de skill">
      {proposals.map((p) => {
        const installed = skills.find((s) => s.nome === p.name);
        // the daemon marks a proposal as an improvement when it is previewed: a name that is already installed is one from the start
        const improvement = p.kind === 'melhoria' || installed !== undefined;
        const stale = p.kind === 'melhoria' && installed !== undefined && p.baseSha !== null && p.baseSha.slice(0, 12) !== installed.versao;
        const draft = editing?.id === p.id ? editing : undefined;
        return (
          <li key={p.id} className="jdlg-card">
            <div className="jr-head">
              <b>{showHidden(p.name)}</b>
              <span className="jdlg-hint">{`${improvement ? 'melhoria de uma skill instalada' : 'skill nova'} · expira em ${when(p.expiresAt)}`}</span>
              <span>{showHidden(p.description)}</span>
              <span className="jdlg-hint">{`Motivo: ${showHidden(p.reason)}`}</span>
              {p.reflectionId !== null && <span className="jdlg-hint">{`Criada na reflexão #${p.reflectionId}`}</span>}
              {stale && <span className="jdlg-error">{STALE_TEXT}</span>}
            </div>
            {draft && (
              <div className="jdlg-field">
                <label className="jdlg-label" htmlFor={`jsk-desc-${p.id}`}>
                  Descrição
                </label>
                <input id={`jsk-desc-${p.id}`} aria-label="Descrição do rascunho" value={draft.description} maxLength={SKILL_DESCRIPTION_MAX} onChange={(e) => setEditing({ ...draft, description: e.target.value })} />
                <label className="jdlg-label" htmlFor={`jsk-body-${p.id}`}>
                  Texto da skill
                </label>
                <textarea id={`jsk-body-${p.id}`} aria-label="Texto do rascunho" rows={8} value={draft.body} maxLength={SKILL_BODY_MAX} onChange={(e) => setEditing({ ...draft, body: e.target.value })} />
              </div>
            )}
            <div className="jdlg-buttons jr-buttons">
              {draft ? (
                <>
                  <button type="button" className="jdlg-btn" disabled={busy || draft.description.trim() === '' || draft.body.trim() === ''} aria-label={`Ver prévia do rascunho: ${p.name}`} onClick={act(() => onPreview(p, { description: draft.description, body: draft.body }))}>
                    Ver prévia do rascunho
                  </button>
                  <button type="button" className="jdlg-btn ghost" onClick={() => setEditing(undefined)}>
                    Cancelar edição
                  </button>
                </>
              ) : (
                <>
                  <button type="button" className="jdlg-btn" disabled={busy} aria-label={`Ver conteúdo e aprovar: ${p.name}`} onClick={act(() => onPreview(p))}>
                    Ver conteúdo e aprovar
                  </button>
                  <button type="button" className="jdlg-btn ghost" disabled={busy} aria-label={`Editar rascunho: ${p.name}`} onClick={act(() => setEditing({ id: p.id, description: p.description, body: p.body }))}>
                    Editar rascunho
                  </button>
                  <button type="button" className="jdlg-btn danger jab-end" disabled={busy} aria-label={`Descartar: ${p.name}`} onClick={real(() => onDismiss(p))}>
                    Descartar
                  </button>
                </>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

interface SourcesProps {
  actions: SkillActions;
  busy: boolean;
  alive: { current: boolean };
  names: ReadonlySet<string>;
  act: Act;
  real: Act;
  run(job: () => Promise<unknown>): void;
  onPreview(job: () => Promise<SkillPreview>): void;
}

function SourcesTab({ actions, busy, alive, names, act, real, run, onPreview }: SourcesProps) {
  const [sources, setSources] = useState<SkillSourceRecord[]>([]);
  const [link, setLink] = useState('');
  const [linkError, setLinkError] = useState(false);
  const [ref, setRef] = useState('main');
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<{ source: SkillSourceRecord; result: SkillBrowseResult } | undefined>();
  const refresh = useCallback(() => {
    actions.sources().then(
      (s) => alive.current && setSources(s),
      () => {},
    );
  }, [actions, alive]);
  useEffect(refresh, [refresh]);
  const hasHermes = sources.some((s) => s.kind === 'hermes');
  const hasOpenClaw = sources.some((s) => isOpenClawSource(s));
  const addHermes = (
    <button type="button" className="jdlg-btn" disabled={busy || hasHermes} onClick={real(() => run(async () => {
      await actions.addSource({ kind: 'hermes' });
      if (alive.current) refresh();
    }))}>
      Adicionar skills do Hermes (local)
    </button>
  );
  const addOpenClaw = (
    <button type="button" className="jdlg-btn" disabled={busy || hasOpenClaw} onClick={real(() => run(async () => {
      await actions.addSource({ kind: 'github', ...OPENCLAW_SOURCE });
      if (alive.current) refresh();
    }))}>
      Adicionar OpenClaw
    </button>
  );
  const addLink = real(() => {
    // the same shape the daemon checks: refused here with a sentence instead of a code
    const source = SkillSource.safeParse({ kind: 'github', ...parseRepoLink(link), ref: ref.trim() });
    if (!source.success) return setLinkError(true);
    setLinkError(false);
    run(async () => {
      await actions.addSource(source.data);
      if (alive.current) {
        setLink('');
        refresh();
      }
    });
  });
  return (
    <div className="jdlg-form">
      {sources.length === 0 ? (
        <div className="jdlg-empty">
          <span>Escolha de onde buscar skills. Nada é consultado antes de você clicar.</span>
          <div className="jab-head">
            {addHermes}
            {addOpenClaw}
          </div>
        </div>
      ) : (
        <>
          <ul className="jr-list" aria-label="Fontes permitidas">
            {sources.map((s) => (
              <li key={s.id} className="jdlg-card">
                <div className="jab-head">
                  <b className="jab-name">{showHidden(sourceLabel(s))}</b>
                  <button type="button" className="jdlg-btn jab-end" disabled={busy} aria-label={`Procurar em ${sourceLabel(s)}`} onClick={act(() => run(async () => {
                    const result = await actions.browse(s.id, query.trim() === '' ? undefined : query.trim());
                    if (alive.current) setFound({ source: s, result });
                  }))}>
                    Procurar
                  </button>
                  <button type="button" className="jdlg-btn danger" disabled={busy} aria-label={`Remover fonte ${sourceLabel(s)}`} onClick={real(() => run(async () => {
                    await actions.removeSource(s.id);
                    if (alive.current) {
                      if (found?.source.id === s.id) setFound(undefined);
                      refresh();
                    }
                  }))}>
                    Remover fonte
                  </button>
                </div>
              </li>
            ))}
          </ul>
      <div className="jdlg-field">
        <label className="jdlg-label" htmlFor="jsk-query">
          Buscar (vale para o próximo “Procurar”)
        </label>
        <input id="jsk-query" aria-label="Busca" value={query} maxLength={100} onChange={(e) => setQuery(e.target.value)} />
      </div>
      {found && (
        <div className="jdlg-field">
          <span className="jdlg-label">{`Resultados em ${showHidden(sourceLabel(found.source))} (commit ${found.result.commitSha.slice(0, 12)})`}</span>
          {found.result.items.length === 0 ? (
            <p className="jdlg-empty">Nada encontrado.</p>
          ) : (
            <ul className="jr-list" aria-label="Resultados da busca">
              {found.result.items.map((it) => (
                <li key={it.path} className="jdlg-card">
                  <b>{showHidden(it.name)}</b>
                  <span>{showHidden(it.description)}</span>
                  <span className="jdlg-hint">{`${found.source.kind === 'github' ? `${found.source.owner}/${found.source.repo}@${found.result.commitSha.slice(0, 12)}` : 'Hermes'} · ${showHidden(it.path)} · ${kb(it.bytes)}${names.has(it.name) ? ' · já instalada (vira atualização)' : ''}`}</span>
                  <div className="jdlg-buttons jr-buttons">
                    <button type="button" className="jdlg-btn" disabled={busy} aria-label={`Ver e instalar: ${it.name}`} onClick={act(() => onPreview(() => actions.previewFromSource(found.source.id, it.path, found.result.commitSha)))}>
                      Ver e instalar…
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
        </>
      )}
      <fieldset className="jdlg-card jdlg-field" disabled={busy}>
        <label className="jdlg-label" htmlFor="jsk-link">
          Link do repositório no GitHub
        </label>
        <input id="jsk-link" placeholder="github.com/dono/nome" value={link} maxLength={200} onChange={(e) => { setLink(e.target.value); setLinkError(false); }} />
        <details className="jdlg-more">
          <summary>Avançado</summary>
          <div className="jdlg-more-body">
            <label className="jab-field">
              <span className="jdlg-label">Branch, tag ou commit</span>
              <input value={ref} maxLength={100} onChange={(e) => { setRef(e.target.value); setLinkError(false); }} />
            </label>
          </div>
        </details>
        <span className="jdlg-hint">Você confirma numa janela do Windows.</span>
        <div className="jab-head">
          <button type="button" className="jdlg-btn" disabled={busy || link.trim() === '' || ref === ''} onClick={addLink}>
            Adicionar do GitHub
          </button>
          {sources.length > 0 && addHermes}
          {sources.length > 0 && addOpenClaw}
          {linkError && (
            <span role="alert" className="jdlg-error">
              {LINK_PROBLEM}
            </span>
          )}
        </div>
      </fieldset>
    </div>
  );
}
