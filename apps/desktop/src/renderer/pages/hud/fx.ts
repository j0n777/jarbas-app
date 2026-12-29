import { parallaxOffset } from './effects';

/*
 * The HUD's 2D canvas effects: the background (grid + particles with mouse parallax) and the pulse lines from the core to a
 * session's panel. Drawing only; what is allowed (and how many particles) comes from effects.ts.
 */

const CYAN = '95, 208, 255';
const GRID = 64;

/** mulberry32: a tiny seeded generator so the particle field is the same on every start (and testable). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Particle {
  x: number;
  y: number;
  r: number;
  vx: number;
  vy: number;
  depth: number;
  phase: number;
}

export function makeParticles(n: number, seed = 7): Particle[] {
  const r = rng(seed);
  return Array.from({ length: n }, () => ({ x: r(), y: r(), r: 0.6 + r() * 1.6, vx: (r() - 0.5) * 0.004, vy: (r() - 0.5) * 0.004, depth: 0.2 + r() * 0.8, phase: r() * Math.PI * 2 }));
}

export interface BackgroundOptions {
  grid: boolean;
  parallax: boolean;
  /** Seconds since the start (frozen: the caller stops advancing it). */
  t: number;
  /** The seconds this frame advanced (0 while frozen). */
  dt: number;
  mouse: { x: number; y: number };
}

/** Draws one background frame; `particles` are advanced in place. Sizes are CSS pixels (the context is already scaled). */
export function drawBackground(g: CanvasRenderingContext2D, w: number, h: number, particles: Particle[], o: BackgroundOptions): void {
  g.clearRect(0, 0, w, h);
  if (o.grid) {
    const off = o.parallax ? parallaxOffset(o.mouse, 0.5, 14) : { x: 0, y: 0 };
    const ox = (((off.x + o.t * 3) % GRID) + GRID) % GRID;
    const oy = (((off.y + o.t * 2) % GRID) + GRID) % GRID;
    g.lineWidth = 1;
    g.strokeStyle = `rgba(${CYAN}, 0.06)`;
    g.beginPath();
    for (let x = ox - GRID; x < w + GRID; x += GRID) {
      g.moveTo(Math.round(x) + 0.5, 0);
      g.lineTo(Math.round(x) + 0.5, h);
    }
    for (let y = oy - GRID; y < h + GRID; y += GRID) {
      g.moveTo(0, Math.round(y) + 0.5);
      g.lineTo(w, Math.round(y) + 0.5);
    }
    g.stroke();
    // a soft vignette keeps the grid away from the edges and the core
    const v = g.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.2, w / 2, h / 2, Math.max(w, h) * 0.7);
    v.addColorStop(0, 'rgba(3, 7, 12, 0)');
    v.addColorStop(1, 'rgba(3, 7, 12, 0.85)');
    g.fillStyle = v;
    g.fillRect(0, 0, w, h);
  }
  for (const p of particles) {
    p.x = (p.x + p.vx * o.dt + 1) % 1;
    p.y = (p.y + p.vy * o.dt + 1) % 1;
    const off = o.parallax ? parallaxOffset(o.mouse, p.depth, 30) : { x: 0, y: 0 };
    const a = 0.25 + 0.35 * (0.5 + 0.5 * Math.sin(o.t * 0.9 + p.phase));
    g.fillStyle = `rgba(${CYAN}, ${(a * p.depth).toFixed(3)})`;
    g.beginPath();
    g.arc(p.x * w + off.x, p.y * h + off.y, p.r * (0.6 + p.depth), 0, Math.PI * 2);
    g.fill();
  }
}

export interface PulseLine {
  from: { x: number; y: number };
  to: { x: number; y: number };
  /** 0…1 along the line's life. */
  t: number;
  color?: string;
}

/** The pulse lines: a faint curve core → panel, and a bright head with a short trail travelling along it. */
export function drawPulses(g: CanvasRenderingContext2D, w: number, h: number, lines: readonly PulseLine[]): void {
  g.clearRect(0, 0, w, h);
  for (const l of lines) {
    const mx = (l.from.x + l.to.x) / 2;
    const my = (l.from.y + l.to.y) / 2 - 30;
    const rgb = l.color ?? CYAN;
    const fade = l.t < 0.8 ? 1 : 1 - (l.t - 0.8) / 0.2;
    g.lineWidth = 1.5;
    g.strokeStyle = `rgba(${rgb}, ${(0.25 * fade).toFixed(3)})`;
    g.beginPath();
    g.moveTo(l.from.x, l.from.y);
    g.quadraticCurveTo(mx, my, l.to.x, l.to.y);
    g.stroke();
    const head = Math.min(1, l.t / 0.75);
    for (let i = 0; i < 6; i++) {
      const u = Math.max(0, head - i * 0.035);
      const x = (1 - u) * (1 - u) * l.from.x + 2 * (1 - u) * u * mx + u * u * l.to.x;
      const y = (1 - u) * (1 - u) * l.from.y + 2 * (1 - u) * u * my + u * u * l.to.y;
      g.fillStyle = `rgba(${rgb}, ${(((1 - i / 6) * 0.9) * fade).toFixed(3)})`;
      g.beginPath();
      g.arc(x, y, 3.2 - i * 0.4, 0, Math.PI * 2);
      g.fill();
    }
  }
}
