import { sanitize } from '@jarbas/client';
import { BrainModel, type ReflectionKind, type ReflectionRecord, type ReflectionStatus, type VaultSettings } from '@jarbas/protocol';
import { type MouseEvent, useCallback, useEffect, useId, useRef, useState } from 'react';
import { isRealClick } from '../real-click';
import { errMsg } from '../rpc';
import type { UiAction, UiState } from '../state/types';
import type { VaultActions } from '../vault/actions';
import { Modal } from './Modal';
import './mind.css';

export const REFLECTION_NOTE =
  'Depois de uma tarefa concluída, uma sessão encerrada ou uma rotina, o Jarbas manda um trecho de até 16 KB ao seu Claude e guarda uma nota curta em Jarbas/reflexoes. Tem limite por dia. As memórias passam pela mesma conferência; uma skill que o Jarbas cria sozinho aparece com “Desfazer”.';
const MODEL_LABEL: Record<string, string> = { haiku: 'Haiku (mais barato)', sonnet: 'Sonnet', opus: 'Opus', default: 'o padrão da sua conta' };

/** Session status as the user reads it (the wire values are English). */
const SESSION_STATUS_PT: Record<string, string> = { running: 'rodando', stopped: 'parada', done: 'concluída', error: 'com erro', stalled: 'travada', starting: 'abrindo', idle: 'parada', waiting: 'esperando você' };

export const KIND_LABEL: Record<ReflectionKind, string> = {
  tarefa_concluida: 'Tarefa concluída',
  sessao_encerrada: 'Sessão encerrada',
  rotina_rodada: 'Rotina',
  manual: 'Pedida por você',
};
export const STATUS_LABEL: Record<ReflectionStatus, string> = {
  pendente: 'em andamento',
  ok: 'pronta',
  ignorada: 'ignorada',
  invalida: 'resposta inválida',
  falhou: 'falhou',
  adiada_por_limite: 'adiada pelo limite',
  indisponivel: 'indisponível',
};
/** The fixed wording of a record's reason code (the codes are the daemon's own; anything else is shown as a code, never as a text). */
export const CODE_TEXT: Record<string, string> = {
  entrada_curta: 'havia pouco conteúdo para refletir',
  sem_claude: 'o Claude não está disponível nesta máquina',
  em_andamento: 'já havia outra reflexão em andamento',
  intervalo: 'menos de 5 minutos desde a reflexão anterior',
  limite_diario: 'o limite de reflexões do dia foi atingido',
  limite_caracteres: 'o limite de texto enviado no dia foi atingido',
  chamada: 'a chamada ao Claude falhou (não é repetida sozinha)',
  invalida: 'a resposta veio fora do formato e foi descartada',
  interrompida: 'o Jarbas foi fechado no meio da reflexão',
  sem_vault: 'nenhum vault escolhido: a nota não foi gravada',
  nota_falhou: 'a nota não pôde ser gravada',
  plano_falhou: 'a nota do plano não pôde ser gravada',
};
const codeText = (code: string): string => CODE_TEXT[code] ?? (code.startsWith('skill_') ? 'o rascunho de skill não foi guardado' : `código ${sanitize(code, 40)}`);
const day = (ts: number): string => new Date(ts).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

export interface ReflectionsDialogProps {
  state: Pick<UiState, 'reflections' | 'skillProposals' | 'tasks' | 'sessions' | 'vaultSettings'>;
  actions: VaultActions;
  dispatch(a: UiAction): void;
  onClose(): void;
  /** Only browser-generated (trusted) clicks act; tests turn it off. */
  trustedOnly?: boolean;
}

/**
 * Menu → Mente → Memória (aba Reflexões). Every text a model wrote (title, summary, the skill draft) is React text from the sanitized
 * store: no Markdown, no link, nothing activated. Nothing here approves a memory or installs a skill.
 */
export function ReflectionsDialog({ state, actions, dispatch, onClose, trustedOnly = true }: ReflectionsDialogProps) {
  const [selected, setSelected] = useState<number | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [settingsError, setSettingsError] = useState<string | undefined>();
  /** "Refletir agora": the wait while it runs, then how it ended. */
  const [progress, setProgress] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  const detail = useRef<HTMLElement>(null);
  const minId = useId();
  const maxId = useId();
  const modelId = useId();
  const [taskId, setTaskId] = useState('');
  const [sessionId, setSessionId] = useState('');
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const load = useCallback(() => {
    actions.reflections().then(
      (r) => alive.current && dispatch({ type: 'ui:reflections_loaded', records: r }),
      (e: unknown) => alive.current && setError(errMsg(e)),
    );
    actions.skillProposals().then(
      (p) => alive.current && dispatch({ type: 'ui:skill_proposals_loaded', proposals: p }),
      () => {},
    );
  }, [actions, dispatch]);
  useEffect(load, [load]);
  const settings = state.vaultSettings;
  useEffect(() => {
    if (settings) return;
    actions.settings().then(
      (v) => alive.current && dispatch({ type: 'ui:vault_settings_loaded', settings: v }),
      (e: unknown) => alive.current && setSettingsError(errMsg(e)),
    );
  }, [actions, dispatch, settings]);
  const reflexao = (patch: Partial<VaultSettings['reflexao']>) => {
    setSaving(true);
    setSettingsError(undefined);
    actions.set({ reflexao: patch }).then(
      (v) => {
        if (!alive.current) return;
        setSaving(false);
        dispatch({ type: 'ui:vault_settings_loaded', settings: v });
      },
      (e: unknown) => {
        if (!alive.current) return;
        setSaving(false);
        setSettingsError(errMsg(e));
      },
    );
  };
  const num = (raw: string, min: number, max: number): number | undefined => {
    const n = Number(raw);
    return Number.isInteger(n) && n >= min && n <= max ? n : undefined;
  };

  const run = (job: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    job().then(
      () => alive.current && setBusy(false),
      (e: unknown) => {
        if (!alive.current) return;
        setBusy(false);
        setError(errMsg(e));
      },
    );
  };
  const click = (fn: () => void) => (e: MouseEvent<HTMLButtonElement>) => {
    if (busy || !isRealClick(e, trustedOnly)) return;
    fn();
  };
  const reflect = (source: Parameters<VaultActions['reflectNow']>[0]) => {
    setProgress('Refletindo… pode levar até 90 s.');
    run(async () => {
      try {
        const rec = await actions.reflectNow(source);
        if (!alive.current) return;
        setSelected(rec.id);
        setProgress(rec.status === 'ok' ? 'Reflexão pronta.' : `Reflexão ${STATUS_LABEL[rec.status]}${rec.code ? `: ${codeText(rec.code)}` : ''}.`);
        load();
      } catch (e) {
        if (alive.current) setProgress(undefined);
        throw e;
      }
    });
  };
  const makeTask = (id: number) =>
    run(async () => {
      await actions.createTaskFromReflection(id);
      load();
    });
  const records = state.reflections;
  const current: ReflectionRecord | undefined = records.find((r) => r.id === selected) ?? undefined;
  const ligada = settings?.reflexao.ligada;
  const off = ligada === false;
  const proposals = state.skillProposals.length;
  // the chosen record may sit below the fold
  useEffect(() => detail.current?.scrollIntoView?.({ block: 'nearest' }), [current?.id]);
  // warnings shown for the newest record of each kind of skip (so the list explains itself)
  const newestSkip = records.find((r) => r.status === 'adiada_por_limite' || r.status === 'indisponivel');
  const tasks = state.tasks.filter((t) => t.archivedAt === null).slice(0, 100);
  const sessions = Object.values(state.sessions).filter((s) => s.role === 'worker').slice(0, 100);

  return (
    <Modal title="Reflexões" onClose={onClose} busy={busy} className="jdlg-wide">
      {settings && (
        <section aria-label="Reflexão automática" className="jdlg-card">
          <label className="jdlg-check">
            <input type="checkbox" role="switch" checked={settings.reflexao.ligada} disabled={saving} onChange={(e) => reflexao({ ligada: e.target.checked })} />
            <span>Refletir depois de um trabalho terminado</span>
          </label>
          <span className="mind-note">O Jarbas anota o que aprendeu com cada trabalho, enviando um trecho ao seu Claude.</span>
          <details className="mind-details">
            <summary>Avançado</summary>
            <div className="jdlg-form">
              <p className="mind-note">{REFLECTION_NOTE}</p>
              <div className="mind-row">
                <label htmlFor={minId}>Minutos mínimos de uma sessão</label>
                <input id={minId} type="number" min={1} max={120} value={settings.reflexao.minMinutos} disabled={saving || off} onChange={(e) => { const n = num(e.target.value, 1, 120); if (n !== undefined) reflexao({ minMinutos: n }); }} />
              </div>
              <div className="mind-row">
                <label htmlFor={maxId}>Máximo de reflexões por dia</label>
                <input id={maxId} type="number" min={1} max={20} value={settings.reflexao.maxPorDia} disabled={saving || off} onChange={(e) => { const n = num(e.target.value, 1, 20); if (n !== undefined) reflexao({ maxPorDia: n }); }} />
              </div>
              <div className="mind-row">
                <label htmlFor={modelId}>Modelo</label>
                <select id={modelId} value={settings.reflexao.modelo} disabled={saving || off} onChange={(e) => { const m = BrainModel.safeParse(e.target.value); if (m.success) reflexao({ modelo: m.data }); }}>
                  {!BrainModel.options.includes(settings.reflexao.modelo as never) && <option value={settings.reflexao.modelo}>{sanitize(settings.reflexao.modelo, 40)}</option>}
                  {BrainModel.options.map((m) => (
                    <option key={m} value={m}>
                      {MODEL_LABEL[m] ?? m}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </details>
        </section>
      )}
      {settingsError && (
        <p className="jdlg-error" role="alert">
          {sanitize(settingsError, 300)}
        </p>
      )}
      {newestSkip && (
        <p className="jdlg-warning" role="note">
          <span aria-hidden="true">⚠ </span>
          <span>
            Última reflexão {STATUS_LABEL[newestSkip.status]}: {newestSkip.code ? codeText(newestSkip.code) : 'sem motivo registrado'}.
          </span>
        </p>
      )}
      <div className="jdlg-field">
        <span className="jdlg-label">Refletir agora</span>
        <div className="jdlg-row">
          <select aria-label="Tarefa" value={taskId} disabled={busy || off} onChange={(e) => setTaskId(e.target.value)}>
            <option value="">escolha uma tarefa…</option>
            {tasks.map((t) => (
              <option key={t.id} value={t.id}>
                T{t.id} · {sanitize(t.title, 80)}
              </option>
            ))}
          </select>
          <button type="button" className="jdlg-btn" disabled={busy || off || taskId === ''} onClick={click(() => reflect({ kind: 'task', id: Number(taskId) }))}>
            Refletir sobre a tarefa
          </button>
        </div>
        <div className="jdlg-row">
          <select aria-label="Sessão" value={sessionId} disabled={busy || off} onChange={(e) => setSessionId(e.target.value)}>
            <option value="">escolha uma sessão…</option>
            {sessions.map((s) => (
              <option key={s.id} value={s.id}>
                {sanitize(s.title, 80)} ({SESSION_STATUS_PT[s.status] ?? s.status})
              </option>
            ))}
          </select>
          <button type="button" className="jdlg-btn" disabled={busy || off || sessionId === ''} onClick={click(() => reflect({ kind: 'session', id: sessionId }))}>
            Refletir sobre a sessão
          </button>
        </div>
        <span className="mind-note">{off ? 'Ligue a reflexão acima para pedir uma agora.' : 'Envia um trecho (até 16 KB) ao seu Claude. Conta no limite diário.'}</span>
        <p className="mind-note" role="status">
          {progress}
        </p>
        {error && (
          <p className="jdlg-error" role="alert">
            {sanitize(error, 300)}
          </p>
        )}
      </div>

      {records.length === 0 ? (
        <p className="jdlg-empty">Nenhuma reflexão ainda. Elas aparecem sozinhas depois de um trabalho terminado, ou peça uma acima.</p>
      ) : (
        <ul aria-label="Reflexões" className="mind-list">
          {records.map((r) => (
            <li key={r.id}>
              <button type="button" className={`jdlg-btn${r.id === current?.id ? '' : ' ghost'}`} aria-pressed={r.id === current?.id} onClick={() => setSelected(r.id)}>
                {day(r.createdAt)} · {KIND_LABEL[r.kind]} · {STATUS_LABEL[r.status]} · {r.title ?? 'sem título'}
              </button>
            </li>
          ))}
        </ul>
      )}

      {current && (
        <section ref={detail} aria-label="Detalhe da reflexão" className="jdlg-card">
          <span className="jdlg-label">{current.title ?? 'Reflexão sem título'}</span>
          <span className="jdlg-hint">
            {KIND_LABEL[current.kind]} · {STATUS_LABEL[current.status]}
          </span>
          {current.code && <span className="jdlg-hint">Motivo: {codeText(current.code)}.</span>}
          {current.summary && <p>{current.summary}</p>}
          <details className="mind-details">
            <summary>Detalhes</summary>
            <span className="mind-note">
              {current.inChars} caracteres enviados, {current.outChars} recebidos
            </span>
            {current.notePath && <div className="jdlg-path">Nota: {current.notePath}</div>}
          </details>
          {current.madeMemories > 0 && (
            <div className="jdlg-row">
              <span>
                {current.madeMemories} memória{current.madeMemories > 1 ? 's' : ''} sugerida{current.madeMemories > 1 ? 's' : ''}: aguardam a sua decisão em Propostas.
              </span>
              <button type="button" className="jdlg-btn ghost" onClick={() => dispatch({ type: 'ui:open_dialog', kind: 'memories' })}>
                Abrir Memórias
              </button>
            </div>
          )}
          {current.madePlan && (
            <div className="jdlg-row">
              <span>O plano está numa nota em Jarbas/outputs.</span>
              <button type="button" className="jdlg-btn" disabled={busy} onClick={click(() => makeTask(current.id))}>
                Criar tarefa a partir do plano
              </button>
            </div>
          )}
        </section>
      )}

      {proposals > 0 && (
        <section aria-label="Propostas de skill" className="mind-row">
          <span>{proposals === 1 ? '1 proposta de skill' : `${proposals} propostas de skill`}</span>
          <button type="button" className="jdlg-btn" disabled={busy} onClick={() => dispatch({ type: 'ui:open_dialog', kind: 'skills' })}>
            Abrir Skills
          </button>
        </section>
      )}

      <div className="jdlg-buttons">
        <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={onClose}>
          Fechar
        </button>
      </div>
    </Modal>
  );
}
