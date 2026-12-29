import { FaceDetector, GestureRecognizer } from '@mediapipe/tasks-vision';
import type { MainToVision, VisionErrorCode } from '../shared/vision-ipc';
import { CAPTURE_RESIZE_WAIT_MS, captureAtFullSize, captureJpeg, type CaptureCanvas, type CaptureVideo, singleFlight, waitForResize } from './capture';
import { GestureDebouncer, LOOK_MIN_INTERVAL_MS, PresenceTracker, faceX, framePolicy, isGestureLabel } from './logic';

/**
 * The hidden vision window's loop. Local only: the models and the WASM arrive as bytes from main (CSP: no network);
 * a frame lives in the <video> element and in the detectors' memory — it is never copied, saved or sent. Only the
 * small events of shared/vision-ipc leave this window, plus ONE JPEG when main asks for it (`capture`, only while the user's
 * "olhar pela câmera" switch is on: main checks it, this page only obeys the request for the stream it already has open).
 */
const api = window.jarbasVision;
const video = document.getElementById('cam') as HTMLVideoElement;

/** Low resolution on purpose for detection (less is less to leak); "olhar" raises it for one frame and restores exactly this object. */
const STREAM_VIDEO: MediaTrackConstraints = { width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 15 } };

let gen = 0;
let stream: MediaStream | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let face: FaceDetector | undefined;
let gestures: GestureRecognizer | undefined;
let urls: string[] = [];

/** MediaPipe's WasmFileset (not exported by the package): where the loader script and the binary are. Here both are in-memory blob URLs. */
interface WasmFileset {
  wasmLoaderPath: string;
  wasmBinaryPath: string;
}

api.on((m) => {
  if (m.type === 'models') void start(m);
  else if (m.type === 'capture') void capture(m.id);
});

/** One frame of the stream already open, as JPEG bytes in memory (never opens the camera: no stream, no frame). */
async function captureOnce(id: number): Promise<void> {
  try {
    const track = stream?.getVideoTracks()[0];
    const take = () => captureJpeg(video as CaptureVideo, () => document.createElement('canvas') as unknown as CaptureCanvas);
    // the gesture loop keeps reading this same <video> meanwhile: MediaPipe takes any frame size, and the original constraints come back afterwards
    const jpeg = track ? await captureAtFullSize(track, STREAM_VIDEO, { waitResize: () => waitForResize(video, CAPTURE_RESIZE_WAIT_MS), capture: take }) : undefined;
    api.send(jpeg ? { type: 'frame', id, data: jpeg } : { type: 'frame_failed', id });
  } catch {
    api.send({ type: 'frame_failed', id });
  }
}

/** A second request while one runs (its constraint restore included) is refused at once: no second raise, no second restore. */
const capture = singleFlight(captureOnce, (id: number) => api.send({ type: 'frame_failed', id }));

function errorCode(e: unknown): VisionErrorCode {
  const name = e instanceof DOMException ? e.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'camera_denied';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'camera_missing';
  return 'camera_lost';
}

function stop(): void {
  gen++;
  if (timer) clearTimeout(timer);
  timer = undefined;
  for (const t of stream?.getTracks() ?? []) t.stop();
  stream = undefined;
  video.srcObject = null;
  face?.close();
  gestures?.close();
  face = undefined;
  gestures = undefined;
  for (const u of urls) URL.revokeObjectURL(u);
  urls = [];
}

async function build(set: WasmFileset, m: Extract<MainToVision, { type: 'models' }>, delegate: 'GPU' | 'CPU'): Promise<void> {
  face = await FaceDetector.createFromOptions(set, {
    baseOptions: { modelAssetBuffer: m.face, delegate },
    runningMode: 'VIDEO',
    minDetectionConfidence: 0.6,
  });
  gestures = await GestureRecognizer.createFromOptions(set, {
    baseOptions: { modelAssetBuffer: m.gesture, delegate },
    runningMode: 'VIDEO',
    numHands: 1,
  });
}

async function start(m: Extract<MainToVision, { type: 'models' }>): Promise<void> {
  stop();
  const g = gen;
  const stale = () => g !== gen;
  let delegate: 'GPU' | 'CPU' = 'GPU';
  try {
    const wasm = URL.createObjectURL(new Blob([m.wasm as Uint8Array<ArrayBuffer>], { type: 'application/wasm' }));
    const loader = URL.createObjectURL(new Blob([m.loader as Uint8Array<ArrayBuffer>], { type: 'text/javascript' }));
    urls.push(wasm, loader);
    const set: WasmFileset = { wasmLoaderPath: loader, wasmBinaryPath: wasm };
    try {
      await build(set, m, 'GPU');
    } catch {
      face?.close();
      gestures?.close();
      delegate = 'CPU';
      await build(set, m, 'CPU');
    }
    if (stale()) return;
    // low resolution on purpose: the detectors need little, and less is less to leak
    const s = await navigator.mediaDevices.getUserMedia({ audio: false, video: STREAM_VIDEO });
    if (stale()) {
      for (const t of s.getTracks()) t.stop();
      return;
    }
    stream = s;
    for (const t of s.getVideoTracks()) t.addEventListener('ended', () => api.send({ type: 'error', code: 'camera_lost' }));
    video.srcObject = s;
    await video.play();
    if (stale()) return;
    api.send({ type: 'ready', delegate });
    loop(g, m.lastSeenAt, set, m);
  } catch (e) {
    if (stale()) return;
    const isModel = face === undefined || gestures === undefined;
    api.send({ type: 'error', code: isModel ? 'model_failed' : errorCode(e) });
    stop();
  }
}

function loop(g: number, lastSeenAt: number | undefined, set: WasmFileset, m: Extract<MainToVision, { type: 'models' }>): void {
  const presence = new PresenceTracker(lastSeenAt);
  const debounce = new GestureDebouncer();
  let lastFaceAt = Date.now();
  let lastLookAt = 0;
  let lastLook: number | undefined;
  let cpuRetried = false;
  let seq = 0;
  const tick = async (): Promise<void> => {
    if (g !== gen) return;
    let interval = 500;
    try {
      if (video.readyState >= 2 && face && gestures) {
        const now = Date.now();
        // MediaPipe wants a strictly increasing timestamp per detector
        const ts = performance.now() + seq++ * 0.001;
        const detections = face.detectForVideo(video, ts).detections;
        const seen = detections.length > 0;
        if (seen) lastFaceAt = now;
        const policy = framePolicy(seen, seen ? 0 : now - lastFaceAt);
        interval = policy.intervalMs;
        let sample: { label?: string; score?: number } | undefined;
        if (policy.gestures) {
          const c = gestures.recognizeForVideo(video, ts).gestures[0]?.[0];
          if (c) sample = { label: c.categoryName, score: c.score };
        }
        for (const ev of presence.update(seen, now)) api.send({ type: 'event', event: ev });
        // the face's coarse horizontal position (one number, a few times a second at most) for the HUD's core
        if (seen && now - lastLookAt >= LOOK_MIN_INTERVAL_MS) {
          const box = detections[0]?.boundingBox;
          const x = faceX(box ? { originX: box.originX, width: box.width } : undefined, video.videoWidth);
          if (x !== undefined && x !== lastLook) {
            lastLook = x;
            lastLookAt = now;
            api.send({ type: 'event', event: { kind: 'rosto', x, ts: now } });
          }
        }
        const hit = debounce.update(sample, seen, now);
        if (hit && isGestureLabel(hit.gesture)) api.send({ type: 'event', event: { kind: 'gesto', gesture: hit.gesture, score: hit.score, ts: now } });
      }
    } catch {
      // a GPU delegate can fail only at the first frame: one retry on the CPU, then the model is reported as failed
      if (!cpuRetried) {
        cpuRetried = true;
        try {
          face?.close();
          gestures?.close();
          await build(set, m, 'CPU');
        } catch {
          api.send({ type: 'error', code: 'model_failed' });
          stop();
          return;
        }
      } else {
        api.send({ type: 'error', code: 'model_failed' });
        stop();
        return;
      }
    }
    if (g === gen) timer = setTimeout(() => void tick(), interval);
  };
  void tick();
}

window.addEventListener('beforeunload', stop);
api.send({ type: 'hello' });
