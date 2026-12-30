import { DEFAULT_VOICE_SETTINGS, type VoiceItemState } from '@jarbas/protocol';
import { itemsFor } from '@jarbas/voice';
import { describe, expect, it, vi } from 'vitest';
import { VOICE_PACKS, applyPack, packPlan, packSettingsPatch } from '../../src/renderer/voice/packs';

/** The Windows table as main reports it (every item missing unless `ready` names it). */
function items(ready: string[] = [], over: Partial<Record<string, VoiceItemState['state']>> = {}): VoiceItemState[] {
  return itemsFor('win32', 'x64').map((s) => ({
    id: s.id,
    engine: s.engine,
    label: s.label,
    bytes: s.bytes,
    state: over[s.id] ?? (ready.includes(s.id) ? 'ready' : 'missing'),
    optional: false,
  }));
}

describe('voice packs (3B.2: one click per profile)', () => {
  it('every pack id exists in the Windows table; every pack has a CPU whisper, tiny, its model, Piper and one voice with its config', () => {
    const table = new Set(itemsFor('win32', 'x64').map((s) => s.id));
    for (const p of VOICE_PACKS) {
      for (const id of p.items) expect(table.has(id), `${p.id}: ${id}`).toBe(true);
      expect(p.items).toContain('whisper-cpu');
      expect(p.items).toContain('ggml-tiny');
      expect(p.items).toContain(`ggml-${p.settings.whisperModel}`);
      expect(p.items).toContain('piper');
      expect(p.items).toContain('voice-faber');
      expect(p.items).toContain('voice-faber-config');
    }
    // the GPU build only in the heavy pack
    expect(VOICE_PACKS.filter((p) => p.items.includes('whisper-cuda')).map((p) => p.id)).toEqual(['super']);
  });

  it('plan: missing and failed items are downloaded (in pack order), ready ones skipped, bytes summed', () => {
    const padrao = VOICE_PACKS.find((p) => p.id === 'padrao')!;
    const all = items();
    const plan = packPlan(padrao, all);
    expect(plan.download).toEqual(['whisper-cpu', 'ggml-tiny', 'ggml-small', 'piper', 'voice-faber', 'voice-faber-config']);
    expect(plan.bytes).toBe(all.filter((i) => padrao.items.includes(i.id)).reduce((a, i) => a + i.bytes, 0));
    expect(plan.complete).toBe(false);
    const partial = packPlan(padrao, items(['whisper-cpu', 'piper', 'voice-faber-config'], { 'ggml-tiny': 'error' }));
    expect(partial.download).toEqual(['ggml-tiny', 'ggml-small', 'voice-faber']);
  });

  it('plan: complete only when every item is ready; downloading is neither complete nor to download', () => {
    const leve = VOICE_PACKS.find((p) => p.id === 'leve')!;
    expect(packPlan(leve, items([...leve.items])).complete).toBe(true);
    const dl = packPlan(leve, items(['whisper-cpu', 'ggml-tiny', 'piper', 'voice-faber', 'voice-faber-config'], { 'ggml-base': 'downloading' }));
    expect(dl.complete).toBe(false);
    expect(dl.downloading).toBe(true);
    expect(dl.download).toEqual([]);
    // nothing of the pack in the table: neither complete nor downloading (the dialog says "indisponível")
    const none = packPlan(leve, []);
    expect(none.complete).toBe(false);
    expect(none.downloading).toBe(false);
    expect(none.unavailable).toEqual([...leve.items]);
  });

  it('plan: items this platform does not offer are listed as unavailable, never downloaded', () => {
    const sup = VOICE_PACKS.find((p) => p.id === 'super')!;
    const plan = packPlan(sup, items([], { 'whisper-cuda': 'unavailable' }));
    expect(plan.unavailable).toEqual(['whisper-cuda']);
    expect(plan.download).not.toContain('whisper-cuda');
  });

  it('settings patch: only the keys that differ (the default pack needs no voice_set for settings)', () => {
    const by = (id: string) => VOICE_PACKS.find((p) => p.id === id)!;
    expect(packSettingsPatch(by('padrao'), DEFAULT_VOICE_SETTINGS)).toEqual({});
    expect(packSettingsPatch(by('leve'), DEFAULT_VOICE_SETTINGS)).toEqual({ whisperModel: 'base' });
    // fix voz-real: Super Jarbas is small on the GPU (medium took 15–18 s per command on a GTX 1080; small ~1–3 s)
    expect(packSettingsPatch(by('super'), DEFAULT_VOICE_SETTINGS)).toEqual({});
    expect(packSettingsPatch(by('super'), { ...DEFAULT_VOICE_SETTINGS, whisperModel: 'medium' })).toEqual({ whisperModel: 'small' });
    expect(by('super').items).not.toContain('ggml-medium');
  });

  it('a pack never changes the recognition engine the user chose', () => {
    for (const pack of VOICE_PACKS) {
      expect(packSettingsPatch(pack, { ...DEFAULT_VOICE_SETTINGS, sttEngine: 'tinyasr' })).not.toHaveProperty('sttEngine');
    }
  });

  it('applyPack does nothing while main still checks the files (nothing is missing yet)', () => {
    const padrao = VOICE_PACKS.find((p) => p.id === 'padrao')!;
    const actions = { set: vi.fn(), download: vi.fn() };
    applyPack(padrao, { enabled: false, settings: DEFAULT_VOICE_SETTINGS, items: items(), checking: true }, actions);
    expect(actions.set).not.toHaveBeenCalled();
    expect(actions.download).not.toHaveBeenCalled();
    applyPack(padrao, { enabled: false, settings: DEFAULT_VOICE_SETTINGS, items: items() }, actions);
    expect(actions.download).toHaveBeenCalled();
  });
});
