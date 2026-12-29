import { sanitize, sanitizeBlock } from '@jarbas/client';
import { type SyntheticEvent, useEffect, useState } from 'react';
import type { LocalModelView } from '../../shared/ipc';
import type { LocalModelPrefs } from '../local-model/prefs';
import './settings.css';

export const LOCAL_MODEL_INTRO = 'Um modelo que roda neste computador, sem internet e sem chave. Ele é bem mais fraco que o Claude em tarefas de vários passos: o padrão continua sendo o Claude.';
export const UNFILTERED_WARNING = 'modelos sem filtro respondem sem as recusas do original; os cartões e cliques do Jarbas continuam valendo';
export const NO_MODEL_FITS = 'nenhum modelo cabe nesta máquina';
export const LOADING_MODEL = 'carregando o modelo…, pode levar até 2 minutos';

const TAG_LABEL = { rapido: 'Rápido', equilibrado: 'Equilibrado', qualidade: 'Qualidade', instalado: 'Instalado' } as const;
const WHERE = { gpu: 'na placa junto com a voz', gpu_sem_voz: 'na placa, com a voz na CPU', cpu: 'só na CPU, mais lento' } as const;

const dec = (n: number): string => n.toFixed(1).replace('.', ',');
const gbBytes = (bytes: number): string => `${dec(bytes / 1024 ** 3)} GB`;
const gbMb = (mb: number): string => `${dec(mb / 1024)} GB`;

/** The hardware line: placa, memória de vídeo (livre de total) and RAM. */
export function hardwareLine(hw: NonNullable<LocalModelView['hardware']>): string {
  const gpu = hw.gpu === undefined ? 'Placa de vídeo: não encontrada' : `Placa: ${sanitize(hw.gpu, 80)}`;
  const vram = hw.vramTotalMb !== undefined && hw.vramFreeMb !== undefined ? ` · memória de vídeo: ${gbMb(hw.vramFreeMb)} livres de ${gbMb(hw.vramTotalMb)}` : hw.gpu !== undefined ? ' · memória de vídeo: não informada' : '';
  return `${gpu}${vram} · memória (RAM): ${gbMb(hw.ramTotalMb)}`;
}

/** Follows main's `local_model_state` for a dialog's lifetime. */
export function useLocalModelView(prefs: LocalModelPrefs | undefined): LocalModelView | undefined {
  const [view, setView] = useState<LocalModelView | undefined>(prefs?.getView());
  useEffect(() => {
    if (!prefs) return;
    setView(prefs.getView());
    return prefs.subscribe(() => setView(prefs.getView()));
  }, [prefs]);
  return view;
}

/** A closed-by-default section that opens by itself when `active` becomes true; the user may close it again. */
export function useAutoOpen(active: boolean) {
  const [open, setOpen] = useState(active);
  useEffect(() => {
    if (active) setOpen(true);
  }, [active]);
  return { open, onToggle: (e: SyntheticEvent<HTMLDetailsElement>) => setOpen(e.currentTarget.open) };
}

export interface LocalModelSectionProps {
  prefs: LocalModelPrefs;
  view: LocalModelView | undefined;
}

/**
 * "Modelo local": the machine, up to three recommended models (rápido / equilibrado / qualidade), download with one confirmation click that names
 * the model, its source host and size, and "Usar" (main starts the managed llama.cpp on 127.0.0.1 and makes it the brain). The screen shows what main
 * reports and only ever sends catalog ids and booleans.
 */
export function LocalModelSection({ prefs, view }: LocalModelSectionProps) {
  // the card whose "Baixar" was clicked and now waits for the confirmation click
  const [confirming, setConfirming] = useState<string | undefined>();
  useEffect(() => {
    prefs.refresh();
  }, [prefs]);

  const downloading = view?.download !== undefined;
  const starting = view?.server === 'starting';
  // something is running, downloading or failed here: show it without a click
  const disclosure = useAutoOpen(downloading || (view !== undefined && (view.server !== 'stopped' || view.error !== undefined)));

  return (
    <section aria-label="Modelo local" data-ui="local-model" className="jb-section">
      <details className="jdlg-more" {...disclosure}>
        <summary>Modelo local</summary>
        <div className="jdlg-more-body">
          <p className="jdlg-hint">{LOCAL_MODEL_INTRO}</p>
          {view === undefined || (view.hardware === undefined && view.refreshing) ? (
            <p className="jdlg-hint" data-ui="local-hardware">
              lendo o hardware…
            </p>
          ) : (
            <>
              {view.hardware !== undefined && (
                <p className="jdlg-hint" data-ui="local-hardware">
                  {hardwareLine(view.hardware)}
                </p>
              )}
              {view.cards.length === 0 ? (
                <p className="jdlg-warning" data-ui="local-none">
                  {NO_MODEL_FITS}
                </p>
              ) : (
                <ul className="jlm-cards" aria-label="Modelos recomendados">
                  {view.cards.map((c) => {
                    const dl = view.download?.id === c.id ? view.download : undefined;
                    const pct = dl && dl.totalBytes > 0 ? Math.min(100, Math.floor((dl.receivedBytes / dl.totalBytes) * 100)) : 0;
                    const inUse = view.server === 'ready' && view.brainModelId === c.id && view.modelId === c.id;
                    return (
                      <li key={c.id} className="jlm-card" data-ui="local-card" data-id={c.id} data-tag={c.tag}>
                        <div className="jlm-head">
                          <strong>{TAG_LABEL[c.tag]}</strong>
                          <span>
                            {sanitize(c.label, 80)} · {gbBytes(c.modelBytes)}
                          </span>
                          {c.unfiltered && <span className="jlm-badge">sem filtro</span>}
                        </div>
                        <span className="jdlg-hint">Roda {WHERE[c.fit]}.</span>
                        <span className="jdlg-hint">{sanitize(c.reason, 300)}</span>
                        {dl !== undefined ? (
                          <div className="jlm-actions" data-ui="local-progress">
                            <progress max={Math.max(1, dl.totalBytes)} value={dl.receivedBytes} aria-label="Progresso do download" />
                            <span className="jdlg-hint">
                              Baixando: {pct}% ({gbBytes(dl.receivedBytes)} de {gbBytes(dl.totalBytes)})
                            </span>
                            <button type="button" className="jdlg-btn" onClick={() => prefs.cancel()}>
                              Cancelar
                            </button>
                          </div>
                        ) : c.installed ? (
                          <div className="jlm-actions">
                            {inUse ? (
                              <span className="jdlg-ok" data-ui="local-in-use">
                                Em uso agora.
                              </span>
                            ) : (
                              <button type="button" className="jdlg-btn primary" disabled={starting || downloading} onClick={() => prefs.use(c.id)} data-ui="local-use">
                                Usar
                              </button>
                            )}
                            <button type="button" className="jdlg-btn ghost" disabled={inUse || starting || downloading} onClick={() => prefs.remove(c.id)} data-ui="local-remove">
                              Remover
                            </button>
                            {inUse && <span className="jdlg-hint">Troque de cérebro para poder remover.</span>}
                          </div>
                        ) : confirming === c.id ? (
                          <div className="jlm-actions" data-ui="local-confirm">
                            <span className="jdlg-hint">
                              {sanitize(c.label, 80)} · {c.host} · {gbBytes(c.modelBytes)}
                              {c.runtimeBytes > 0 ? ` + motor llama.cpp · github.com · ${gbBytes(c.runtimeBytes)}` : ''}
                            </span>
                            <button
                              type="button"
                              className="jdlg-btn primary"
                              onClick={() => {
                                setConfirming(undefined);
                                prefs.download(c.id);
                              }}
                              data-ui="local-confirm-download"
                            >
                              Confirmar download
                            </button>
                            <button type="button" className="jdlg-btn ghost" onClick={() => setConfirming(undefined)}>
                              Voltar
                            </button>
                          </div>
                        ) : (
                          <div className="jlm-actions">
                            <button type="button" className="jdlg-btn" disabled={downloading || starting} onClick={() => setConfirming(c.id)} data-ui="local-download">
                              Baixar
                            </button>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )}
          {starting && (
            <p className="jdlg-hint" role="status" data-ui="local-starting">
              {LOADING_MODEL}
            </p>
          )}
          {view?.server === 'failed' && (
            <div className="jlm-failed" role="alert" data-ui="local-failed">
              <p className="jdlg-error">O modelo local não iniciou.</p>
              {view.serverDetail !== undefined && <pre className="jlm-detail">{sanitizeBlock(view.serverDetail).slice(0, 1200)}</pre>}
              {view.modelId !== undefined && (
                <button type="button" className="jdlg-btn" disabled={downloading} onClick={() => prefs.use(view.modelId!)} data-ui="local-retry">
                  tentar de novo
                </button>
              )}
            </div>
          )}
          {view?.error !== undefined && (
            <p className="jdlg-error" role="alert" data-ui="local-error">
              {sanitize(view.error, 300)}
            </p>
          )}
          {view !== undefined && (
            <div className="jdlg-field">
              <label className="jdlg-check">
                <input type="checkbox" checked={view.includeUnfiltered} onChange={(e) => prefs.setUnfiltered(e.target.checked)} data-ui="local-unfiltered" /> mostrar modelos sem filtro
              </label>
              <span className="jdlg-hint" data-ui="local-unfiltered-warning">
                {UNFILTERED_WARNING}
              </span>
            </div>
          )}
        </div>
      </details>
    </section>
  );
}
