import { ClientMessage, DESKTOP_EVENT_DETAIL } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { RENDERER_TYPES_FOR, WINDOW_KINDS } from '../../src/main/windows/routing';
import { RENDERER_REQUEST_TYPES, RendererToMain } from '../../src/shared/ipc';
import { MainToVision, VISION_FRAME_MAX, VisionState, VisionToMain } from '../../src/shared/vision-ipc';

describe('"olhar pela câmera": the switch message', () => {
  it('is a strict {enabled: boolean} renderer message', () => {
    expect(RendererToMain.safeParse({ type: 'vision_look_set', enabled: true }).success).toBe(true);
    expect(RendererToMain.safeParse({ type: 'vision_look_set', enabled: false }).success).toBe(true);
    expect(RendererToMain.safeParse({ type: 'vision_look_set', enabled: 'yes' }).success).toBe(false);
    expect(RendererToMain.safeParse({ type: 'vision_look_set' }).success).toBe(false);
    expect(RendererToMain.safeParse({ type: 'vision_look_set', enabled: true, extra: 1 }).success).toBe(false);
  });

  it('only the canvas and the dialogs window may send it (dock, HUD, session and aura are refused by routing)', () => {
    const allowed = WINDOW_KINDS.filter((k) => RENDERER_TYPES_FOR[k].has('vision_look_set'));
    expect([...allowed].sort()).toEqual(['canvas', 'dialogs']);
    // same windows as the camera's own switch
    expect([...allowed].sort()).toEqual(WINDOW_KINDS.filter((k) => RENDERER_TYPES_FOR[k].has('vision_set')).sort());
    for (const k of ['dock', 'hud', 'session', 'aura'] as const) expect(RENDERER_TYPES_FOR[k].has('vision_look_set'), k).toBe(false);
  });
});

describe('vision_state carries the switch only when it is on', () => {
  it('look: true is allowed, false is not a value (absent = off); the state stays strict', () => {
    expect(VisionState.safeParse({ enabled: true, camera: 'on', look: true }).success).toBe(true);
    expect(VisionState.safeParse({ enabled: true, camera: 'on' }).success).toBe(true);
    expect(VisionState.safeParse({ enabled: true, camera: 'on', look: false }).success).toBe(false);
    expect(VisionState.safeParse({ enabled: true, camera: 'on', frame: 'abc' }).success).toBe(false);
    // the look notice has its own strict field (text + time)
    expect(VisionState.safeParse({ enabled: true, camera: 'on', look: true, lookNotice: { id: 1, text: 'Jarbas olhou pela câmera às 14:32', at: 1_700_000_000_000 } }).success).toBe(true);
    expect(VisionState.safeParse({ enabled: true, camera: 'on', lookNotice: { id: 1, text: 'x', at: 1, image: 'AAAA' } }).success).toBe(false);
  });
});

describe('the capture request/response between main and the hidden window', () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

  it('main asks with {type:"capture", id}; nothing else', () => {
    expect(MainToVision.safeParse({ type: 'capture', id: 3 }).success).toBe(true);
    expect(MainToVision.safeParse({ type: 'capture', id: -1 }).success).toBe(false);
    expect(MainToVision.safeParse({ type: 'capture', id: 3, quality: 1 }).success).toBe(false);
  });

  it('the window answers {type:"frame", id, data} (bounded bytes) or {type:"frame_failed", id}', () => {
    expect(VisionToMain.safeParse({ type: 'frame', id: 3, data: jpeg }).success).toBe(true);
    expect(VisionToMain.safeParse({ type: 'frame', id: 3, data: new Uint8Array(0) }).success).toBe(false);
    expect(VisionToMain.safeParse({ type: 'frame', id: 3, data: new Uint8Array(VISION_FRAME_MAX + 1) }).success).toBe(false);
    // 1.5 MiB is the cap: a 1280 px JPEG is far smaller
    expect(VISION_FRAME_MAX).toBe(1.5 * 1024 * 1024);
    expect(VisionToMain.safeParse({ type: 'frame', id: 3, data: new Uint8Array(VISION_FRAME_MAX) }).success).toBe(true);
    expect(VisionToMain.safeParse({ type: 'frame', id: 3, data: new Uint8Array(2 * 1024 * 1024) }).success).toBe(false);
    expect(VisionToMain.safeParse({ type: 'frame', id: 3, data: 'AAAA' }).success).toBe(false);
    expect(VisionToMain.safeParse({ type: 'frame', id: 3, data: jpeg, extra: 1 }).success).toBe(false);
    expect(VisionToMain.safeParse({ type: 'frame_failed', id: 3 }).success).toBe(true);
  });
});

describe('the audit row of a capture is codes only', () => {
  const vision = DESKTOP_EVENT_DETAIL.vision;
  it('accepts the action, the outcome and a byte count; refuses anything that could carry the image', () => {
    expect(vision.safeParse({ action: 'look', outcome: 'ok', bytes: 48_213 }).success).toBe(true);
    expect(vision.safeParse({ action: 'look', outcome: 'timeout' }).success).toBe(true);
    expect(vision.safeParse({ action: 'look_on' }).success).toBe(true);
    expect(vision.safeParse({ action: 'look_off' }).success).toBe(true);
    expect(vision.safeParse({ action: 'look', outcome: 'ok', bytes: 1, data: 'AAAA' }).success).toBe(false);
    expect(vision.safeParse({ action: 'look', outcome: 'ok', motivo: 'ver o texto' }).success).toBe(false);
    expect(vision.safeParse({ action: 'look', outcome: 'a picture' }).success).toBe(false);
  });
});

describe('no path for the brain or the daemon to flip either switch', () => {
  it('the switch exists only as a renderer message: the daemon protocol and the renderer daemon-request allowlist know nothing of it', () => {
    for (const type of ['vision_look_set', 'vision_set', 'capture', 'frame']) {
      expect(ClientMessage.safeParse({ type, enabled: true, reqId: 'r1' }).success, type).toBe(false);
      expect((RENDERER_REQUEST_TYPES as readonly string[]).includes(type), type).toBe(false);
    }
  });
});
