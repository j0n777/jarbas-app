/**
 * Pure mapping of the orb's state to the parameters of the 3D reactor core (Core3D.tsx): (state, mic level, time,
 * quality) → colour, ring speeds, pulse, particle count, glow. No three.js, no DOM: everything here runs under vitest.
 * Deterministic in its inputs, so the component only applies the numbers it gets.
 */
import type { ReactorState } from '../dock/model';

/** The orb's states plus the two the HUD shows: waiting for a confirmation (amber) and muted / voice off (dim). */
export type CoreState = ReactorState | 'confirm' | 'muted';
/** `full`: the extra halo layer and the dense particle field. `light`: one halo, a thin field (reduced motion, weak GPUs). */
export type CoreQuality = 'full' | 'light';

export interface CoreParams {
  /** Main colour (rings, particles, the sphere's rim), 0xRRGGBB. */
  color: number;
  /** The hot colour of the sphere's centre. */
  coreColor: number;
  /** Angular speeds of the three rings, rad/s (signs: turning direction). */
  ringSpeeds: [number, number, number];
  /** Maximum swing of the sphere's scale around 1 (the "pulse amplitude"). */
  pulseAmp: number;
  /** The sphere's scale offset at time `t`: within ±pulseAmp (level-driven part included while listening). */
  pulse: number;
  /** Noise displacement of the sphere's surface, in sphere radii. */
  displacement: number;
  /** Speed of that noise's flow. */
  noiseSpeed: number;
  /** Overall brightness 0…1 (sphere, rings, halo). */
  glow: number;
  /** How many particles are drawn (≤ PARTICLES_MAX[quality]). */
  particleCount: number;
  /** Angular speed of the particle field, rad/s. */
  particleSpeed: number;
  /** The second, wider halo layer (the cheap stand-in for a bloom pass): only in `full`, never while muted. */
  bloom: boolean;
}

/** Allocation size of the particle buffer per quality (the count of a state is a part of it). */
export const PARTICLES_MAX: Record<CoreQuality, number> = { full: 700, light: 220 };

const TAU = Math.PI * 2;
const COLORS = {
  cyan: { color: 0x5fd0ff, core: 0xc9f3ff },
  amber: { color: 0xffb347, core: 0xffe6b0 },
  red: { color: 0xff4b5c, core: 0xffd0d5 },
  dim: { color: 0x4d6f82, core: 0x8aa3b0 },
} as const;

const clamp01 = (x: number) => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);

interface Base {
  palette: (typeof COLORS)[keyof typeof COLORS];
  rings: [number, number, number];
  glow: number;
  displacement: number;
  noiseSpeed: number;
  /** Share of the particle buffer that is drawn. */
  fill: number;
  particleSpeed: number;
}

const BASE: Record<CoreState, Base> = {
  idle: { palette: COLORS.cyan, rings: [0.18, -0.12, 0.09], glow: 0.55, displacement: 0.05, noiseSpeed: 0.25, fill: 0.5, particleSpeed: 0.04 },
  listening: { palette: COLORS.cyan, rings: [0.35, -0.28, 0.2], glow: 0.75, displacement: 0.1, noiseSpeed: 0.6, fill: 0.7, particleSpeed: 0.08 },
  thinking: { palette: COLORS.cyan, rings: [1.9, -2.5, 3.2], glow: 0.85, displacement: 0.12, noiseSpeed: 1.4, fill: 0.9, particleSpeed: 0.3 },
  speaking: { palette: COLORS.cyan, rings: [0.5, -0.4, 0.3], glow: 0.85, displacement: 0.2, noiseSpeed: 1, fill: 0.85, particleSpeed: 0.12 },
  confirm: { palette: COLORS.amber, rings: [0.12, -0.08, 0.06], glow: 0.8, displacement: 0.06, noiseSpeed: 0.3, fill: 0.55, particleSpeed: 0.03 },
  error: { palette: COLORS.red, rings: [0.1, -0.06, 0.05], glow: 0.85, displacement: 0.14, noiseSpeed: 2.2, fill: 0.5, particleSpeed: 0.05 },
  muted: { palette: COLORS.dim, rings: [0.03, -0.02, 0.015], glow: 0.18, displacement: 0.02, noiseSpeed: 0.08, fill: 0.15, particleSpeed: 0.01 },
};

/**
 * `level`: the mic level 0…1 (only `listening` uses it; absent/NaN → 0 and a low breath so it still looks alive).
 * `t`: seconds. `quality`: see CoreQuality.
 */
export function coreParams(state: CoreState, level: number, t: number, quality: CoreQuality): CoreParams {
  const b = BASE[state];
  const lv = clamp01(level);
  const max = PARTICLES_MAX[quality];
  let pulseAmp: number;
  let pulse: number;
  let glow = b.glow;
  let displacement = b.displacement;
  switch (state) {
    case 'idle': // breathes slowly (0.25 Hz)
      pulseAmp = 0.03;
      pulse = pulseAmp * Math.sin(TAU * 0.25 * t);
      break;
    case 'listening': // the level pushes the sphere out; a faint breath keeps it alive at silence
      pulseAmp = 0.05 + 0.17 * lv;
      pulse = 0.04 * Math.sin(TAU * 0.9 * t) + 0.17 * lv * (0.75 + 0.25 * Math.sin(TAU * 4 * t));
      pulse = Math.min(pulseAmp, Math.max(-pulseAmp, pulse));
      glow = Math.min(1, b.glow + 0.25 * lv);
      displacement = b.displacement + 0.22 * lv;
      break;
    case 'thinking': // restless, small
      pulseAmp = 0.035;
      pulse = pulseAmp * Math.sin(TAU * 1.6 * t);
      break;
    case 'speaking': // waves in a voice-shaped rhythm (two beating sines)
      pulseAmp = 0.11;
      pulse = pulseAmp * Math.sin(TAU * 3.1 * t) * (0.6 + 0.4 * Math.sin(TAU * 0.8 * t + 1.1));
      break;
    case 'confirm': // a slow, insistent beat
      pulseAmp = 0.06;
      pulse = pulseAmp * Math.sin(TAU * 0.9 * t);
      break;
    case 'error': // a nervous flicker
      pulseAmp = 0.05;
      pulse = pulseAmp * Math.sin(TAU * 5.5 * t) * Math.sin(TAU * 0.7 * t);
      break;
    case 'muted':
      pulseAmp = 0;
      pulse = 0;
      break;
  }
  return {
    color: b.palette.color,
    coreColor: b.palette.core,
    ringSpeeds: [...b.rings],
    pulseAmp,
    pulse,
    displacement,
    noiseSpeed: b.noiseSpeed,
    glow,
    particleCount: Math.round(max * b.fill),
    particleSpeed: b.particleSpeed,
    bloom: quality === 'full' && state !== 'muted',
  };
}
