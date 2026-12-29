import { z } from 'zod';
import { MCP_SLUG_RE } from './mcp';

/**
 * Jarbas's own dialogs, by the id the desktop opens them with (its DialogKind), as the brain's `abrir_tela` may ask for them.
 * Fixed list: an id outside it is refused. `project_rules` is not in it (it needs a project), and nothing here carries a path.
 * A pending test in the desktop pins every id to a real dialog.
 */
export const SCREEN_IDS = [
  'connections',
  'voice',
  'voice_setup',
  'autonomy',
  'brain',
  'memories',
  'soul',
  'tasks',
  'routines',
  'backup',
  'external',
  'vault',
  'reflections',
  'skills',
  'hud',
  'help',
  'commands',
  'first_run',
  'new_session',
  'register_project',
  'agents',
] as const;
export const ScreenId = z.enum(SCREEN_IDS);
export type ScreenId = z.infer<typeof ScreenId>;

/** What the daemon asks the desktop: open this dialog (on a connection of the Conexões list, when it names one). */
export const OpenScreen = z.object({ screen: ScreenId, connectionId: z.string().min(1).max(32).regex(MCP_SLUG_RE).optional() }).strict();
export type OpenScreen = z.infer<typeof OpenScreen>;
