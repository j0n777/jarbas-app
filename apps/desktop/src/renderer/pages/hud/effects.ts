import type { Effects3D } from '../../../shared/ipc';
import { effectiveEffects3d } from '../../orb/effects3d';

/*
 * The HUD's effects (Modo Jarvis, phase 3) as pure rules: what each "Efeitos 3D" level allows, the boot timeline, the pulse
 * lines, the lean toward the face and the palm freeze. The canvas drawing and the WebGL core only apply these numbers.
 */

/** What an effects level switches on. `desligado`: nothing (a static 2D ring, no grid, no particles, no boot, no sounds). */
export interface EffectsPlan {
  /** The three.js core (else the static 2D ring). */
  core3d: boolean;
  boot: boolean;
  pulses: boolean;
  grid: boolean;
  /** Particles of the background (0: none). */
  particles: number;
  /** The background follows the mouse a little. */
  parallax: boolean;
  /** The core leans toward the face; the open palm freezes the animation. */
  camera: boolean;
  /** The sounds toggle is offered (the sounds themselves stay off until the user turns them on). */
  sounds: boolean;
}

export const NO_EFFECTS: EffectsPlan = { core3d: false, boot: false, pulses: false, grid: false, particles: 0, parallax: false, camera: false, sounds: false };

/** `reducedMotion` (the system's "reduce motion") makes `ligado` behave as `leve`, like the orb does. */
export function effectsPlan(saved: Effects3D, reducedMotion: boolean): EffectsPlan {
  const mode = effectiveEffects3d(saved, reducedMotion);
  if (mode === 'desligado') return NO_EFFECTS;
  if (mode === 'leve') return { core3d: true, boot: false, pulses: true, grid: true, particles: 24, parallax: false, camera: true, sounds: true };
  return { core3d: true, boot: true, pulses: true, grid: true, particles: 70, parallax: true, camera: true, sounds: true };
}

// ---- boot sequence ----

/** The whole opening takes this long at most, and a click skips it. */
export const BOOT_MS = 2400;

/**
 * Where the opening is at `elapsed` ms: `core` (0…1: the core assembles over the first 55%), and the panels fly in one after
 * the other in the rest (`panel(i)` is 0…1 for the i-th of `n`). After BOOT_MS everything is 1.
 */
export function bootProgress(elapsed: number): { done: boolean; core: number; panel(i: number, n: number): number } {
  const e = Math.max(0, elapsed);
  const clamp = (x: number) => Math.min(1, Math.max(0, x));
  const done = e >= BOOT_MS;
  return {
    done,
    core: done ? 1 : clamp(e / (BOOT_MS * 0.55)),
    panel: (i, n) => {
      if (done) return 1;
      const span = BOOT_MS * 0.4;
      const start = BOOT_MS * 0.45 + (n <= 1 ? 0 : (i / (n - 1)) * (BOOT_MS * 0.15));
      return clamp((e - start) / span);
    },
  };
}

/** ease-out cubic */
export const easeOut = (x: number): number => 1 - (1 - Math.min(1, Math.max(0, x))) ** 3;

// ---- pulses (core → a session's panel) ----

export const PULSE_MS = 1100;
/** A session's pulses are at most this often (a chatty session must not turn the screen into a laser show). */
export const PULSE_GAP_MS = 400;
export const PULSE_MAX = 8;

export interface Pulse {
  sessionId: string;
  at: number;
}

/** Keeps the live pulses and decides which events start one. */
export class PulseTracker {
  #pulses: Pulse[] = [];
  readonly #last = new Map<string, number>();
  readonly #status = new Map<string, string>();

  /** A session's status in a `session_update`: a change (not the first sighting) pulses. */
  onStatus(sessionId: string, status: string, now: number): boolean {
    const prev = this.#status.get(sessionId);
    this.#status.set(sessionId, status);
    return prev !== undefined && prev !== status && this.#add(sessionId, now);
  }

  /** The brain sent the session something, or the session did something that is not plain output (a tool, a permission, an end). */
  onActivity(sessionId: string, now: number): boolean {
    return this.#add(sessionId, now);
  }

  #add(sessionId: string, now: number): boolean {
    if (now - (this.#last.get(sessionId) ?? -Infinity) < PULSE_GAP_MS) return false;
    this.#last.set(sessionId, now);
    this.#pulses = [...this.#pulses.filter((p) => now - p.at < PULSE_MS), { sessionId, at: now }].slice(-PULSE_MAX);
    return true;
  }

  /** The pulses still travelling at `now`, each with its progress 0…1. */
  live(now: number): { sessionId: string; t: number }[] {
    this.#pulses = this.#pulses.filter((p) => now - p.at < PULSE_MS);
    return this.#pulses.map((p) => ({ sessionId: p.sessionId, t: (now - p.at) / PULSE_MS }));
  }

  forget(sessionId: string): void {
    this.#status.delete(sessionId);
    this.#last.delete(sessionId);
    this.#pulses = this.#pulses.filter((p) => p.sessionId !== sessionId);
  }
}

// ---- camera: lean and freeze ----

export const FREEZE_MS = 2000;
/** The lean fades back to centre when no position arrived for this long (the face left or the camera went off). */
export const LOOK_STALE_MS = 3000;

export interface CameraState {
  x: number;
  at: number;
  freezeUntil: number;
}

export const IDLE_CAMERA: CameraState = { x: 0, at: Number.NEGATIVE_INFINITY, freezeUntil: 0 };

export const cameraLook = (c: CameraState, x: number, now: number): CameraState => ({ ...c, x: Math.min(1, Math.max(-1, Number.isFinite(x) ? x : 0)), at: now });
export const cameraPalm = (c: CameraState, now: number): CameraState => ({ ...c, freezeUntil: now + FREEZE_MS });
/** The lean to apply: the last position, or centre once it is stale. */
export const leanOf = (c: CameraState, now: number): number => (now - c.at > LOOK_STALE_MS ? 0 : c.x);
export const frozenAt = (c: CameraState, now: number): boolean => now < c.freezeUntil;

// ---- parallax ----

/** The background's offset in px for a mouse position (0…1 of the screen each axis); far layers move less. */
export function parallaxOffset(mouse: { x: number; y: number }, depth: number, maxPx = 18): { x: number; y: number } {
  const k = Math.min(1, Math.max(0, depth)) * maxPx;
  return { x: (Math.min(1, Math.max(0, mouse.x)) - 0.5) * 2 * k, y: (Math.min(1, Math.max(0, mouse.y)) - 0.5) * 2 * k };
}
