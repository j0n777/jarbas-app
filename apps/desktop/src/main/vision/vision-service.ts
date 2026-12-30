import fs from 'node:fs';
import path from 'node:path';
import type { DesktopEventDetail, ServerMessage } from '@jarbas/protocol';
import { z } from 'zod';
import type { MainToRenderer } from '../../shared/ipc';
import type { MainToVision, VisionErrorCode, VisionEvent, VisionState, VisionToMain } from '../../shared/vision-ipc';
import type { Log } from '../layout-store';
import { renameOver } from '../rename-over';
import { DownloadError, type FetchLike } from '../voice/downloader';
import { ARRIVE_AFTER_MS, GESTURE_COOLDOWN_MS, LEAVE_AFTER_MS } from '../../vision/logic';
import { PendingCards, handleGesture } from './gestures';
import { VISION_MODELS, type VisionModelSpec, downloadVisionModel, loadVisionRuntime, readVerifiedModel, visionDirOf } from './models';

export interface VisionWindowLike {
  open(): void;
  send(msg: MainToVision): void;
  close(): void;
}

export interface VisionServiceOptions {
  /** Electron's profile dir: vision-settings.json and the vision/ models folder live here. */
  userDataDir: string;
  window: VisionWindowLike;
  fetch: FetchLike;
  /** Main → renderer channel (validated and scanned there). */
  send(msg: MainToRenderer): boolean;
  /** Open palm (stop speech, drop a turn) / pointing up (listen like the wake): the voice's ports; false = nothing happened. */
  hush(): boolean;
  listen(): boolean;
  /** Thumbs up on one simple card: the spoken `confirmo N`, through the voice path (the daemon checks it again); resolves with its answer. */
  confirm(number: number): Promise<{ notice?: string } | null | undefined | void>;
  /** The native "ligar a câmera?" box (PT-BR), asked on each turn-on that comes from the renderer; true = the user agreed. The restore at boot does not ask. */
  confirmEnable(opts?: { look: boolean }): Promise<boolean>;
  /**
   * The native question when "Deixar o Jarbas olhar pela câmera" is turned ON from the renderer (PT-BR: one image from the camera goes
   * to the AI provider together with the conversation, when you ask); true = the user agreed. Absent: always refused. Turning it off never asks.
   */
  confirmLook?(): Promise<boolean>;
  /** Whether the current brain can receive an image (the Claude brain; an API brain cannot). Absent, rejecting or false: no capture. */
  canSeeImages?(): Promise<boolean>;
  /** The state changed (the tray shows the camera while it is on). */
  onChange?(): void;
  /** The user arrived after `awayMs`: the routines' `chegada` trigger (true = a routine fired). */
  arrival(awayMs: number): boolean;
  /** The cards waiting for an answer, as pushes (Bridge.listPendingCards). */
  pendingCards(): Promise<ServerMessage[]>;
  /** The audit (the daemon records it as `desktop_vision`); rejects while the daemon is unreachable. */
  audit(detail: DesktopEventDetail['vision']): Promise<void>;
  log: Log;
  models?: readonly VisionModelSpec[];
  loadRuntime?: typeof loadVisionRuntime;
  now?: () => number;
}

/** `looks`: when the recent captures of "olhar pela câmera" were taken (times only, never an image): a restart does not reset the limit. */
const Prefs = z
  .object({ enabled: z.boolean(), lastSeenAt: z.number().int().nonnegative().optional(), look: z.boolean().optional(), looks: z.array(z.number().int().nonnegative()).max(100).optional() })
  .strict();
type Prefs = z.infer<typeof Prefs>;

const ERROR_TEXT: Record<VisionErrorCode, string> = {
  camera_denied: 'O sistema negou o acesso à câmera.',
  camera_missing: 'Nenhuma câmera foi encontrada.',
  camera_lost: 'A câmera foi desconectada ou parou.',
  model_failed: 'Não consegui carregar os modelos de visão.',
};
const WINDOW_GONE = 'A janela da câmera parou; ligue de novo.';
const RUNTIME_BAD = 'Os arquivos de visão do app não conferem; reinstale o Jarbas.';
const AUDIT_QUEUE_MAX = 50;
const NOTICE_MS = 6000;
const LOOK_NOTICE_MS = 60_000;
/** The renderer is untrusted: presence events closer than this to the previous one are dropped (a real arrival needs ≥ 3 s of face, a departure ≥ 45 s without one). */
const ARRIVE_MIN_GAP_MS = 2_000;
const LEAVE_MIN_GAP_MS = 40_000;
/** Face-position events closer than this to the previous one are dropped (the window sends at most ~4 a second). */
const LOOK_MIN_GAP_MS = 200;
/** After the user refuses the native box, a renderer asking again is ignored for this long (no dialog spam). */
const ASK_COOLDOWN_MS = 10_000;

/** "Olhar pela câmera": at most one capture every 3 s and 6 in any rolling minute; the window has 4 s to answer. */
const SNAP_MIN_GAP_MS = 3_000;
const LOOK_PER_MINUTE = 6;
const LOOK_WINDOW_MS = 60_000;
const LOOK_TIMEOUT_MS = 4_000;
const LOOK_MOTIVO_MAX = 60;
const LOOK_WHERE = 'Menu → Voz e autonomia → Voz → Câmera';
const LOOK_TEXT = {
  cameraOff: `A câmera está desligada, então não posso olhar. Quem liga é o usuário: ${LOOK_WHERE} → Ligar câmera, e depois a chave "Deixar o Jarbas olhar pela câmera".`,
  starting: 'A câmera ainda está ligando; tente de novo em alguns segundos.',
  switchOff: `O usuário ainda não deixou o Jarbas olhar pela câmera. Quem liga é ele: ${LOOK_WHERE} → "Deixar o Jarbas olhar pela câmera".`,
  noImages: 'O cérebro em uso (API) não recebe imagens, então não posso olhar pela câmera. Só o cérebro Claude recebe a imagem.',
  inFlight: 'Já estou pegando uma imagem da câmera; espere ela chegar.',
  gap: 'Acabei de olhar pela câmera; espere alguns segundos antes de olhar de novo.',
  perMinute: 'Já olhei pela câmera 6 vezes no último minuto; espere um pouco antes de olhar de novo.',
  timeout: 'A câmera não respondeu a tempo; tente de novo.',
  failed: 'Não consegui pegar a imagem da câmera; tente de novo.',
  gone: 'A câmera foi desligada antes de a imagem chegar.',
} as const;
/** What `look()` hands the MCP tool: the JPEG as base64 (memory only), or a PT-BR sentence and no image at all. */
export type LookResult = { ok: true; data: string; mimeType: 'image/jpeg' } | { ok: false; text: string };
const isJpeg = (b: Uint8Array): boolean => b.byteLength > 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff && b[b.byteLength - 2] === 0xff && b[b.byteLength - 1] === 0xd9;
const pad2 = (n: number): string => String(n).padStart(2, '0');

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

/**
 * Camera vision, strictly opt-in and local (the only thing that ever opens the camera): the user's click on "Ligar câmera" is
 * the consent. It downloads the two pinned models (first time only), opens the hidden vision window, and turns the window's few
 * events into effects: presence → the `chegada` routine trigger; gestures → hush / listen / confirm (gestures.ts). Off by
 * default; turning it off destroys the window (the camera is released). No frame ever reaches this class.
 */
export class VisionService {
  readonly #o: VisionServiceOptions;
  readonly #cards: PendingCards;
  readonly #models: readonly VisionModelSpec[];
  readonly #dir: string;
  readonly #prefsFile: string;
  #prefs: Prefs = { enabled: false };
  #optIn = false;
  #camera: VisionState['camera'] = 'off';
  #download: number | undefined;
  #error: string | undefined;
  #notice: { id: number; text: string } | undefined;
  #noticeSeq = 0;
  #lookNoticeValue: { id: number; text: string; at: number } | undefined;
  #lookNoticeTimer: ReturnType<typeof setTimeout> | undefined;
  #noticeTimer: ReturnType<typeof setTimeout> | undefined;
  #present = false;
  /** Bumped by every enable/disable: a download or load that finishes after a newer one is dropped. */
  #gen = 0;
  #abort: AbortController | undefined;
  #cardsReady = false;
  #connected = false;
  #closed = false;
  readonly #auditQueue: DesktopEventDetail['vision'][] = [];
  #lastEmitted = '';
  #flushing = false;
  #saving: Promise<void> = Promise.resolve();
  #asking = false;
  #askCooldownUntil = 0;
  #lastPresenceAt = Number.NEGATIVE_INFINITY;
  #lastGestureAt = Number.NEGATIVE_INFINITY;
  #lastLookAt = Number.NEGATIVE_INFINITY;
  #lookAsking = false;
  #lookCooldownUntil = 0;
  #lookTimes: number[] = [];
  #captureSeq = 0;
  /** The one capture in flight: its id (the window's answer must carry it) and how to end it. */
  #capture: { id: number; finish(r: LookResult, outcome: 'ok' | 'timeout' | 'failed', bytes?: number, audit?: boolean): void } | undefined;

  constructor(o: VisionServiceOptions) {
    this.#o = o;
    this.#cards = new PendingCards(() => this.#now());
    this.#models = o.models ?? VISION_MODELS;
    this.#dir = path.join(visionDirOf(o.userDataDir));
    this.#prefsFile = path.join(o.userDataDir, 'vision-settings.json');
  }

  /** The session grants the camera only while this is true. */
  get optIn(): boolean {
    return this.#optIn;
  }

  get state(): VisionState {
    return {
      enabled: this.#optIn,
      camera: this.#camera,
      ...(this.#prefs.look === true ? { look: true as const } : {}),
      ...(this.#download !== undefined ? { download: { percent: this.#download } } : {}),
      ...(this.#error !== undefined ? { error: this.#error } : {}),
      ...(this.#notice !== undefined ? { notice: this.#notice } : {}),
      ...(this.#lookNoticeValue !== undefined ? { lookNotice: this.#lookNoticeValue } : {}),
    };
  }

  /** Reads the saved choice. The camera comes back on at start only if the user had left it on (and the models verify). */
  async start(): Promise<void> {
    try {
      const raw = JSON.parse(await fs.promises.readFile(this.#prefsFile, 'utf8')) as unknown;
      const p = Prefs.safeParse(raw);
      if (p.success) {
        this.#prefs = p.data;
        // a time in the future (the clock went back) counts as now: it expires within the window, never later
        this.#lookTimes = (p.data.looks ?? []).map((t) => Math.min(t, this.#now()));
      }
    } catch {
      // no file (default off) or an unreadable one (off)
    }
    if (this.#closed) return;
    this.#emit();
    if (this.#prefs.enabled) void this.#enable();
  }

  resend(): void {
    this.#lastEmitted = '';
    this.#emit();
  }

  /** The renderer's switch (Voz dialog). */
  onRenderer(msg: { type: 'vision_set'; enabled: boolean }): void {
    if (this.#closed) return;
    if (msg.enabled) void this.#askThenEnable();
    else this.#disable(true);
  }

  /** The renderer's "Deixar o Jarbas olhar pela câmera" switch (Voz dialog). Turning it on needs the camera opt-in and a native yes. */
  onRendererLook(msg: { type: 'vision_look_set'; enabled: boolean }): void {
    if (this.#closed) return;
    if (msg.enabled) void this.#askThenLook();
    else this.#setLook(false);
  }

  /** The tray's "Desligar câmera" (and any local off switch). */
  turnOff(): void {
    if (!this.#closed) this.#disable(true);
  }

  async #askThenLook(): Promise<void> {
    if (!this.#optIn || this.#prefs.look === true || this.#lookAsking || this.#now() < this.#lookCooldownUntil) return;
    this.#lookAsking = true;
    let ok = false;
    try {
      ok = (await this.#o.confirmLook?.()) === true;
    } catch {
      ok = false;
    } finally {
      this.#lookAsking = false;
    }
    if (this.#closed || !this.#optIn) return;
    if (!ok) {
      this.#lookCooldownUntil = this.#now() + ASK_COOLDOWN_MS;
      this.resend();
      return;
    }
    this.#setLook(true);
  }

  #setLook(on: boolean): void {
    if ((this.#prefs.look === true) === on) return this.resend();
    this.#savePrefs({ look: on });
    if (!on) this.#capture?.finish({ ok: false, text: LOOK_TEXT.switchOff }, 'failed');
    this.#audit({ action: on ? 'look_on' : 'look_off' });
    this.#emit();
  }

  /**
   * "Olhar pela câmera": ONE frame for the brain, only when the camera opt-in AND this switch are on and the brain can receive an
   * image. It never turns anything on and never opens the camera: it asks the window that already has the stream. The JPEG lives in
   * memory only — it is returned to the caller and never written, logged, audited or put in the state.
   */
  async look(motivo?: string): Promise<LookResult> {
    const closed = this.#lookGate();
    if (closed) return { ok: false, text: closed };
    let sees = false;
    try {
      sees = (await this.#o.canSeeImages?.()) === true;
    } catch {
      sees = false;
    }
    if (!sees) return { ok: false, text: LOOK_TEXT.noImages };
    // the user may have switched something off while the brain was being asked
    const closedNow = this.#lookGate();
    if (closedNow) return { ok: false, text: closedNow };
    if (this.#capture) return { ok: false, text: LOOK_TEXT.inFlight };
    const now = this.#now();
    this.#lookTimes = this.#lookTimes.filter((t) => now - t < LOOK_WINDOW_MS);
    const last = this.#lookTimes.at(-1);
    if (last !== undefined && now - last < SNAP_MIN_GAP_MS) return this.#lookLimited(LOOK_TEXT.gap);
    if (this.#lookTimes.length >= LOOK_PER_MINUTE) return this.#lookLimited(LOOK_TEXT.perMinute);
    this.#lookTimes.push(now);
    this.#savePrefs({ looks: [...this.#lookTimes] });
    const id = ++this.#captureSeq;
    return new Promise<LookResult>((resolve) => {
      const timer = setTimeout(() => this.#capture?.id === id && this.#capture.finish({ ok: false, text: LOOK_TEXT.timeout }, 'timeout'), LOOK_TIMEOUT_MS);
      this.#capture = {
        id,
        finish: (r, outcome, bytes, audit = true) => {
          clearTimeout(timer);
          if (this.#capture?.id === id) this.#capture = undefined;
          if (audit) this.#audit({ action: 'look', outcome, ...(bytes !== undefined ? { bytes } : {}) });
          if (r.ok) this.#setLookNotice(this.#lookNotice(motivo));
          resolve(r);
        },
      };
      this.#o.window.send({ type: 'capture', id });
    });
  }

  /** Why a capture cannot even be asked for now (a fixed PT-BR text), or undefined when both switches are on and the camera is live. */
  #lookGate(): string | undefined {
    if (this.#closed || !this.#optIn) return LOOK_TEXT.cameraOff;
    if (this.#camera !== 'on') return LOOK_TEXT.starting;
    if (this.#prefs.look !== true) return LOOK_TEXT.switchOff;
    return undefined;
  }

  #lookLimited(text: string): LookResult {
    this.#audit({ action: 'look', outcome: 'limit' });
    return { ok: false, text };
  }

  /** "Jarbas olhou pela câmera às 14:32": fixed words, main's clock and, at most, a short plain-text reason. */
  #lookNotice(motivo: string | undefined): string {
    const d = new Date(this.#now());
    const why = (motivo ?? '').replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, LOOK_MOTIVO_MAX);
    return `Jarbas olhou pela câmera às ${pad2(d.getHours())}:${pad2(d.getMinutes())}${why ? ` (${why})` : ''}`;
  }

  /** A turn-on from the renderer needs a native yes (a compromised page cannot open the camera by itself); one box at a time. */
  async #askThenEnable(): Promise<void> {
    if (this.#optIn || this.#asking || this.#now() < this.#askCooldownUntil) return;
    this.#asking = true;
    let ok = false;
    try {
      ok = await this.#o.confirmEnable({ look: this.#prefs.look === true });
    } catch {
      ok = false;
    } finally {
      this.#asking = false;
    }
    if (this.#closed) return;
    if (!ok) {
      this.#askCooldownUntil = this.#now() + ASK_COOLDOWN_MS;
      this.resend();
      return;
    }
    void this.#enable();
  }

  // ---- the window's messages ----

  onWindow(msg: VisionToMain): void {
    if (!this.#optIn || this.#closed) return;
    switch (msg.type) {
      case 'hello':
        void this.#sendModels();
        return;
      case 'ready':
        this.#camera = 'on';
        this.#error = undefined;
        this.#emit();
        return;
      case 'error':
        this.#fail(ERROR_TEXT[msg.code]);
        return;
      case 'event':
        this.#onEvent(msg.event);
        return;
      case 'frame': {
        // only the answer to the capture in flight, with its id (the sender itself was checked in wiring.ts)
        const c = this.#capture;
        if (!c || c.id !== msg.id) return;
        // the user may have switched something off after the request went out: no image then
        const closed = this.#lookGate();
        if (closed) return c.finish({ ok: false, text: closed }, 'failed');
        if (!isJpeg(msg.data)) return c.finish({ ok: false, text: LOOK_TEXT.failed }, 'failed');
        c.finish({ ok: true, data: Buffer.from(msg.data).toString('base64'), mimeType: 'image/jpeg' }, 'ok', msg.data.byteLength);
        return;
      }
      case 'frame_failed':
        if (this.#capture?.id === msg.id) this.#capture.finish({ ok: false, text: LOOK_TEXT.failed }, 'failed');
        return;
    }
  }

  onWindowGone(): void {
    if (!this.#optIn) return;
    this.#fail(WINDOW_GONE);
  }

  // ---- the daemon ----

  onPush(msg: ServerMessage): void {
    this.#cards.onPush(msg);
  }

  onDaemonConnected(): void {
    this.#connected = true;
    this.#cards.clear();
    this.#cardsReady = false;
    void this.#o
      .pendingCards()
      .then((list) => {
        for (const m of list) this.#cards.onPush(m, true);
        this.#cardsReady = true;
      })
      .catch((e) => this.#o.log('vision: pending cards failed (thumbs-up stays refused)', { error: errText(e) }));
    void this.#flushAudit();
  }

  onDaemonDisconnected(): void {
    this.#connected = false;
    // what is pending is unknown now: a thumbs-up is refused until the list is read again
    this.#cardsReady = false;
    this.#cards.clear();
  }

  close(): void {
    if (this.#closed) return;
    // leaving while the user is in front of the camera: the next arrival measures from now
    if (this.#present) this.#savePrefs({ lastSeenAt: this.#now() });
    // leaving with the camera on is audited (the "on" was); the saved choice stays, so the next start restores it
    if (this.#optIn) this.#audit({ action: 'off' });
    this.#capture?.finish({ ok: false, text: LOOK_TEXT.gone }, 'failed', undefined, false);
    this.#closed = true;
    this.#abort?.abort();
    this.#o.window.close();
    if (this.#noticeTimer) clearTimeout(this.#noticeTimer);
    if (this.#lookNoticeTimer) clearTimeout(this.#lookNoticeTimer);
  }

  // ---- internals ----

  #now(): number {
    return (this.#o.now ?? Date.now)();
  }

  async #enable(): Promise<void> {
    if (this.#optIn || this.#closed) return;
    this.#optIn = true;
    const gen = ++this.#gen;
    this.#camera = 'starting';
    this.#error = undefined;
    this.#savePrefs({ enabled: true });
    this.#emit();
    this.#audit({ action: 'on' });
    try {
      const downloaded = await this.#ensureModels(gen);
      if (gen !== this.#gen) return;
      if (downloaded) this.#audit({ action: 'model_downloaded' });
      this.#o.window.open();
    } catch (e) {
      if (gen !== this.#gen) return;
      this.#fail(e instanceof DownloadError ? `Não consegui baixar o modelo de visão: ${e.message}.` : 'Não consegui preparar os modelos de visão.');
    }
  }

  /** Verifies each model, downloading what is missing or wrong (the opt-in click is the consent). True when something was downloaded. */
  async #ensureModels(gen: number): Promise<boolean> {
    let any = false;
    const todo: VisionModelSpec[] = [];
    for (const spec of this.#models) if (!((await readVerifiedModel(this.#dir, spec)) instanceof Uint8Array)) todo.push(spec);
    if (todo.length === 0) return false;
    const total = todo.reduce((n, s) => n + s.bytes, 0);
    let done = 0;
    this.#abort = new AbortController();
    for (const spec of todo) {
      await downloadVisionModel(spec, {
        fetch: this.#o.fetch,
        dir: this.#dir,
        signal: this.#abort.signal,
        onProgress: (received) => {
          if (gen !== this.#gen) return;
          const pct = Math.min(100, Math.floor(((done + received) / total) * 100));
          if (pct !== this.#download) {
            this.#download = pct;
            this.#emit();
          }
        },
      });
      done += spec.bytes;
      any = true;
    }
    this.#download = undefined;
    return any;
  }

  async #sendModels(): Promise<void> {
    const gen = this.#gen;
    const runtime = await (this.#o.loadRuntime ?? loadVisionRuntime)();
    if (gen !== this.#gen || !this.#optIn) return;
    if (!runtime) return this.#fail(RUNTIME_BAD);
    const face = this.#models.find((m) => m.id === 'face');
    const gesture = this.#models.find((m) => m.id === 'gesture');
    const faceBytes = face ? await readVerifiedModel(this.#dir, face) : 'missing';
    const gestureBytes = gesture ? await readVerifiedModel(this.#dir, gesture) : 'missing';
    if (gen !== this.#gen || !this.#optIn) return;
    if (!(faceBytes instanceof Uint8Array) || !(gestureBytes instanceof Uint8Array)) return this.#fail(ERROR_TEXT.model_failed);
    this.#o.window.send({ type: 'models', wasm: runtime.wasm, loader: runtime.loader, face: faceBytes, gesture: gestureBytes, ...(this.#prefs.lastSeenAt !== undefined ? { lastSeenAt: this.#prefs.lastSeenAt } : {}) });
  }

  /** The user turned it off (or a failure did): the window is destroyed (the camera is released), nothing keeps running. */
  #disable(audit: boolean): void {
    if (!this.#optIn) return;
    this.#optIn = false;
    this.#capture?.finish({ ok: false, text: LOOK_TEXT.gone }, 'failed');
    this.#gen++;
    this.#abort?.abort();
    this.#abort = undefined;
    this.#o.window.close();
    if (this.#present) this.#savePrefs({ enabled: false, lastSeenAt: this.#now() });
    else this.#savePrefs({ enabled: false });
    this.#present = false;
    this.#camera = 'off';
    this.#download = undefined;
    if (audit) this.#audit({ action: 'off' });
    this.#emit();
  }

  #fail(text: string): void {
    this.#disable(false);
    this.#error = text;
    this.#audit({ action: 'off' });
    this.#emit();
  }

  /**
   * The window is untrusted input: its times are ignored. Presence is timed by main's own clock and state (a duplicate, a
   * flood or an impossible `awayMs` changes nothing), gestures obey a cooldown here too, and nothing counts before `ready`.
   */
  #onEvent(ev: VisionEvent): void {
    if (this.#camera !== 'on') return;
    const now = this.#now();
    switch (ev.kind) {
      case 'chegou': {
        if (this.#present || now - this.#lastPresenceAt < ARRIVE_MIN_GAP_MS) return;
        this.#lastPresenceAt = now;
        this.#present = true;
        // away = from the last time the user was seen (main's record) to the start of the face run that became this arrival
        const lastSeen = this.#prefs.lastSeenAt;
        const awayMs = lastSeen !== undefined ? Math.max(0, now - ARRIVE_AFTER_MS - lastSeen) : undefined;
        this.#savePrefs({ lastSeenAt: now });
        const hours = awayMs !== undefined ? Math.floor(awayMs / 3_600_000) : undefined;
        this.#audit({ action: 'chegou', ...(hours !== undefined ? { awayHours: Math.min(hours, 8760) } : {}) });
        if (awayMs !== undefined) {
          try {
            this.#o.arrival(awayMs);
          } catch (e) {
            this.#o.log('vision: arrival routine failed', { error: errText(e) });
          }
        }
        return;
      }
      case 'saiu':
        if (!this.#present || now - this.#lastPresenceAt < LEAVE_MIN_GAP_MS) return;
        this.#lastPresenceAt = now;
        this.#present = false;
        // the face was last seen LEAVE_AFTER_MS before the window decided the user left
        this.#savePrefs({ lastSeenAt: now - LEAVE_AFTER_MS });
        this.#audit({ action: 'saiu' });
        return;
      case 'rosto': {
        // the window is untrusted: a position is a number in [-1, 1] (the schema), at most one per LOOK_MIN_GAP_MS, only for the HUD (nothing else hears it)
        if (now - this.#lastLookAt < LOOK_MIN_GAP_MS) return;
        this.#lastLookAt = now;
        this.#o.send({ type: 'hud_look', x: ev.x });
        return;
      }
      case 'gesto':
        // one gesture per cooldown, whatever the window claims
        if (now - this.#lastGestureAt < GESTURE_COOLDOWN_MS) return;
        this.#lastGestureAt = now;
        // the open palm also freezes the HUD's animation for a moment (only the HUD window receives this)
        if (ev.gesture === 'Open_Palm') this.#o.send({ type: 'hud_palm' });
        void handleGesture(
          ev.gesture,
          // a thumbs-up judged before the pending list is known is a refusal (fail closed)
          this.#cardsReady ? this.#cards : new PendingCards(() => this.#now()),
          {
            hush: () => this.#o.hush(),
            listen: () => this.#o.listen(),
            confirm: (n) => this.#o.confirm(n),
            notice: (text) => this.#setNotice(text),
            audit: (gesture, effect) => this.#audit({ action: 'gesture', gesture, effect }),
          },
        ).catch((e) => this.#o.log('vision: gesture failed', { error: errText(e) }));
        return;
    }
  }

  /** Its own slot and timer: a gesture notice never replaces it; it stays 60 s or until the next look. */
  #setLookNotice(text: string): void {
    this.#lookNoticeValue = { id: ++this.#noticeSeq, text, at: this.#now() };
    if (this.#lookNoticeTimer) clearTimeout(this.#lookNoticeTimer);
    this.#lookNoticeTimer = setTimeout(() => {
      this.#lookNoticeValue = undefined;
      this.#emit();
    }, LOOK_NOTICE_MS);
    this.#emit();
  }

  #setNotice(text: string): void {
    this.#notice = { id: ++this.#noticeSeq, text };
    if (this.#noticeTimer) clearTimeout(this.#noticeTimer);
    this.#noticeTimer = setTimeout(() => {
      this.#notice = undefined;
      this.#emit();
    }, NOTICE_MS);
    this.#emit();
  }

  /** Serialized (one write after the other, in order) and atomic (tmp file + rename): a crash never leaves half a file. */
  #savePrefs(patch: Partial<Prefs>): void {
    this.#prefs = { ...this.#prefs, ...patch };
    const data = JSON.stringify(this.#prefs);
    this.#saving = this.#saving
      .then(async () => {
        await fs.promises.mkdir(path.dirname(this.#prefsFile), { recursive: true });
        const tmp = `${this.#prefsFile}.tmp`;
        await fs.promises.writeFile(tmp, data, 'utf8');
        await renameOver(tmp, this.#prefsFile);
      })
      .catch((e) => this.#o.log('vision: saving the settings failed', { error: errText(e) }));
  }

  #audit(detail: DesktopEventDetail['vision']): void {
    if (this.#auditQueue.length >= AUDIT_QUEUE_MAX) this.#auditQueue.shift();
    this.#auditQueue.push(detail);
    if (this.#connected) void this.#flushAudit();
  }

  async #flushAudit(): Promise<void> {
    if (this.#flushing) return;
    this.#flushing = true;
    try {
      while (this.#auditQueue.length > 0 && this.#connected) {
        const d = this.#auditQueue[0]!;
        try {
          await this.#o.audit(d);
        } catch (e) {
          this.#o.log('vision: audit failed', { error: errText(e) });
          return;
        }
        this.#auditQueue.shift();
      }
    } finally {
      this.#flushing = false;
    }
  }

  #emit(): void {
    if (this.#closed) return;
    this.#o.onChange?.();
    const state = this.state;
    const key = JSON.stringify(state);
    if (key === this.#lastEmitted) return;
    if (this.#o.send({ type: 'vision_state', state })) this.#lastEmitted = key;
  }
}
