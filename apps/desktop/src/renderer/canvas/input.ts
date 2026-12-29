import { errMsg } from '../rpc';
import { MAX_SEND_KEYS, splitKeys } from './keys';

export interface InputSender {
  /** Queues terminal input; large input (a paste) is split into protocol-sized pieces. */
  push(data: string): void;
  /** Resolves once everything queued so far was handled (tests). */
  idle(): Promise<void>;
}

/**
 * Sends terminal input strictly in order, one piece at a time. When a piece fails, the rest of that same input
 * (e.g. the remainder of a paste) is dropped and `onError` is told once; later input is sent normally.
 */
export function createInputSender(send: (data: string) => Promise<unknown>, onError: (message: string) => void, max = MAX_SEND_KEYS): InputSender {
  let chain: Promise<void> = Promise.resolve();
  return {
    push(data) {
      const parts = splitKeys(data, max);
      if (parts.length === 0) return;
      chain = chain.then(async () => {
        for (const part of parts) {
          try {
            await send(part);
          } catch (e) {
            onError(errMsg(e));
            return;
          }
        }
      });
    },
    idle: () => chain,
  };
}
