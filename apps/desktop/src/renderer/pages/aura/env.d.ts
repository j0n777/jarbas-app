import type { AuraApi } from '../../../shared/aura-ipc';

declare global {
  interface Window {
    /** Exposed by the aura preload only; absent anywhere else (the page then does nothing). */
    jarbasAura?: AuraApi;
  }
}
