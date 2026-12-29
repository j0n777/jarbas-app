import { BrainModel, type BrainApiProviderId, type BrainProfile, type BrainProviderId, BrainSettings, BrainTestResult, RouterSettings } from '@jarbas/protocol';
import type { Rpc } from '../rpc';

/**
 * Menu → Capacidades → Cérebro over the request channel (control only; answers validated). The Claude model keeps its own pair of
 * messages; everything else answers BrainSettings, which never carries a key (only whether one is set). `setKey`'s value is
 * write-only: main encrypts it in the OS vault once the daemon accepted it.
 */
export const brainActions = (rpc: Rpc) => ({
  getModel: async (): Promise<BrainModel> => BrainModel.parse(await rpc.request({ type: 'get_brain_model' })),
  setModel: async (model: BrainModel): Promise<BrainModel> => BrainModel.parse(await rpc.request({ type: 'set_brain_model', model })),
  settings: async (): Promise<BrainSettings> => BrainSettings.parse(await rpc.request({ type: 'get_brain_settings' })),
  setProvider: async (provider: BrainProviderId): Promise<BrainSettings> => BrainSettings.parse(await rpc.request({ type: 'set_brain_settings', provider })),
  setApiModel: async (provider: BrainApiProviderId, model: string): Promise<BrainSettings> =>
    BrainSettings.parse(await rpc.request({ type: 'set_brain_settings', apiModel: { provider, model } })),
  setCustomUrl: async (customUrl: string): Promise<BrainSettings> => BrainSettings.parse(await rpc.request({ type: 'set_brain_settings', customUrl })),
  /** `compact` (short prompt, read-only tools) or `full`; only meaningful for a local address. */
  setProfile: async (profile: BrainProfile): Promise<BrainSettings> => BrainSettings.parse(await rpc.request({ type: 'set_brain_settings', profile })),
  setKey: async (provider: BrainApiProviderId, value: string): Promise<BrainSettings> => BrainSettings.parse(await rpc.request({ type: 'brain_set_key', provider, value })),
  test: async (provider: BrainApiProviderId): Promise<BrainTestResult> => BrainTestResult.parse(await rpc.request({ type: 'brain_test', provider })),
  /** The Jev request router (Frente 2): settings, the day's spend and the last decisions (codes only). */
  routerSettings: async (): Promise<RouterSettings> => RouterSettings.parse(await rpc.request({ type: 'get_router_settings' })),
  setRouter: async (patch: { enabled?: boolean; threshold?: number; quickModel?: string; dailyCapUsd?: number }): Promise<RouterSettings> =>
    RouterSettings.parse(await rpc.request({ type: 'set_router_settings', ...patch })),
});
export type BrainActions = ReturnType<typeof brainActions>;
