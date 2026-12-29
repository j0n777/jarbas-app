import { type AccountProvider, AccountsState, AutonomyState, type AutonomyLevel, PermissionStyle, SoulText } from '@jarbas/protocol';
import { z } from 'zod';
import type { JarbasApi } from '../../shared/ipc';
import { nameFromSoul, soulWithName } from '../../shared/user-name';
import type { Rpc } from '../rpc';

/**
 * The first run's calls (Item 0). Accounts: the daemon only reads the state of the tools (a state per tool, never a
 * token); opening the login is a provider name and nothing else — the daemon decides what runs. Finishing or skipping
 * goes to main, which owns first-run.json.
 */
export interface OnboardingActions {
  accounts(refresh?: boolean): Promise<AccountsState>;
  /** The daemon opens the Windows terminal with the tool's own login command; rejects with a code (the error text IS the code). */
  openLogin(provider: AccountProvider): Promise<void>;
  firstRun(action: 'complete' | 'skip'): void;
  /** What Jarbas calls the user ('' when never told); kept as one line of the Alma. */
  getName(): Promise<string>;
  setName(name: string): Promise<void>;
  /** The saved usage style (what Jarbas learns from permission cards; not an autonomy level). */
  getStyle(): Promise<PermissionStyle>;
  setStyle(style: PermissionStyle): Promise<void>;
  /** The global default autonomy level, to say exactly what the optional box would change. */
  autonomyLevel(): Promise<AutonomyLevel>;
  /** Sets the global default to "Perguntar" or "Automático" and nothing else: no project, no acknowledgement, never "Autônomo total". */
  setLevel(level: 'perguntar' | 'automatico'): Promise<void>;
}

const Opened = z.object({ opened: z.literal(true) }).strict();

export const onboardingActions = (rpc: Rpc, api: JarbasApi): OnboardingActions => ({
  accounts: async (refresh) => AccountsState.parse(await rpc.request({ type: 'get_accounts', ...(refresh === true ? { refresh: true } : {}) })),
  openLogin: async (provider) => {
    Opened.parse(await rpc.request({ type: 'open_account_login', provider }));
  },
  firstRun: (action) => api.send({ type: 'first_run_set', action }),
  getName: async () => nameFromSoul(SoulText.parse(await rpc.request({ type: 'get_soul' })).text),
  setName: async (name) => {
    const { text } = SoulText.parse(await rpc.request({ type: 'get_soul' }));
    const next = soulWithName(text, name);
    if (next !== text) await rpc.request({ type: 'set_soul', text: next });
  },
  getStyle: async () => PermissionStyle.parse(await rpc.request({ type: 'get_permission_style' })),
  setStyle: async (style) => {
    await rpc.request({ type: 'set_permission_style', style });
  },
  autonomyLevel: async () => AutonomyState.parse(await rpc.request({ type: 'get_autonomy' })).global,
  setLevel: async (level) => {
    await rpc.request({ type: 'set_autonomy', projectRoot: null, level });
  },
});
