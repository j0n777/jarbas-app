import { McpState, McpTestResult, type McpServerInputIn, type McpServerPatch } from '@jarbas/protocol';
import type { Rpc } from '../rpc';

/** "Conexões" over the request channel (answers validated). A secret's value goes out and never comes back. */
export const connectionActions = (rpc: Rpc) => ({
  list: async () => McpState.parse(await rpc.request({ type: 'mcp_list' })),
  add: async (server: McpServerInputIn) => McpState.parse(await rpc.request({ type: 'mcp_add', server: server as never })),
  update: async (id: string, patch: McpServerPatch) => McpState.parse(await rpc.request({ type: 'mcp_update', id, patch })),
  remove: async (id: string) => McpState.parse(await rpc.request({ type: 'mcp_remove', id })),
  setSecret: async (id: string, name: string, value: string) => McpState.parse(await rpc.request({ type: 'mcp_set_secret', id, name, value })),
  test: async (id: string) => McpTestResult.parse(await rpc.request({ type: 'mcp_test', id }, 40_000)),
});
export type ConnectionActions = ReturnType<typeof connectionActions>;

export { looksReadOnly } from '@jarbas/protocol';

export interface Preset {
  id: string;
  label: string;
  transport: 'stdio' | 'http';
  command: string;
  args: string[];
  url: string;
  envNames: string[];
}
