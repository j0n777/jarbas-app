/**
 * Task frame geometry (spec 3M §3.3), shared by the desktop canvas and the exported Jarbas.canvas so both draw the
 * same box: a frame has no size of its own — it is the bounding box of its task's windows plus a margin, with the
 * header on top.
 */
export const FRAME_PAD = 18;
export const FRAME_HEAD = 54;

export interface FrameBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The frame around `rects` (at least one). */
export function frameRect(rects: readonly FrameBox[]): FrameBox {
  if (rects.length === 0) throw new RangeError('frameRect: no windows');
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const r of rects) {
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.w);
    maxY = Math.max(maxY, r.y + r.h);
  }
  return { x: minX - FRAME_PAD, y: minY - FRAME_HEAD, w: maxX - minX + 2 * FRAME_PAD, h: maxY - minY + FRAME_HEAD + FRAME_PAD };
}
