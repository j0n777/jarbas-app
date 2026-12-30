import type { VoiceItemState, VoiceSettings, VoiceState } from '@jarbas/protocol';
import type { VoiceActions } from './actions';

/**
 * 3B.2: engine packs — one click downloads everything a profile needs (step ① of the assistant). A pack is a fixed list
 * of table item ids plus the settings it implies; nothing here downloads by itself: the dialog sends one voice_set and
 * one voice_download per missing item, only on the click. Ids not present in this platform's table are skipped.
 */
export type PackId = 'leve' | 'padrao' | 'super';

export interface VoicePack {
  id: PackId;
  label: string;
  /** One line: what it is for, what it costs. */
  hint: string;
  items: readonly string[];
  settings: Partial<VoiceSettings>;
}

export const VOICE_PACKS: readonly VoicePack[] = [
  {
    id: 'leve',
    label: 'Leve',
    hint: 'CPU, modelo base: rápido e pequeno; erra mais na transcrição.',
    items: ['whisper-cpu', 'ggml-tiny', 'ggml-base', 'piper', 'voice-faber', 'voice-faber-config'],
    settings: { whisperModel: 'base', sttEngine: 'whisper' },
  },
  {
    id: 'padrao',
    label: 'Padrão',
    hint: 'CPU, modelo small: o equilíbrio recomendado.',
    items: ['whisper-cpu', 'ggml-tiny', 'ggml-small', 'piper', 'voice-faber', 'voice-faber-config'],
    settings: { whisperModel: 'small', sttEngine: 'whisper' },
  },
  {
    id: 'super',
    label: 'Super Jarbas',
    hint: 'GPU (CUDA 12) com o modelo small e todas as vozes: a resposta mais rápida; precisa de placa NVIDIA.',
    // fix voz-real: small, not medium — measured on a GTX 1080, medium took 15–18 s per spoken command (5.6 s of
    // encoder alone) and small 1–3 s with the same transcript; medium stays available in the Voz dialog
    items: ['whisper-cuda', 'whisper-cpu', 'ggml-tiny', 'ggml-small', 'piper', 'voice-faber', 'voice-faber-config', 'voice-edresson', 'voice-edresson-config'],
    settings: { whisperModel: 'small', sttEngine: 'whisper' },
  },
];

export interface PackPlan {
  /** Items of the pack still to download (missing or failed), in the pack's order. */
  download: string[];
  /** Bytes of `download`. */
  bytes: number;
  /** Items of the pack this platform does not offer (unavailable or absent from the table). */
  unavailable: string[];
  /** Some item of the pack is being downloaded right now. */
  downloading: boolean;
  /** Everything the pack needs is already ready. */
  complete: boolean;
}

/** What clicking the pack would do, from the items main reports (`voice_state.items`). */
export function packPlan(pack: VoicePack, items: readonly VoiceItemState[]): PackPlan {
  const byId = new Map(items.map((i) => [i.id, i]));
  const download: string[] = [];
  const unavailable: string[] = [];
  let bytes = 0;
  for (const id of pack.items) {
    const it = byId.get(id);
    if (!it || it.state === 'unavailable') {
      unavailable.push(id);
      continue;
    }
    if (it.state === 'missing' || it.state === 'error') {
      download.push(id);
      bytes += it.bytes;
    }
  }
  const downloading = pack.items.some((id) => byId.get(id)?.state === 'downloading');
  return { download, bytes, unavailable, downloading, complete: download.length === 0 && !downloading && pack.items.some((id) => byId.get(id)?.state === 'ready') };
}

/** `settings` keys of the pack that differ from the current ones (an empty patch means no voice_set is needed). */
export function packSettingsPatch(pack: VoicePack, current: VoiceSettings): Partial<VoiceSettings> {
  const patch: Partial<VoiceSettings> = {};
  for (const [k, v] of Object.entries(pack.settings) as [keyof VoiceSettings, VoiceSettings[keyof VoiceSettings]][]) {
    // settings written before the choice existed read as whisper
    const now = k === 'sttEngine' ? (current.sttEngine ?? 'whisper') : current[k];
    if (now !== v) (patch as Record<string, unknown>)[k] = v;
  }
  return patch;
}

/** The pack the tutorial recommends (CPU, model small: "o equilíbrio recomendado"). */
export const RECOMMENDED_PACK: PackId = 'padrao';

/**
 * One click on a pack (the wizard's and the tutorial's): the settings it implies and the voice on in one `voice_set`,
 * then one `voice_download` per missing item. Only ever called from a click.
 */
export function applyPack(pack: VoicePack, voice: Pick<VoiceState, 'enabled' | 'settings' | 'items' | 'checking'>, actions: Pick<VoiceActions, 'set' | 'download'>): void {
  // main is still checking the files: every item reads "missing" until it ends, so nothing is downloaded yet
  if (voice.checking) return;
  const plan = packPlan(pack, voice.items);
  const patch = packSettingsPatch(pack, voice.settings);
  if (!voice.enabled || Object.keys(patch).length > 0) actions.set({ ...(voice.enabled ? {} : { enabled: true }), ...(Object.keys(patch).length > 0 ? { settings: patch } : {}) });
  for (const id of plan.download) actions.download(id);
}

/** 0..1 of the pack's bytes already on disk or arriving, while one of its items is downloading; otherwise undefined. */
export function packProgress(pack: VoicePack, items: readonly VoiceItemState[]): number | undefined {
  const byId = new Map(items.map((i) => [i.id, i]));
  let total = 0;
  let done = 0;
  let downloading = false;
  for (const id of pack.items) {
    const it = byId.get(id);
    if (!it || it.state === 'unavailable') continue;
    total += it.bytes;
    if (it.state === 'ready') done += it.bytes;
    else if (it.state === 'downloading') {
      downloading = true;
      done += it.bytes * Math.max(0, Math.min(1, it.progress ?? 0));
    }
  }
  return downloading && total > 0 ? done / total : undefined;
}
