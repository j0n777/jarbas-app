import type { IpcMainEvent } from 'electron';
import { VisionToMain } from '../../shared/vision-ipc';
import type { Log } from '../layout-store';

/**
 * One message on the vision channel: accepted only from the hidden window's own main frame (VisionWindow.isVisionSender)
 * and only when it matches the strict schema. True when it was delivered.
 */
export function routeVisionMessage(event: IpcMainEvent, raw: unknown, o: { isVisionSender(e: IpcMainEvent): boolean; onVision(msg: VisionToMain): void; log: Log }): boolean {
  if (!o.isVisionSender(event)) {
    o.log('ipc: vision message from an unexpected sender ignored');
    return false;
  }
  const parsed = VisionToMain.safeParse(raw);
  if (!parsed.success) {
    o.log('ipc: invalid vision message ignored', { type: typeof raw === 'object' && raw !== null ? String((raw as { type?: unknown }).type).slice(0, 40) : typeof raw });
    return false;
  }
  o.onVision(parsed.data);
  return true;
}
