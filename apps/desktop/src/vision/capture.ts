/**
 * "Olhar pela câmera", the hidden page's side: ONE frame of the stream already open, scaled so its long side is at most
 * 1280 px (never enlarged), encoded as JPEG in memory and handed to main as bytes. Nothing is stored, no URL is made.
 * Pure of Electron and of MediaPipe so it can be tested with fakes.
 */
export const CAPTURE_MAX_SIDE = 1280;
export const CAPTURE_QUALITY = 0.85;

export function captureSize(width: number, height: number, max = CAPTURE_MAX_SIDE): { width: number; height: number } | undefined {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return undefined;
  const scale = Math.min(1, max / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

export interface CaptureVideo {
  videoWidth: number;
  videoHeight: number;
  readyState: number;
}

export interface CaptureCanvas {
  width: number;
  height: number;
  getContext(kind: '2d'): { drawImage(src: CaptureVideo, x: number, y: number, w: number, h: number): void } | null;
  toBlob(cb: (b: Blob | null) => void, type: string, quality: number): void;
}

/** The JPEG bytes of the video's current frame, or undefined when there is nothing to take (not playing, no size, encoder failed). */
export async function captureJpeg(video: CaptureVideo, createCanvas: () => CaptureCanvas): Promise<Uint8Array | undefined> {
  if (video.readyState < 2) return undefined;
  const size = captureSize(video.videoWidth, video.videoHeight);
  if (!size) return undefined;
  const canvas = createCanvas();
  try {
    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;
    ctx.drawImage(video, 0, 0, size.width, size.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', CAPTURE_QUALITY));
    if (!blob || blob.size === 0) return undefined;
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/** For the one frame of "olhar": ask the open stream for up to 1280x720 (the camera may give less), then put it back. */
export const CAPTURE_RAISE = { width: { ideal: 1280 }, height: { ideal: 720 } } as const;
/** How long to wait for the video to report the new size; well inside the service's 4 s timeout. */
export const CAPTURE_RESIZE_WAIT_MS = 1500;

export interface CaptureTrack {
  applyConstraints(c: MediaTrackConstraints): Promise<void>;
}

/**
 * One run at a time: while `fn` is running (its own cleanup included), another call gets `busy(...)` at once and `fn` is not
 * started again. The slot is freed when `fn` settles, whatever happens.
 */
export function singleFlight<A extends unknown[], R>(fn: (...a: A) => Promise<R>, busy: (...a: A) => R): (...a: A) => Promise<R> {
  let running = false;
  return async (...a: A) => {
    if (running) return busy(...a);
    running = true;
    try {
      return await fn(...a);
    } finally {
      running = false;
    }
  };
}

/** Resolves on the video's `resize` event or after `ms`, whichever is first; never rejects. */
export function waitForResize(video: EventTarget, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      video.removeEventListener('resize', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    video.addEventListener('resize', done);
  });
}

/**
 * Raise the ALREADY OPEN track, wait for the new size (capped), take the frame, and ALWAYS put the original constraints back
 * (the very object the page opened the stream with). A refused raise or a size that never changes just means the current frame
 * is captured; a throwing capture still restores, then the error reaches the caller. Never opens a stream.
 */
export async function captureAtFullSize(
  track: CaptureTrack,
  restore: MediaTrackConstraints,
  deps: { waitResize(): Promise<void>; capture(): Promise<Uint8Array | undefined> },
): Promise<Uint8Array | undefined> {
  try {
    try {
      await track.applyConstraints(CAPTURE_RAISE);
      await deps.waitResize();
    } catch {
      // the camera cannot give more: capture what is there
    }
    return await deps.capture();
  } finally {
    await track.applyConstraints(restore).catch(() => {
      // the gesture loop keeps working at whatever size the camera has; nothing to report
    });
  }
}
