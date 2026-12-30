import { type AutonomyLevel, AutonomyState, type MissionDecider } from '@jarbas/protocol';
import { LONG_RPC_MS, type Rpc } from '../rpc';

/**
 * Autonomy changes over the request channel (answer validated). A raise to "Autônomo total" waits for main's native
 * confirmation (the user decides at their pace): LONG_RPC_MS.
 */
export const autonomyActions = (rpc: Rpc) => ({
  set: async (projectRoot: string | null, level: AutonomyLevel | null, acknowledgeRisk: boolean) =>
    AutonomyState.parse(await rpc.request({ type: 'set_autonomy', projectRoot, level, ...(acknowledgeRisk ? { acknowledgeRisk: true } : {}) }, LONG_RPC_MS)),
  setMission: async (projectRoot: string, enabled: boolean) => AutonomyState.parse(await rpc.request({ type: 'set_mission_approval', projectRoot, enabled })),
  setVoiceRisk: async (enabled: boolean) => AutonomyState.parse(await rpc.request({ type: 'set_voice_risk', enabled })),
  setDecider: async (decider: MissionDecider | null) => AutonomyState.parse(await rpc.request({ type: 'set_mission_decider', decider })),
});
export type AutonomyActions = ReturnType<typeof autonomyActions>;
