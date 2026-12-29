import type { LocalModel } from './catalog';
import type { Hardware } from './hardware';

export type Fit = 'gpu' | 'gpu_sem_voz' | 'cpu';
export type Runtime = 'cuda-12.4' | 'vulkan' | 'cpu';
export type Recommendation = { tag: 'rapido' | 'equilibrado' | 'qualidade' | 'instalado'; model: LocalModel; fit: Fit; needMb: number; runtime: Runtime; reason: string };

const MIB = 1048576;
/** RAM kept for Windows and the rest of Jarbas; a model that needs more than (total RAM - this) never runs from RAM. */
const RAM_RESERVE_MB = 4096;
/** Share of the free VRAM left unused: the need is an estimate, and a model that only just fits fails to load or starves the desktop. */
export const VRAM_HEADROOM = 0.05;
/** Default KV cost per context token: Qwen3.5 (8 full-attention layers x 4 kv heads x 256 dims, f16) = 0.03125 MiB. */
export const QWEN35_KV_MB_PER_TOKEN = 0.03125;
/**
 * Fixed runtime overhead in MiB. MEASURED point (spec §8, nvidia-smi on the GTX 1080, 10/12/2026): Qwen3.5 9B Q4_K_M at ctx 32768, one slot:
 * 1151-1261 MiB used with no model, 7375 MiB with it loaded, so the model itself took about 6170 MiB. File (5417) + computed KV (1024) is
 * already 6441, so no extra overhead is added: the estimate stays about 4% above the one measurement.
 */
export const RUNTIME_OVERHEAD_MB = 0;

/**
 * Estimated memory (MiB, rounded up) for loading a model: file size + KV cache (`ctx` x `kvMbPerToken`) + fixed overhead.
 * An ESTIMATE: only one point was measured (Qwen3.5 9B at ctx 32768). Other models rely on the KV figure computed from their config.json and on
 * the same overhead; the real value read from the server log on first load should replace it (spec §4.2).
 */
export function estimateMb(bytes: number, ctx: number, kvMbPerToken: number = QWEN35_KV_MB_PER_TOKEN): number {
  return Math.ceil(bytes / MIB + ctx * kvMbPerToken + RUNTIME_OVERHEAD_MB);
}

type Option = { model: LocalModel; fit: Fit; needMb: number };

/**
 * Up to 3 options (rapido = smallest file, qualidade = largest, equilibrado = closest to the geometric mean of those two, preferring ones that
 * keep the voice on the GPU), never the same model twice. A model is excluded when it needs more than the free VRAM AND more than (RAM - 4 GB),
 * when its training context is below `o.ctx`, or when it is unfiltered and `includeUnfiltered` is off. If any model fits the GPU, CPU-only fits are dropped.
 * Only the GPU with the most known free VRAM is considered; a GPU without VRAM numbers (non-NVIDIA, today) counts as no GPU, so runtime 'cpu'.
 */
export function recommend(hw: Hardware, models: readonly LocalModel[], o: { ctx: number; voiceOnGpuMb: number; includeUnfiltered: boolean; installed?: readonly string[] }): Recommendation[] {
  const gpu = hw.gpus.filter((g) => g.vramFreeMb !== undefined).sort((a, b) => (b.vramFreeMb ?? 0) - (a.vramFreeMb ?? 0))[0];
  const vramFree = Math.floor((gpu?.vramFreeMb ?? 0) * (1 - VRAM_HEADROOM));
  const ramBudget = hw.ramTotalMb - RAM_RESERVE_MB;
  const gpuRuntime: Runtime = gpu?.vendor === 'nvidia' ? 'cuda-12.4' : 'vulkan';

  let pool: Option[] = [];
  for (const m of models) {
    if ((m.unfiltered && !o.includeUnfiltered) || m.contextTrain < o.ctx) continue;
    const needMb = estimateMb(m.bytes, o.ctx, m.kvMbPerToken);
    const fit: Fit | undefined = needMb + o.voiceOnGpuMb <= vramFree ? 'gpu' : needMb <= vramFree ? 'gpu_sem_voz' : needMb <= ramBudget ? 'cpu' : undefined;
    if (fit) pool.push({ model: m, fit, needMb });
  }
  if (pool.some((p) => p.fit !== 'cpu')) pool = pool.filter((p) => p.fit !== 'cpu');
  if (pool.length === 0) return [];

  pool.sort((a, b) => a.model.bytes - b.model.bytes || a.model.id.localeCompare(b.model.id));
  const small = pool[0]!;
  const large = pool[pool.length - 1]!;
  const mk = (tag: Recommendation['tag'], p: Option): Recommendation => ({ tag, model: p.model, fit: p.fit, needMb: p.needMb, runtime: p.fit === 'cpu' ? 'cpu' : gpuRuntime, reason: reasonOf(tag, p) });
  const out = pool.length === 1 ? [mk('equilibrado', small)] : [mk('rapido', small), mk('qualidade', large)];
  const rest = pool.slice(1, -1);
  if (pool.length > 1 && rest.length > 0) {
    const preferred = rest.some((p) => p.fit === 'gpu') ? rest.filter((p) => p.fit === 'gpu') : rest;
    const mid = Math.sqrt(small.model.bytes * large.model.bytes);
    const best = preferred.reduce((a, b) => (Math.abs(b.model.bytes - mid) < Math.abs(a.model.bytes - mid) ? b : a));
    out.splice(1, 0, mk('equilibrado', best));
  }
  // a model already on disk is always offered (it costs no download), after the three picks
  for (const p of pool) if (o.installed?.includes(p.model.id) && !out.some((r) => r.model.id === p.model.id)) out.push(mk('instalado', p));
  return out;
}

const gbOf = (mb: number) => (mb / 1024).toFixed(1).replace('.', ',');

function reasonOf(tag: Recommendation['tag'], p: Option): string {
  const lead = tag === 'rapido' ? 'Mais leve e rápido' : tag === 'qualidade' ? 'Melhor qualidade que cabe' : tag === 'instalado' ? 'Já está neste computador' : 'Equilíbrio entre velocidade e qualidade';
  const where = p.fit === 'gpu' ? 'cabe na placa de vídeo junto com a voz' : p.fit === 'gpu_sem_voz' ? 'cabe na placa só se a voz sair dela' : 'roda no processador (mais lento)';
  return `${lead}: usa cerca de ${gbOf(p.needMb)} GB e ${where}.`;
}
