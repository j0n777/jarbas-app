import type { IpcMainEvent } from 'electron';
import { describe, expect, it } from 'vitest';
import { routeVisionMessage } from '../../src/main/vision/wiring';
import type { VisionToMain } from '../../src/shared/vision-ipc';

const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const event = {} as IpcMainEvent;

function route(raw: unknown, own: boolean) {
  const got: VisionToMain[] = [];
  const logs: string[] = [];
  const ok = routeVisionMessage(event, raw, { isVisionSender: () => own, onVision: (m) => got.push(m), log: (m) => logs.push(m) });
  return { ok, got, logs };
}

describe('a frame is accepted only from the hidden vision window itself', () => {
  it('delivers a valid frame from the vision window', () => {
    const r = route({ type: 'frame', id: 1, data: jpeg }, true);
    expect(r.ok).toBe(true);
    expect(r.got).toEqual([{ type: 'frame', id: 1, data: jpeg }]);
  });

  it('ignores the same frame from any other sender (another window, another frame, another page)', () => {
    const r = route({ type: 'frame', id: 1, data: jpeg }, false);
    expect(r.ok).toBe(false);
    expect(r.got).toEqual([]);
    expect(r.logs.join(' ')).toMatch(/unexpected sender/);
  });

  it('ignores a malformed frame even from the vision window', () => {
    expect(route({ type: 'frame', id: 1, data: 'AAAA' }, true).got).toEqual([]);
    expect(route({ type: 'frame', id: 1, data: jpeg, url: 'https://x.test' }, true).got).toEqual([]);
  });
});
