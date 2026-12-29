import { VAULT_UNAVAILABLE } from '@jarbas/brain';
import type { ClientMessage } from '@jarbas/protocol';
import type { VaultService } from './vault-service';

export type VaultMessage = Extract<
  ClientMessage,
  {
    type:
      | 'get_vault_settings'
      | 'set_vault_settings'
      | 'vault_status'
      | 'vault_refresh_map'
      | 'list_reflections'
      | 'reflect_now'
      | 'create_task_from_reflection'
      | 'list_skill_proposals'
      | 'dismiss_skill_proposal'
      | 'undo_memory_auto';
  }
>;

export interface VaultRouteDeps {
  vault: VaultService;
  /** Everything else is wired by the tasks that own it (reflections, skill proposals, the automatic-memory undo). */
  extra?: (msg: VaultMessage) => Promise<unknown> | unknown;
}

/**
 * Control-only vault messages (the server's capability check runs first). Errors are PT-BR. Nothing here comes from the
 * brain, a voice, a routine or a phone: the brain has no tool for it and `brain_say` carries no such field.
 */
export async function handleVaultMessage(msg: VaultMessage, d: VaultRouteDeps): Promise<unknown> {
  switch (msg.type) {
    case 'get_vault_settings':
      return d.vault.settings();
    case 'set_vault_settings': {
      const before = d.vault.settings();
      const next = d.vault.setSettings(msg.settings);
      // a new folder, scope or exclusion list: scan and map again in the background (never blocks the answer)
      if (next.folder !== null && (next.folder !== before.folder || next.scope !== before.scope || next.exclude.join('\0') !== before.exclude.join('\0'))) {
        void d.vault.start();
      }
      return next;
    }
    case 'vault_status':
      return d.vault.status();
    case 'vault_refresh_map': {
      await d.vault.refreshMap();
      return d.vault.status();
    }
    default:
      if (!d.extra) throw new Error(VAULT_UNAVAILABLE);
      return d.extra(msg);
  }
}
