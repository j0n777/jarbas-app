import { sanitize } from '@jarbas/client';
import {
  KokoroVoice,
  PiperVoice,
  SpeechEngine,
  type VoiceDownloadErrorCode,
  type VoiceItemState,
  type VoiceNotice,
  type VoiceItemStatus,
  type VoicePhase,
  type VoiceSettings,
  VoiceState,
  WhisperModel,
} from '@jarbas/protocol';
import { type KeyboardEvent, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import type { Appearance } from '../appearance/appearance';
import type { Effects3D } from '../../shared/ipc';
import type { VisionState } from '../../shared/vision-ipc';
import { errMsg } from '../rpc';
import type { VoiceActions } from '../voice/actions';
import { VisionSection, cameraTabRequested, clearCameraTabRequest } from '../voice/VisionSection';
import { VoiceShape } from '../voice/VoiceShape';
import { KOKORO_VOICE_LABEL, MIC_LABEL, PIPER_VOICE_LABEL, SPEECH_ENGINE_LABEL, ITEM_CHECKING_LABEL, VOICE_CHECKING_LABEL, VOICE_ERROR_LABEL, VOICE_NOTICE_LABEL, VOICE_UNAVAILABLE_LABEL } from '../voice/model';
import { MODEL_KIND_LABEL } from '../voice/setup-model';
import { Modal } from './Modal';
import './voice-tabs.css';

export const PHASE_LABEL: Record<VoicePhase, string> = {
  off: 'desligada',
  sleeping: 'aguardando “Jarbas” ou duas palmas',
  listening: 'ouvindo',
  thinking: 'pensando',
  speaking: 'falando',
  error: 'erro',
};
export const ITEM_STATE_LABEL: Record<VoiceItemStatus, string> = {
  ready: 'pronto',
  missing: 'faltando',
  downloading: 'baixando',
  error: 'erro (baixe de novo)',
  unavailable: 'indisponível nesta plataforma',
};
/** One honest line each (measured 30/12/2026, see docs/wiki/voz.md). */
export const STT_FAST_HINT = 'Só o processador: resposta em 0,1 a 0,3 s e uns 300 MB de memória. Erra mais com ruído, em fala longa e ao conferir a palavra “Jarbas”.';
export const STT_WHISPER_HINT = 'Com o modelo medium numa placa NVIDIA: cerca de 0,4 s e 2 GB de memória de vídeo. Erra menos, mas pode inventar texto no silêncio.';
const MODEL_LABEL: Record<WhisperModel, string> = { base: 'base (rápido)', small: 'small (padrão)', medium: 'medium (mais preciso, mais lento)' };
const ENGINE_ERROR_LABEL: Record<'whisper' | 'piper' | 'kokoro' | 'wake', string> = {
  whisper: 'os arquivos de transcrição não conferem com a tabela: baixe de novo',
  piper: 'o motor de fala parou',
  kokoro: 'o Kokoro falhou; o Piper está falando no lugar (use “Reiniciar motores”, em Geral → Avançado)',
  wake: 'o modelo da palavra falhou',
};

/** The same copy as the island's indicator and the `engine_missing` notice (one string, final fix wave M5). */
export const UNAVAILABLE_LABEL = VOICE_UNAVAILABLE_LABEL;
export const PRIVACY_TEXT =
  'Privacidade: o áudio fica só em memória, nada é gravado em disco (exceto os clipes que você mesmo grava em “Configurar…”, em ~/jarbas-wakeword-recordings, apagáveis lá) e nada sai desta máquina. Só o que você diz depois de “Jarbas” ou das duas palmas é transcrito.';

/** A failed download as main reports it: the downloader's code on the item (`items[].error`), mapped to a fixed label. */
const DOWNLOAD_ERROR_LABEL: Record<VoiceDownloadErrorCode, string> = {
  scheme: 'endereço sem https (recusado)',
  host: 'servidor fora da tabela de motores (recusado)',
  redirects: 'redirecionamentos demais; tente de novo',
  status: 'o servidor recusou o download; tente de novo',
  size: 'tamanho diferente do esperado; baixe de novo',
  hash: 'o arquivo baixado não conferiu com o SHA-256 fixado; baixe de novo',
  unverified: 'indisponível nesta plataforma',
  io: 'erro ao gravar o arquivo; tente de novo',
};
/** phase `error` with no code, engine error or download failure to name. */
const GENERIC_ERROR = 'falha na voz';
const FAST_ENGINE_ERROR = 'O reconhecimento rápido falhou. Baixe-o de novo ou escolha Preciso.';
/** main's notices (codes) that are problems: shown in the alert; the CPU fallback is a hint; missing engines have their own line. */
const PROBLEM_NOTICES: ReadonlySet<VoiceNotice> = new Set(['device_lost', 'device_gave_up', 'mic_denied', 'audio_failed', 'wake_user_invalid']);

type SliderKey = 'wakeSensitivity' | 'clapSensitivity';
/**
 * The word's sensitivity starts at 0,5: below it the threshold stays the measured one (wakeThreshold), so the lower
 * half of the slider did nothing. The mapping itself is unchanged.
 */
const SLIDER_MIN: Readonly<Record<SliderKey, number>> = { wakeSensitivity: 0.5, clapSensitivity: 0 };
export const WAKE_SENSITIVITY_HINT = 'Mais sensível ouve melhor, mas pode disparar sozinho.';
export const PRIVACY_SHORT = 'Nenhum áudio sai deste computador. Por voz o Jarbas nunca libera um pedido destrutivo nem muda a autonomia.';

const TABS = [
  { id: 'geral', label: 'Geral' },
  { id: 'chamar', label: 'Chamar' },
  { id: 'som', label: 'Som' },
  { id: 'camera', label: 'Câmera' },
  { id: 'tela', label: 'Tela e app' },
] as const;
type TabId = (typeof TABS)[number]['id'];

/** A voice_set that main never answers (identical states are not re-sent) stops holding the dialog after this. */
const SETTLE_MS = 4_000;

/** 8 194 445 → "8,2 MB"; 1 533 763 059 → "1,53 GB"; 4 855 → "4,9 kB". */
export function formatBytes(n: number): string {
  const fmt = (v: number, digits: number) => v.toFixed(digits).replace('.', ',');
  if (n >= 1e9) return `${fmt(n / 1e9, 2)} GB`;
  if (n >= 1e6) return `${fmt(n / 1e6, 1)} MB`;
  return `${fmt(n / 1e3, 1)} kB`;
}

/** Every error the dialog shows, as fixed labels of codes (main's free `detail` text is never read). */
function errorLabels(v: VoiceState): string[] {
  const out: string[] = [];
  if (v.lastError) out.push(VOICE_ERROR_LABEL[v.lastError]);
  if (v.notice && PROBLEM_NOTICES.has(v.notice)) out.push(VOICE_NOTICE_LABEL[v.notice]);
  for (const engine of ['whisper', 'piper', 'kokoro', 'wake'] as const)
    if (v.engines[engine] === 'error') out.push(engine === 'whisper' && v.settings.sttEngine === 'tinyasr' ? FAST_ENGINE_ERROR : ENGINE_ERROR_LABEL[engine]);
  for (const item of v.items) if (item.error) out.push(`${item.label}: ${DOWNLOAD_ERROR_LABEL[item.error]}`);
  if (out.length === 0 && v.phase === 'error') out.push(GENERIC_ERROR);
  return out;
}

const itemStateText = (i: VoiceItemState, checking: boolean): string =>
  checking ? ITEM_CHECKING_LABEL : i.state === 'downloading' ? `baixando ${Math.round((i.progress ?? 0) * 100)}%` : ITEM_STATE_LABEL[i.state];

export interface VoiceDialogProps {
  voice: VoiceState | undefined;
  actions: VoiceActions;
  onClose(): void;
  /** Plan 3B.1: opens the voice assistant ("Configurar…"; the assistant tells main itself); absent → the button is disabled. */
  onOpenSetup?(): void;
  /** Plan 3R: opens the "Rotinas" dialog; absent → the button is disabled. */
  onOpenRoutines?(): void;
  /** Plan 3E: "Modo de uso" (canvas / sistema) in the footer; absent → no radios. */
  appearance?: Appearance;
  /** Camera vision as main reports it; the "Visão (câmera)" section shows only when the actions can switch it. */
  vision?: VisionState | undefined;
}

/** The saved mode only (main saves, audits and swaps the windows; a refusal sends the saved value back). */
function ModeSelect({ appearance, disabled }: { appearance: Appearance; disabled: boolean }) {
  const { mode, closeToTray, pcEngine, effects3d, islandOnMinimize } = useSyncExternalStore(appearance.subscribe, appearance.getState);
  const effectsId = useId();
  return (
    <fieldset className="jdlg-field" disabled={disabled}>
      <legend>Modo de uso</legend>
      <label className="jdlg-check">
        <input type="radio" name="jarbas-mode" value="canvas" checked={mode === 'canvas'} onChange={() => appearance.setMode('canvas')} />
        Modo canvas (uma janela com as sessões)
      </label>
      <label className="jdlg-check">
        <input type="radio" name="jarbas-mode" value="system" checked={mode === 'system'} onChange={() => appearance.setMode('system')} />
        Modo sistema (dock no topo, aura e uma janela por sessão)
      </label>
      <label className="jdlg-check">
        <input type="checkbox" checked={closeToTray} onChange={(e) => appearance.setCloseToTray(e.target.checked)} />
        Fechar a janela mantém o Jarbas rodando
      </label>
      <label className="jdlg-check">
        <input type="checkbox" checked={islandOnMinimize} onChange={(e) => appearance.setIslandOnMinimize(e.target.checked)} />
        Minimizar recolhe para a ilha
      </label>
      <label className="jdlg-check" htmlFor={effectsId}>
        Efeitos 3D
        <select id={effectsId} value={effects3d} onChange={(e) => appearance.setEffects3d(e.target.value as Effects3D)}>
          <option value="ligado">Ligado</option>
          <option value="leve">Leve</option>
          <option value="desligado">Desligado</option>
        </select>
      </label>
      <p className="jdlg-hint">O núcleo do Jarbas em 3D. Leve usa menos da placa de vídeo; Desligado volta ao desenho simples. Com "reduzir movimento" no Windows, Ligado vira Leve.</p>
      <details className="jdlg-more">
        <summary>Avançado</summary>
        <div className="jdlg-more-body">
          <label className="jdlg-check">
            <input type="checkbox" checked={pcEngine === 'windows-mcp'} onChange={(e) => appearance.setPcEngine(e.target.checked ? 'windows-mcp' : 'jarbas')} />
            Motor experimental (Windows-MCP)
          </label>
          <p className="jdlg-hint">Controla o computador pelo Windows-MCP em vez do motor do Jarbas, com as mesmas travas. Precisa de uv e Python 3.14 e baixa o pacote no primeiro uso. Desligado por padrão.</p>
        </div>
      </details>
    </fieldset>
  );
}

/**
 * Voz (spec §2/§6). Every control sends one voice_set with only the changed key and shows what voice_state says
 * (never an optimistic value); while it is in flight the dialog is busy. Downloads only on a "Baixar" click, one item
 * at a time. Nothing here touches autonomy, projects, rules, pairing or memory.
 */
export function VoiceDialog({ voice: raw, actions, onClose, onOpenSetup, onOpenRoutines, appearance, vision }: VoiceDialogProps) {
  const ids = { wake: useId(), stt: useId(), sttFast: useId(), sttExact: useId(), wakeHint: useId(), claps: useId(), input: useId(), output: useId(), model: useId(), modelHint: useId(), voice: useId(), speech: useId(), kokoroVoice: useId(), kokoroHint: useId(), tabs: useId() };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [requested, setRequested] = useState<ReadonlySet<string>>(() => new Set());
  const [privacy, setPrivacy] = useState(false);
  /** A slider being dragged / stepped: shown locally, sent once on release (pointer up, key up, blur). */
  const [draft, setDraft] = useState<{ key: SliderKey; v: number } | undefined>();
  const settle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** The control that sent the change: it gets the focus back when the dialog is free again. */
  const returnFocus = useRef<Element | null>(null);
  const [tab, setTab] = useState<TabId>(() => (cameraTabRequested() ? 'camera' : 'geral'));
  useEffect(() => clearCameraTabRequest(), []);
  const tabButtons = useRef(new Map<TabId, HTMLButtonElement>());
  // Avançado of Geral (the engine table) opens by itself while something downloads or has failed
  const attention = Array.isArray(raw?.items) && raw.items.some((i) => i.state === 'downloading' || i.state === 'error' || i.error !== undefined);
  const [advanced, setAdvanced] = useState(false);
  useEffect(() => {
    if (attention) setAdvanced(true);
  }, [attention]);

  const release = () => {
    clearTimeout(settle.current);
    setBusy(false);
    setRequested(new Set());
  };
  // A new voice_state is main's answer: the dialog shows it and is free again; the "Baixar" clicks are settled by it.
  // A slider's draft is NOT dropped here (progress pushes arrive every 250 ms mid-drag): only its release ends it.
  useEffect(() => {
    release();
  }, [raw]);
  useEffect(() => () => clearTimeout(settle.current), []);
  useEffect(() => {
    if (busy) return;
    const el = returnFocus.current;
    returnFocus.current = null;
    if (!(el instanceof HTMLElement) || !el.isConnected || el.matches(':disabled')) return;
    // only when the focus fell out of a control (to <body> or the dialog's own panel): never steal it from one
    const active = document.activeElement;
    if (active === null || active === document.body || active === el.closest('[role="dialog"]')) el.focus();
  }, [busy]);
  const startSettle = () => {
    clearTimeout(settle.current);
    settle.current = setTimeout(release, SETTLE_MS);
  };

  const parsed = VoiceState.safeParse(raw);
  if (!parsed.success) {
    return (
      <Modal title="Voz" onClose={onClose}>
        <p className="jdlg-empty">Voz indisponível: o estado da voz ainda não chegou.</p>
        <div className="jdlg-buttons">
          <button type="button" className="jdlg-btn ghost" onClick={onClose} data-autofocus>
            Fechar
          </button>
        </div>
      </Modal>
    );
  }
  const voice = parsed.data;
  const s = voice.settings;

  const send = (patch: Parameters<VoiceActions['set']>[0]) => {
    if (busy) return;
    setError(undefined);
    returnFocus.current = document.activeElement;
    setBusy(true);
    startSettle();
    const fail = (e: unknown) => {
      clearTimeout(settle.current);
      setBusy(false);
      setError(sanitize(errMsg(e, 1_000), 300));
    };
    try {
      const r: unknown = actions.set(patch);
      if (r && typeof (r as PromiseLike<unknown>).then === 'function') (r as PromiseLike<unknown>).then(undefined, fail);
    } catch (e) {
      fail(e);
    }
  };
  const set = (settings: Partial<VoiceSettings>) => send({ settings });
  const sliderValue = (key: SliderKey) => Math.max(SLIDER_MIN[key], draft?.key === key ? draft.v : s[key]);
  /** Release of a slider: one voice_set with its last value (only if it changed), then the state shows it. */
  const commitSlider = (key: SliderKey) => {
    if (draft?.key !== key) return;
    setDraft(undefined);
    if (draft.v !== s[key]) set({ [key]: draft.v });
  };
  const slider = (key: SliderKey, id: string, disabled: boolean, describedBy?: string) => (
    <input
      id={id}
      type="range"
      min={SLIDER_MIN[key]}
      max={1}
      step={0.05}
      value={sliderValue(key)}
      disabled={busy || disabled}
      aria-describedby={describedBy}
      onChange={(e) => {
        const v = Number(e.target.value);
        if (Number.isFinite(v) && v >= SLIDER_MIN[key] && v <= 1) setDraft({ key, v });
      }}
      onPointerUp={() => commitSlider(key)}
      onPointerCancel={() => commitSlider(key)}
      onLostPointerCapture={() => commitSlider(key)}
      onKeyUp={() => commitSlider(key)}
      onBlur={() => commitSlider(key)}
    />
  );
  const setDevice = (key: 'inputDeviceId' | 'outputDeviceId', list: readonly { id: string }[], value: string) => {
    if (value === '') return set({ [key]: null });
    if (list.some((d) => d.id === value)) set({ [key]: value });
  };
  const download = (item: VoiceItemState) => {
    if (busy || checking || requested.has(item.id) || (item.state !== 'missing' && item.state !== 'error')) return;
    setRequested((r) => new Set([...r, item.id]));
    // a click main ignored (no new state) does not keep the button disabled
    startSettle();
    try {
      actions.download(item.id);
    } catch (e) {
      setError(sanitize(errMsg(e, 1_000), 300));
    }
  };
  /** Plan 3B.1 §3: one voice_setup (the wake model), held like a voice_set until main answers. */
  const sendSetup = (action: 'use_default_model' | 'use_user_model') => {
    if (busy || !actions.setup) return;
    setError(undefined);
    returnFocus.current = document.activeElement;
    setBusy(true);
    startSettle();
    try {
      actions.setup({ action });
    } catch (e) {
      clearTimeout(settle.current);
      setBusy(false);
      setError(sanitize(errMsg(e, 1_000), 300));
    }
  };

  const speech = s.speech ?? 'piper';
  const kokoroSelected = speech === 'kokoro';
  const kokoroReady = voice.engines.kokoro === 'ready';
  const fast = s.sttEngine === 'tinyasr';
  const fastItems = voice.items.filter((i) => i.engine === 'tinyasr' && i.state !== 'unavailable');
  const fastReady = fastItems.length > 0 && fastItems.every((i) => i.state === 'ready');
  const fastMissing = fastItems.filter((i) => i.state === 'missing' || i.state === 'error');
  const wakeAvailable = voice.engines.wake === 'ready';
  // main is still checking the files at start: nothing is missing yet (no "faltando", no "Baixar")
  const checking = voice.checking === true;
  const unavailable = !checking && voice.engines.whisper !== 'ready' && voice.engines.whisper !== 'error';
  const errors = errorLabels(voice);
  if (error) errors.push(error);
  const hint = voice.notice === 'cpu_fallback' ? VOICE_NOTICE_LABEL.cpu_fallback : undefined;

  const visibleTabs = TABS.filter((t) => (t.id !== 'camera' || actions.setVision) && (t.id !== 'tela' || appearance));
  const current: TabId = visibleTabs.some((t) => t.id === tab) ? tab : 'geral';
  const onTabKeyDown = (e: KeyboardEvent) => {
    const at = visibleTabs.findIndex((t) => t.id === current);
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: visibleTabs.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    const next = visibleTabs[(to + visibleTabs.length) % visibleTabs.length]!.id;
    setTab(next);
    tabButtons.current.get(next)?.focus();
  };
  const panel = (id: TabId) => ({ id: `${ids.tabs}panel-${id}`, role: 'tabpanel', 'aria-labelledby': `${ids.tabs}tab-${id}`, className: 'jvt-panel', hidden: id !== current });
  const enginesLine = checking
    ? 'Motores: verificando…'
    : voice.engines.whisper === 'error' || voice.engines.piper === 'error'
      ? 'Motores: com erro'
      : voice.engines.whisper === 'ready' && voice.engines.piper === 'ready'
        ? 'Motores: prontos'
        : 'Faltam motores';
  const enginesMissing = !checking && enginesLine !== 'Motores: prontos';
  const downloadEngines = (
    <button type="button" className="jdlg-btn primary" disabled={busy || !onOpenSetup} onClick={() => onOpenSetup?.()}>
      Baixar os motores
    </button>
  );
  const on = voice.enabled && voice.phase !== 'off' && voice.phase !== 'error' && !unavailable && !checking;
  const slide = (key: SliderKey, id: string, label: string, disabled: boolean, describedBy?: string) => (
    <div className="jvt-slider">
      <label htmlFor={id}>{label}</label>
      <output htmlFor={id}>{sliderValue(key).toFixed(2).replace('.', ',')}</output>
      {slider(key, id, disabled, describedBy)}
      <span className="jvt-ends" aria-hidden="true">
        <span>menos sensível</span>
        <span>mais sensível</span>
      </span>
    </div>
  );

  return (
    <Modal title="Voz" onClose={onClose} busy={busy} className="jdlg-wide jdlg-voice">
      <div className="jvt-top">
        <p className={`jdlg-status${on ? '' : ' is-off'}`}>
          {`Estado: ${PHASE_LABEL[voice.phase]} · ${MIC_LABEL[voice.mic]}`}
          {checking && (
            <>
              <br />
              <span className="jdlg-hint">{VOICE_CHECKING_LABEL}</span>
            </>
          )}
          {hint && (
            <>
              <br />
              <span className="jdlg-hint">{hint}</span>
            </>
          )}
        </p>
        {unavailable && (
          <div className="jvt-missing">
            <span className="jdlg-hint is-warn">{UNAVAILABLE_LABEL}</span>
            {downloadEngines}
          </div>
        )}
        {errors.length > 0 && (
          <div role="alert" className="jdlg-error">
            {errors.join(' · ')}
          </div>
        )}
      </div>
      <div role="tablist" aria-label="Seções da voz" className="jdlg-tabs" onKeyDown={onTabKeyDown}>
        {visibleTabs.map(({ id, label }) => (
          <button
            key={id}
            ref={(el) => void (el ? tabButtons.current.set(id, el) : tabButtons.current.delete(id))}
            id={`${ids.tabs}tab-${id}`}
            type="button"
            role="tab"
            className="jdlg-tab"
            aria-selected={id === current}
            aria-controls={`${ids.tabs}panel-${id}`}
            tabIndex={id === current ? 0 : -1}
            {...(id === current && id !== 'geral' ? { 'data-autofocus': true } : {})}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>
      <div {...panel('geral')}>
        <fieldset className="jdlg-field jv-group">
          <legend>Voz</legend>
          <label className="jdlg-check">
            <input
              type="checkbox"
              checked={voice.enabled}
              disabled={busy}
              data-autofocus
              onChange={(e) => {
                if (e.target.checked && !busy) setPrivacy(true);
                send({ enabled: e.target.checked });
              }}
            />
            Voz ligada
          </label>
          <label className="jdlg-check">
            <input type="checkbox" checked={voice.muted} disabled={busy} onChange={(e) => send({ muted: e.target.checked })} />
            Mudo (corta o microfone)
          </label>
        </fieldset>
        {privacy && (
          <p role="note" className="jdlg-hint">
            {PRIVACY_TEXT}
          </p>
        )}
        {fastItems.length > 0 && (
          <fieldset className="jdlg-field jv-group">
            <legend>Reconhecimento de fala</legend>
            <label className="jdlg-check">
              <input type="radio" name={ids.stt} checked={fast} disabled={busy || (!fast && !fastReady)} aria-describedby={ids.sttFast} onChange={() => set({ sttEngine: 'tinyasr' })} />
              Rápido (TinyASR)
            </label>
            <span id={ids.sttFast} className="jdlg-hint">
              {STT_FAST_HINT}
            </span>
            <label className="jdlg-check">
              <input type="radio" name={ids.stt} checked={!fast} disabled={busy} aria-describedby={ids.sttExact} onChange={() => set({ sttEngine: 'whisper' })} />
              Preciso (Whisper)
            </label>
            <span id={ids.sttExact} className="jdlg-hint">
              {STT_WHISPER_HINT}
            </span>
            {!checking && fastMissing.length > 0 && (
              <button type="button" className="jdlg-btn" disabled={busy} onClick={() => fastMissing.forEach(download)}>
                {`Baixar o Rápido (${formatBytes(fastMissing.reduce((n, i) => n + i.bytes, 0))})`}
              </button>
            )}
          </fieldset>
        )}
        <fieldset className="jdlg-field jv-group">
          <legend>Dispositivos</legend>
          <label htmlFor={ids.input}>Microfone</label>
          <select id={ids.input} value={s.inputDeviceId ?? ''} disabled={busy} onChange={(e) => setDevice('inputDeviceId', voice.devices.inputs, e.target.value)}>
            <option value="">Padrão do sistema</option>
            {voice.devices.inputs.map((d) => (
              <option key={d.id} value={d.id}>
                {d.label}
              </option>
            ))}
          </select>
          <label htmlFor={ids.output}>Saída de áudio</label>
          <select id={ids.output} value={s.outputDeviceId ?? ''} disabled={busy} onChange={(e) => setDevice('outputDeviceId', voice.devices.outputs, e.target.value)}>
            <option value="">Padrão do sistema</option>
            {voice.devices.outputs.map((d) => (
              <option key={d.id} value={d.id}>
                {d.label}
              </option>
            ))}
          </select>
        </fieldset>
        <div className="jvt-engines-line">
          <span>{enginesLine}</span>
          {enginesMissing && !unavailable && downloadEngines}
          <button type="button" className="jdlg-btn" disabled={busy || !onOpenSetup} onClick={() => onOpenSetup?.()}>
            Configurar…
          </button>
        </div>
        <p className="jdlg-hint">{PRIVACY_SHORT}</p>
        <details className="jdlg-more" open={advanced} onToggle={(e) => setAdvanced(e.currentTarget.open)}>
          <summary>Avançado</summary>
          <div className="jdlg-more-body">
            <div className="jvt-field">
              <label htmlFor={ids.model}>Modelo do Whisper</label>
              <select
                id={ids.model}
                value={s.whisperModel}
                disabled={busy}
                aria-describedby={ids.modelHint}
                onChange={(e) => {
                  const m = WhisperModel.safeParse(e.target.value);
                  if (m.success) set({ whisperModel: m.data });
                }}
              >
                {WhisperModel.options.map((m) => (
                  <option key={m} value={m}>
                    {MODEL_LABEL[m]}
                  </option>
                ))}
              </select>
              <span id={ids.modelHint} className="jdlg-hint">
                small: padrão; medium: melhor, mais lento
              </span>
            </div>
            <table aria-label="Motores de voz" className="jv-engines">
              <thead>
                <tr>
                  <th>Item</th>
                  <th>Tamanho</th>
                  <th>Estado</th>
                  <th>
                    <span className="jv-sr">Ação</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {voice.items.map((i) => {
                  const size = formatBytes(i.bytes);
                  const pct = Math.round((i.progress ?? 0) * 100);
                  return (
                    <tr key={i.id} className={i.state === 'unavailable' ? 'is-unavailable' : undefined} aria-disabled={i.state === 'unavailable' || undefined}>
                      <td>
                        <span>{i.label}</span>
                        {i.optional && <span className="jdlg-hint"> (opcional)</span>}
                      </td>
                      <td>{size}</td>
                      <td>
                        {itemStateText(i, checking)}
                        {!checking && i.state === 'downloading' && <progress className="jv-progress" max={100} value={pct} aria-valuenow={pct} aria-label={`Progresso de ${i.label}`} />}
                      </td>
                      <td>
                        {!checking && (i.state === 'missing' || i.state === 'error') && (
                          <button
                            type="button"
                            className="jdlg-btn"
                            aria-label={`Baixar ${i.label} (${size})`}
                            disabled={busy || requested.has(i.id)}
                            onClick={() => download(i)}
                          >
                            {`Baixar (${size})`}
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <p className="jdlg-hint">
              Tudo roda nesta máquina: nenhum áudio sai daqui. Os motores só são baixados quando você clica em “Baixar”, e cada
              arquivo é conferido pelo SHA-256 fixo antes de ser usado. Por voz o Jarbas nunca libera um pedido destrutivo nem
              muda a autonomia.
            </p>
            <div>
              <button type="button" className="jdlg-btn" disabled={busy} onClick={() => send({ restart: true })}>
                Reiniciar motores
              </button>
            </div>
          </div>
        </details>
      </div>
      <div {...panel('chamar')}>
        <fieldset className="jdlg-field jv-group">
          <legend>Como chamar o Jarbas</legend>
          <label className="jdlg-check">
            <input type="checkbox" checked={s.wakeWord && wakeAvailable} disabled={busy || !wakeAvailable} onChange={(e) => set({ wakeWord: e.target.checked })} />
            Palavra “Jarbas”
          </label>
          {!wakeAvailable && <span className="jdlg-hint">modelo da palavra ainda não instalado</span>}
          <label className="jdlg-check">
            <input type="checkbox" checked={s.claps} disabled={busy} onChange={(e) => set({ claps: e.target.checked })} />
            Duas palmas
          </label>
        </fieldset>
        <div>
          <button type="button" className="jdlg-btn" disabled={busy || !onOpenRoutines} onClick={() => onOpenRoutines?.()}>
            Rotinas…
          </button>
        </div>
        <details className="jdlg-more">
          <summary>Avançado</summary>
          <div className="jdlg-more-body">
            {voice.setup && (
              <div className="jv-wake-model">
                <span>{`Modelo da palavra: ${MODEL_KIND_LABEL[voice.setup.modelKind]}`}</span>
                {voice.setup.modelKind === 'user' && (
                  <button type="button" className="jdlg-btn ghost" disabled={busy || !actions.setup} onClick={() => sendSetup('use_default_model')}>
                    Voltar ao modelo padrão
                  </button>
                )}
                {voice.setup.modelKind === 'repo' && voice.setup.savedUserModel && (
                  <button type="button" className="jdlg-btn ghost" disabled={busy || !actions.setup} onClick={() => sendSetup('use_user_model')}>
                    Usar o modelo da minha voz
                  </button>
                )}
              </div>
            )}
            {slide('wakeSensitivity', ids.wake, 'Sensibilidade da palavra', !wakeAvailable, ids.wakeHint)}
            <span id={ids.wakeHint} className="jdlg-hint">
              {WAKE_SENSITIVITY_HINT}
            </span>
            {slide('clapSensitivity', ids.claps, 'Sensibilidade das palmas', false)}
          </div>
        </details>
      </div>
      <div {...panel('som')}>
        <fieldset className="jdlg-field jv-group">
          <legend>Estilo da voz</legend>
          <VoiceShape
            voice={voice}
            disabled={busy || checking}
            onSet={set}
            onDownload={(ids) => voice.items.filter((i) => ids.includes(i.id)).forEach(download)}
            onPreview={actions.setup && (() => actions.setup?.({ action: 'preview_voice' }))}
            formatBytes={formatBytes}
          />
        </fieldset>
        <label className="jdlg-check">
          <input type="checkbox" checked={s.speakTyped} disabled={busy} onChange={(e) => set({ speakTyped: e.target.checked })} />
          Falar respostas do teclado
        </label>
        <details className="jdlg-more">
          <summary>Avançado</summary>
          <div className="jdlg-more-body jvt-field">
            <label htmlFor={ids.speech}>Motor de fala</label>
            <select
              id={ids.speech}
              value={speech}
              disabled={busy}
              aria-describedby={kokoroSelected ? ids.kokoroHint : undefined}
              onChange={(e) => {
                const v = SpeechEngine.safeParse(e.target.value);
                if (v.success) set({ speech: v.data });
              }}
            >
              {SpeechEngine.options.map((v) => (
                <option key={v} value={v}>
                  {SPEECH_ENGINE_LABEL[v]}
                </option>
              ))}
            </select>
            {kokoroSelected && (
              <>
                <label htmlFor={ids.kokoroVoice}>Voz do Kokoro</label>
                <select
                  id={ids.kokoroVoice}
                  value={s.kokoroVoice ?? 'jarbas'}
                  disabled={busy}
                  onChange={(e) => {
                    const v = KokoroVoice.safeParse(e.target.value);
                    if (v.success) set({ kokoroVoice: v.data });
                  }}
                >
                  {KokoroVoice.options.map((v) => (
                    <option key={v} value={v}>
                      {KOKORO_VOICE_LABEL[v]}
                    </option>
                  ))}
                </select>
                <span id={ids.kokoroHint} className="jdlg-hint">
                  {kokoroReady
                    ? 'Kokoro pronto (roda na CPU). Se falhar ao iniciar, o Piper fala no lugar.'
                    : 'Baixe a voz natural acima (~372 MB); até lá o Piper fala.'}
                </span>
              </>
            )}
            <label htmlFor={ids.voice}>{kokoroSelected ? 'Voz do Piper (reserva)' : 'Voz do Jarbas'}</label>
            <select
              id={ids.voice}
              value={s.voice}
              disabled={busy}
              onChange={(e) => {
                const v = PiperVoice.safeParse(e.target.value);
                if (v.success) set({ voice: v.data });
              }}
            >
              {PiperVoice.options.map((v) => (
                <option key={v} value={v}>
                  {PIPER_VOICE_LABEL[v]}
                </option>
              ))}
            </select>
          </div>
        </details>
      </div>
      {actions.setVision && (
        <div {...panel('camera')}>
          <VisionSection state={vision} onSet={(on) => actions.setVision?.(on)} onSetLook={(on) => actions.setVisionLook?.(on)} disabled={busy} />
        </div>
      )}
      {appearance && (
        <div {...panel('tela')}>
          <ModeSelect appearance={appearance} disabled={busy} />
        </div>
      )}
      <div className="jdlg-buttons">
        <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={onClose}>
          Fechar
        </button>
      </div>
    </Modal>
  );
}
