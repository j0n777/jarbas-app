import {
  type BridgeWait,
  BridgesState,
  BridgeWaits,
  GrokReplies,
  type GrokReplyView,
  GrokReplyText,
  GrokSendResult,
  type GrokSettingsPatch,
  GrokStatusView,
  HermesAskResult,
  HermesProfiles,
  HermesSessions,
  MuseAskResult,
  MuseStatusView,
} from '@jarbas/protocol';
import type { JarbasApi } from '../../shared/ipc';
import { LONG_RPC_MS, type Rpc } from '../rpc';

/** A Muse question: the daemon gives it 120 s and main waits 135 s, so this one waits a little longer. */
export const MUSE_ASK_RPC_MS = 140_000;

/**
 * "Outros agentes" over the request channel (answers validated). Everything a bridge sends back is another program's
 * text: the dialog sanitizes it and shows it as plain text only.
 */
export const bridgeActions = (rpc: Rpc, api: JarbasApi) => ({
  // detecting and listing run the other agent's CLI (tens of seconds on a cold start): the long wait
  state: async () => BridgesState.parse(await rpc.request({ type: 'bridges_state' }, LONG_RPC_MS)),
  profiles: async () => HermesProfiles.parse(await rpc.request({ type: 'hermes_profiles' }, LONG_RPC_MS)).profiles,
  sessions: async (profile: string) => HermesSessions.parse(await rpc.request({ type: 'hermes_sessions', profile, limit: 30 }, LONG_RPC_MS)).sessions,
  /** `sessao`: 'nova', 'anterior' or a session id. The daemon gives up at 80 s, well before this wait does. */
  ask: async (profile: string, text: string, sessao: string) => HermesAskResult.parse(await rpc.request({ type: 'hermes_ask', profile, text, sessao }, LONG_RPC_MS)),
  waits: async () => BridgeWaits.parse(await rpc.request({ type: 'bridge_waits' })).waits,
  cancel: async (id: string): Promise<void> => {
    await rpc.request({ type: 'bridge_cancel', id });
  },
  grokStatus: async () => GrokStatusView.parse(await rpc.request({ type: 'grok_status' })),
  grokSet: async (patch: GrokSettingsPatch) => GrokStatusView.parse(await rpc.request({ type: 'grok_settings_set', patch })),
  /** Write-only: main stores it encrypted and no answer carries it back. Empty removes it. */
  grokSetKey: async (value: string) => GrokStatusView.parse(await rpc.request({ type: 'grok_set_key', value })),
  grokSend: async (text: string) => GrokSendResult.parse(await rpc.request({ type: 'grok_send', text }, LONG_RPC_MS)),
  grokReplies: async () => GrokReplies.parse(await rpc.request({ type: 'grok_replies' })).replies,
  grokRead: async (requestId: string) => GrokReplyText.parse(await rpc.request({ type: 'grok_read', requestId })).text,
  /** The `grok_reply` pushes (metadata only); returns the unsubscribe. */
  onGrokReply: (cb: (reply: GrokReplyView) => void): (() => void) =>
    api.on((msg) => {
      if (msg.type === 'push' && msg.msg.type === 'grok_reply') cb(msg.msg.reply);
    }),
  // these start the user's muse-assistant to ask it how it is
  museStatus: async () => MuseStatusView.parse(await rpc.request({ type: 'muse_status' }, LONG_RPC_MS)),
  museEnable: async (enabled: boolean) => MuseStatusView.parse(await rpc.request({ type: 'muse_set_enabled', enabled }, LONG_RPC_MS)),
  museAsk: async (text: string, conversation: { thread?: string; newThread?: boolean }) => MuseAskResult.parse(await rpc.request({ type: 'muse_ask', text, ...conversation }, MUSE_ASK_RPC_MS)),
  /** The `bridge_wait` pushes; returns the unsubscribe. */
  onWait: (cb: (wait: BridgeWait) => void): (() => void) =>
    api.on((msg) => {
      if (msg.type === 'push' && msg.msg.type === 'bridge_wait') cb(msg.msg.wait);
    }),
});
export type BridgeActions = ReturnType<typeof bridgeActions>;
