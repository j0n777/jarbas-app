import type { AdapterFactory } from '@jarbas/core';
import { getPlatform, resolveExecutable as platformResolve } from '@jarbas/platform';
import { ClaudePtyAdapter } from './claude-preset';
import { OpencodeAdapter, type OpencodePreset } from './opencode';
import { PtyAdapter, type PtyAdapterDeps } from './pty-adapter';
import { isAgyConversationId, type PtyPreset } from './presets';

export function createPtyFactory(presets: readonly PtyPreset[], deps: PtyAdapterDeps = {}): AdapterFactory {
  const byId = new Map<string, PtyPreset>();
  for (const p of presets) byId.set(p.id, p);
  const resolve = deps.resolveExecutable ?? ((name: string) => platformResolve(name, deps.baseEnv ?? process.env));
  return {
    async preflight(info) {
      const preset = byId.get(info.preset);
      if (!preset) return undefined; // create() says "preset desconhecido"
      const unavailable = (preset as OpencodePreset).unavailable;
      if (unavailable !== undefined) return unavailable;
      const command = preset.command || getPlatform().defaultShell().command;
      if (await resolve(command)) return undefined;
      if (preset.id === 'opencode') return 'o programa "opencode" não está instalado neste computador (não está no PATH): instale com npm install -g @opencode/cli e peça de novo';
      return `o programa "${command}" não está instalado neste computador (não está no PATH): instale ${preset.id === 'shell' ? 'um terminal' : `o ${preset.id}`} ou ajuste o PATH, e peça de novo`;
    },
    create(info) {
      const preset = byId.get(info.preset);
      if (!preset) throw new Error(`preset desconhecido: ${info.preset}`);
      if (preset.id === 'claude') return new ClaudePtyAdapter(info, preset, deps);
      if (preset.id === 'antigravity' && preset.resumeArgs) return new ClaudePtyAdapter(info, preset, deps, isAgyConversationId);
      if (preset.id === 'opencode') return new OpencodeAdapter(info, preset, deps);
      return new PtyAdapter(info, preset, deps);
    },
  };
}
