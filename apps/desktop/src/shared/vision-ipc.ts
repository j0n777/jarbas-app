/**
 * IPC of the hidden vision window (camera). Both directions validated with these schemas.
 *
 * Privacy by construction: no frame, no image and no landmark ever crosses on its own — only the small events below
 * (`{kind, gesture?, score?, awayMs?, ts}`), a `ready` and an `error`. The single exception is "olhar pela câmera": when the
 * user's switch is on and the brain asks, main sends `capture` and the window answers that one request with ONE JPEG (`frame`).
 * The window has no network (CSP) and writes nothing; main keeps the bytes in memory only.
 * Main hands it the two model files and the MediaPipe WASM as bytes (it fetches nothing).
 *
 * Never import Node or Electron modules here: the vision preload bundles this file into a sandboxed script.
 */
import { z } from 'zod';

export const IPC_VISION_TO_MAIN = 'jarbas:vision:v2m';
export const IPC_MAIN_TO_VISION = 'jarbas:vision:m2v';

export const VISION_MODEL_MAX = 16 * 1024 * 1024;
export const VISION_WASM_MAX = 32 * 1024 * 1024;
const bytes = (max: number) => z.custom<Uint8Array>((v) => v instanceof Uint8Array && v.byteLength > 0 && v.byteLength <= max, 'bytes');

/** One captured JPEG (long side ≤ 1280 px, quality ~0.85) is a few hundred KB at most. */
export const VISION_FRAME_MAX = 1.5 * 1024 * 1024;
const captureId = z.number().int().nonnegative();

export const VisionGesture = z.enum(['Open_Palm', 'Pointing_Up', 'Thumb_Up']);
export type VisionGesture = z.infer<typeof VisionGesture>;

export const VisionEvent = z.discriminatedUnion('kind', [
  /** The user was seen for ≥ 3 s after an absence; `awayMs` = how long they were away (absent: unknown). */
  z.object({ kind: z.literal('chegou'), awayMs: z.number().int().nonnegative().optional(), ts: z.number().int().nonnegative() }).strict(),
  /** No face for ≥ 45 s; `ts` = the last time the face was seen. */
  z.object({ kind: z.literal('saiu'), ts: z.number().int().nonnegative() }).strict(),
  /**
   * Where the face is, coarse: -1 (the user's left) … 1 (the user's right), steps of 0.05, at most a few times a second while a face
   * is in view. Only for the HUD's core to lean toward the user: one number, never a frame, a box or a landmark.
   */
  z.object({ kind: z.literal('rosto'), x: z.number().min(-1).max(1), ts: z.number().int().nonnegative() }).strict(),
  /** A gesture held ≥ 700 ms with score ≥ 0.7 (and not in cooldown, a face in view). */
  z.object({ kind: z.literal('gesto'), gesture: VisionGesture, score: z.number().min(0).max(1), ts: z.number().int().nonnegative() }).strict(),
]);
export type VisionEvent = z.infer<typeof VisionEvent>;

export const VisionErrorCode = z.enum(['camera_denied', 'camera_missing', 'camera_lost', 'model_failed']);
export type VisionErrorCode = z.infer<typeof VisionErrorCode>;

export const VisionToMain = z.discriminatedUnion('type', [
  /** The page loaded: main answers with `models`. */
  z.object({ type: z.literal('hello') }).strict(),
  /** Models loaded and the camera stream is live (the indicator may say "câmera ligada"). */
  z.object({ type: z.literal('ready'), delegate: z.enum(['GPU', 'CPU']) }).strict(),
  z.object({ type: z.literal('event'), event: VisionEvent }).strict(),
  z.object({ type: z.literal('error'), code: VisionErrorCode }).strict(),
  /** The answer to ONE `capture` request: a JPEG of the stream's current frame. */
  z.object({ type: z.literal('frame'), id: captureId, data: bytes(VISION_FRAME_MAX) }).strict(),
  /** The answer when no frame could be taken (video not playing, no size, encoder failed). */
  z.object({ type: z.literal('frame_failed'), id: captureId }).strict(),
]);
export type VisionToMain = z.infer<typeof VisionToMain>;

export const MainToVision = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('models'),
      wasm: bytes(VISION_WASM_MAX),
      /** The WASM loader script (MediaPipe's vision_wasm_internal.js), as text: injected through a blob, never fetched. */
      loader: bytes(2 * 1024 * 1024),
      face: bytes(VISION_MODEL_MAX),
      gesture: bytes(VISION_MODEL_MAX),
      /** When the user was last seen (ms epoch): the first arrival measures "away" from it. */
      lastSeenAt: z.number().int().nonnegative().optional(),
    })
    .strict(),
  /** "Olhar pela câmera": take ONE frame from the stream already open and answer with `frame` (same id) or `frame_failed`. */
  z.object({ type: z.literal('capture'), id: captureId }).strict(),
]);
export type MainToVision = z.infer<typeof MainToVision>;

/**
 * What the Voz dialog and the camera indicator show (main → renderer only): the opt-in, whether the camera is on, the model
 * download and the last notice (a gesture's effect, PT-BR). Texts are fixed strings of main; the renderer shows them as text.
 */
export const VisionState = z
  .object({
    enabled: z.boolean(),
    camera: z.enum(['off', 'starting', 'on']),
    /** The "olhar pela câmera" switch; present (true) only while it is on, absent = off. */
    look: z.literal(true).optional(),
    download: z.object({ percent: z.number().int().min(0).max(100) }).strict().optional(),
    error: z.string().max(300).optional(),
    notice: z.object({ id: z.number().int().nonnegative(), text: z.string().max(200) }).strict().optional(),
    /** "Jarbas olhou pela câmera às 14:32": its own slot (a gesture notice never replaces it), kept ≥ 60 s or until the next look. `at` = ms epoch. */
    lookNotice: z.object({ id: z.number().int().nonnegative(), text: z.string().max(200), at: z.number().int().nonnegative() }).strict().optional(),
  })
  .strict();
export type VisionState = z.infer<typeof VisionState>;

/** What the vision preload exposes as `window.jarbasVision`. */
export interface VisionApi {
  send(msg: VisionToMain): void;
  on(cb: (msg: MainToVision) => void): () => void;
}
