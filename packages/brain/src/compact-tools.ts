import type { ToolBridge } from './api-provider';

/** What a compact-profile brain gets when it asks for a tool outside its short list (never forwarded). */
export const COMPACT_TOOL_REFUSED = 'ferramenta indisponível neste cérebro: peça ao cérebro principal (Claude)';

/**
 * The same bridge seen through an allowlist: `list()` shows only the allowed names and `call()` refuses any other name
 * without forwarding it (a small model can still hallucinate a name it saw in the conversation). `close` passes through.
 */
export function compactTools(bridge: ToolBridge, allow: (name: string) => boolean): ToolBridge {
  const out: ToolBridge = {
    list: async () => (await bridge.list()).filter((t) => allow(t.name)),
    call: async (name, args, signal) => {
      if (!allow(name)) throw new Error(COMPACT_TOOL_REFUSED);
      return bridge.call(name, args, signal);
    },
  };
  if (bridge.close) out.close = () => bridge.close!();
  return out;
}
