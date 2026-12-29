import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { CAPTURE_MAX_SIDE, CAPTURE_QUALITY, CAPTURE_RAISE, CAPTURE_RESIZE_WAIT_MS, captureAtFullSize, captureJpeg, captureSize, singleFlight, waitForResize } from '../../src/vision/capture';

describe('captureSize: the long side is at most 1280 px, never enlarged, ratio kept', () => {
  it('shrinks big frames and leaves small ones alone', () => {
    expect(CAPTURE_MAX_SIDE).toBe(1280);
    expect(captureSize(4000, 3000)).toEqual({ width: 1280, height: 960 });
    expect(captureSize(1080, 1920)).toEqual({ width: 720, height: 1280 });
    expect(captureSize(1280, 720)).toEqual({ width: 1280, height: 720 });
    expect(captureSize(320, 240)).toEqual({ width: 320, height: 240 });
  });
  it('refuses a video with no size yet', () => {
    expect(captureSize(0, 0)).toBeUndefined();
    expect(captureSize(640, 0)).toBeUndefined();
    expect(captureSize(Number.NaN, 480)).toBeUndefined();
  });
});

describe('captureJpeg: one frame from the <video>, as JPEG bytes, in memory', () => {
  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]);
  const canvas = (o: { ctx?: boolean; blob?: Blob | null } = {}) => {
    const drawn: unknown[][] = [];
    const encoded: unknown[][] = [];
    const c = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => (o.ctx === false ? null : { drawImage: (...a: unknown[]) => void drawn.push(a) })),
      toBlob: vi.fn((cb: (b: Blob | null) => void, type: string, q: number) => {
        encoded.push([type, q]);
        cb(o.blob === undefined ? new Blob([bytes]) : o.blob);
      }),
    };
    return { c, drawn, encoded };
  };
  const video = (over: Partial<{ videoWidth: number; videoHeight: number; readyState: number }> = {}) => ({ videoWidth: 1920, videoHeight: 1080, readyState: 4, ...over });

  it('draws the video scaled down and encodes it as image/jpeg at quality 0.85', async () => {
    const k = canvas();
    const v = video();
    const out = await captureJpeg(v as never, () => k.c as never);
    expect(out).toEqual(bytes);
    expect(CAPTURE_QUALITY).toBe(0.85);
    expect(k.drawn[0]).toEqual([v, 0, 0, 1280, 720]);
    expect(k.encoded).toEqual([['image/jpeg', 0.85]]);
  });

  it('gives nothing when the video is not playing yet, has no size, the canvas has no context or the encoder fails', async () => {
    expect(await captureJpeg(video({ readyState: 1 }) as never, () => canvas().c as never)).toBeUndefined();
    expect(await captureJpeg(video({ videoWidth: 0 }) as never, () => canvas().c as never)).toBeUndefined();
    expect(await captureJpeg(video() as never, () => canvas({ ctx: false }).c as never)).toBeUndefined();
    expect(await captureJpeg(video() as never, () => canvas({ blob: null }).c as never)).toBeUndefined();
  });

  it('releases the canvas afterwards', async () => {
    const k = canvas();
    await captureJpeg(video() as never, () => k.c as never);
    expect(k.c.width).toBe(0);
    expect(k.c.height).toBe(0);
  });
});

describe('captureAtFullSize: raise the open stream for one frame, capture, always restore', () => {
  const NORMAL = { width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 15 } };
  const setup = (o: { rejectRaise?: boolean; captureThrows?: boolean; restoreThrows?: boolean } = {}) => {
    const log: string[] = [];
    const track = {
      applyConstraints: async (c: unknown) => {
        log.push(c === NORMAL ? 'restore' : 'raise');
        if (c !== NORMAL && o.rejectRaise) throw new Error('OverconstrainedError');
        if (c === NORMAL && o.restoreThrows) throw new Error('restore failed');
      },
    };
    const deps = {
      waitResize: async () => void log.push('wait'),
      capture: async () => {
        log.push('capture');
        if (o.captureThrows) throw new Error('boom');
        return new Uint8Array([0xff, 0xd8, 0xff, 9]);
      },
    };
    return { log, track, deps };
  };

  it('asks for 1280x720 ideal, waits for the new size, captures, then restores the very object the page opened the stream with', async () => {
    expect(CAPTURE_RAISE).toEqual({ width: { ideal: 1280 }, height: { ideal: 720 } });
    expect(CAPTURE_RESIZE_WAIT_MS).toBeLessThanOrEqual(1500);
    const s = setup();
    const out = await captureAtFullSize(s.track, NORMAL, s.deps);
    expect(out).toEqual(new Uint8Array([0xff, 0xd8, 0xff, 9]));
    expect(s.log).toEqual(['raise', 'wait', 'capture', 'restore']);
  });

  it('restores even when the capture throws (and the error still reaches the caller)', async () => {
    const s = setup({ captureThrows: true });
    await expect(captureAtFullSize(s.track, NORMAL, s.deps)).rejects.toThrow('boom');
    expect(s.log).toEqual(['raise', 'wait', 'capture', 'restore']);
  });

  it('if the camera refuses the raise, the current frame is captured as before and the stream is still put back', async () => {
    const s = setup({ rejectRaise: true });
    const out = await captureAtFullSize(s.track, NORMAL, s.deps);
    expect(out).toBeDefined();
    expect(s.log).toEqual(['raise', 'capture', 'restore']);
  });

  it('a failing restore never turns a good frame into an error', async () => {
    const s = setup({ restoreThrows: true });
    expect(await captureAtFullSize(s.track, NORMAL, s.deps)).toBeDefined();
  });
});

describe('waitForResize: the new size, or the cap', () => {
  const fakeVideo = () => Object.assign(new EventTarget(), { videoWidth: 320, videoHeight: 240, readyState: 4 });
  it('resolves on the video resize event', async () => {
    const v = fakeVideo();
    const p = waitForResize(v, 1500);
    v.dispatchEvent(new Event('resize'));
    await expect(p).resolves.toBeUndefined();
  });
  it('gives up after the cap when the size never changes (no error)', async () => {
    vi.useFakeTimers();
    try {
      const v = fakeVideo();
      let done = false;
      void waitForResize(v, 1500).then(() => (done = true));
      await vi.advanceTimersByTimeAsync(1400);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('singleFlight: a second capture while one runs is refused at once', () => {
  it('answers the busy value immediately, and runs again once the first (restore included) is done', async () => {
    let release!: () => void;
    const log: string[] = [];
    const run = singleFlight(
      async (id: number) => {
        log.push(`start ${id}`);
        await new Promise<void>((r) => (release = r));
        log.push(`end ${id}`);
        return 'frame';
      },
      (id) => (log.push(`busy ${id}`), 'failed'),
    );
    const first = run(1);
    expect(await run(2)).toBe('failed');
    expect(log).toEqual(['start 1', 'busy 2']);
    release();
    expect(await first).toBe('frame');
    const third = run(3);
    release();
    expect(await third).toBe('frame');
    expect(log).toEqual(['start 1', 'busy 2', 'end 1', 'start 3', 'end 3']);
  });
  it('frees the slot when the work throws', async () => {
    const run = singleFlight(async () => Promise.reject(new Error('x')), () => 'busy');
    await expect(run()).rejects.toThrow('x');
    await expect(run()).rejects.toThrow('x');
  });
});

describe('the capture path never opens the camera', () => {
  it('captureAtFullSize does not touch getUserMedia', async () => {
    const gum = vi.fn();
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: gum } });
    try {
      await captureAtFullSize({ applyConstraints: async () => {} }, {}, { waitResize: async () => {}, capture: async () => undefined });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(gum).not.toHaveBeenCalled();
  });
  it('the page calls getUserMedia in exactly one place (start), and capture() needs an open stream', () => {
    const src = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/vision/main.ts'), 'utf8');
    expect(src.match(/getUserMedia/g)).toHaveLength(1);
    expect(src).toMatch(/stream\s*\?/);
  });
});
