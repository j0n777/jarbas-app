import { useEffect, useRef } from 'react';
import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  Color,
  Group,
  IcosahedronGeometry,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  Points,
  PointsMaterial,
  Scene,
  ShaderMaterial,
  Sprite,
  SpriteMaterial,
  TorusGeometry,
  WebGLRenderer,
} from 'three';
import { type CoreQuality, type CoreState, PARTICLES_MAX, coreParams } from './core3d-params';
import { followEnergy } from './model';

export interface Core3DProps {
  /** The orb's state (plus `confirm` / `muted` for the HUD). */
  state: CoreState;
  /** Mic level 0…1 (only `listening` uses it). */
  level?: number | undefined;
  quality: CoreQuality;
  /** CSS pixels of the square the core is drawn in; absent → it fills its parent (measured, re-measured on resize). */
  size?: number | undefined;
  /** Frame cap; absent → 30 fps for a small core (the island, ≤ 260 px), 60 for a large one (the HUD). */
  maxFps?: number | undefined;
  /** The first frame was drawn: the caller may hide the CSS drawing underneath. */
  onReady?: (() => void) | undefined;
  /** The whole core leans toward this side, -1 (left) … 1 (right), smoothly (the HUD, with the camera on). Absent or 0: facing front. */
  tilt?: number | undefined;
  /** True: the animation holds still (time stops, the last frame stays); the HUD's open-palm freeze. */
  frozen?: boolean | undefined;
  /** WebGL could not start, or its context was lost: the component draws nothing and the caller shows the CSS orb. */
  onFail?: (() => void) | undefined;
}

/** Above this many CSS pixels the core counts as "large" (HUD) and may run at 60 fps. */
const LARGE_PX = 260;

const SPHERE_VERT = /* glsl */ `
uniform float uTime;
uniform float uDisp;
uniform float uNoiseSpeed;
varying vec3 vNormal;
varying vec3 vView;
varying float vNoise;

float hash(vec3 p) {
  p = fract(p * 0.3183099 + vec3(0.1, 0.2, 0.3));
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float vnoise(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(mix(hash(i), hash(i + vec3(1, 0, 0)), f.x), mix(hash(i + vec3(0, 1, 0)), hash(i + vec3(1, 1, 0)), f.x), f.y),
    mix(mix(hash(i + vec3(0, 0, 1)), hash(i + vec3(1, 0, 1)), f.x), mix(hash(i + vec3(0, 1, 1)), hash(i + vec3(1, 1, 1)), f.x), f.y),
    f.z);
}
void main() {
  float n = vnoise(normal * 2.2 + vec3(0.0, uTime * uNoiseSpeed, uTime * uNoiseSpeed * 0.6));
  vNoise = n;
  vec3 p = position + normal * (n - 0.5) * uDisp * 2.0;
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  vNormal = normalize(normalMatrix * normal);
  vView = normalize(-mv.xyz);
  gl_Position = projectionMatrix * mv;
}
`;

const SPHERE_FRAG = /* glsl */ `
uniform vec3 uColor;
uniform vec3 uCore;
uniform float uGlow;
varying vec3 vNormal;
varying vec3 vView;
varying float vNoise;
void main() {
  float facing = clamp(dot(normalize(vNormal), normalize(vView)), 0.0, 1.0);
  float fresnel = pow(1.0 - facing, 2.4);
  vec3 col = mix(uCore, uColor, smoothstep(0.0, 0.9, 1.0 - facing)) * (0.55 + 0.9 * vNoise);
  float a = clamp((0.35 + 0.9 * fresnel) * uGlow, 0.0, 1.0);
  gl_FragColor = vec4(col * (0.6 + 0.8 * fresnel), a);
}
`;

/** A soft round blob as a texture (particles and halos): drawn once on a 2D canvas, no network. */
function blobTexture(): CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  if (g) {
    const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    grad.addColorStop(0, 'rgba(255,255,255,1)');
    grad.addColorStop(0.35, 'rgba(255,255,255,0.35)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, 64, 64);
  }
  return new CanvasTexture(c);
}

/** Particle positions on shells around the sphere (radius 1.0…1.8), random but fixed. */
function particlePositions(n: number): Float32Array {
  const a = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const r = 1 + Math.random() * 0.8;
    const th = Math.random() * Math.PI * 2;
    const ph = Math.acos(2 * Math.random() - 1);
    a[i * 3] = r * Math.sin(ph) * Math.cos(th);
    a[i * 3 + 1] = r * Math.cos(ph);
    a[i * 3 + 2] = r * Math.sin(ph) * Math.sin(th);
  }
  return a;
}

/**
 * The JARVIS reactor core in WebGL: a sphere with a fresnel + noise shader, three rings turning on different axes, a
 * particle field and additive halos (a second, wider one in `full` quality stands in for a bloom pass: a real
 * post-processing pass would not keep the canvas transparent). Transparent canvas, pixel ratio ≤ 2, frames capped
 * (30/60), the loop sleeps while the page is hidden or the canvas is off screen, and everything is disposed on unmount.
 * `state` / `level` are read every frame from refs: changing them never rebuilds the scene (only `quality` does).
 */
export function Core3D({ state, level, quality, size, maxFps, tilt, frozen, onReady, onFail }: Core3DProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const live = useRef({ state, level, maxFps, size, tilt, frozen });
  live.current = { state, level, maxFps, size, tilt, frozen };
  const cb = useRef({ onReady, onFail });
  cb.current = { onReady, onFail };

  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    let renderer: WebGLRenderer;
    try {
      renderer = new WebGLRenderer({ canvas: el, alpha: true, antialias: quality === 'full', powerPreference: 'low-power' });
    } catch {
      cb.current.onFail?.();
      return;
    }
    let dead = false;
    const fail = () => {
      if (dead) return;
      dead = true;
      stop();
      cb.current.onFail?.();
    };

    renderer.setClearColor(0x000000, 0);
    renderer.setPixelRatio(Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, 2));
    const scene = new Scene();
    const camera = new PerspectiveCamera(40, 1, 0.1, 20);
    camera.position.z = 5;
    const root = new Group();
    scene.add(root);

    const blob = blobTexture();
    const sphereMat = new ShaderMaterial({
      vertexShader: SPHERE_VERT,
      fragmentShader: SPHERE_FRAG,
      transparent: true,
      depthWrite: false,
      blending: AdditiveBlending,
      uniforms: {
        uTime: { value: 0 },
        uDisp: { value: 0.05 },
        uNoiseSpeed: { value: 0.25 },
        uColor: { value: new Color(0x5fd0ff) },
        uCore: { value: new Color(0xc9f3ff) },
        uGlow: { value: 0.6 },
      },
    });
    const sphereGeo = new IcosahedronGeometry(0.62, quality === 'full' ? 5 : 3);
    const sphere = new Mesh(sphereGeo, sphereMat);
    root.add(sphere);

    // three rings on three different axes (radius, tilt about x/y, spin axis)
    const ringGeos: TorusGeometry[] = [];
    const ringMats: MeshBasicMaterial[] = [];
    const rings: Group[] = [];
    const RING_SPEC: ReadonlyArray<{ r: number; tube: number; tx: number; ty: number; axis: 'x' | 'y' | 'z' }> = [
      { r: 1.0, tube: 0.014, tx: 1.15, ty: 0, axis: 'z' },
      { r: 1.25, tube: 0.01, tx: 0.35, ty: 0.9, axis: 'y' },
      { r: 1.5, tube: 0.008, tx: -0.8, ty: -0.5, axis: 'x' },
    ];
    for (const s of RING_SPEC) {
      const geo = new TorusGeometry(s.r, s.tube, 8, quality === 'full' ? 128 : 72);
      const mat = new MeshBasicMaterial({ color: 0x5fd0ff, transparent: true, opacity: 0.7, blending: AdditiveBlending, depthWrite: false });
      const holder = new Group();
      holder.rotation.set(s.tx, s.ty, 0);
      const spinner = new Group();
      spinner.add(new Mesh(geo, mat));
      holder.add(spinner);
      root.add(holder);
      ringGeos.push(geo);
      ringMats.push(mat);
      rings.push(spinner);
    }

    // particles: the buffer is allocated once, `setDrawRange` picks how many show
    const maxP = PARTICLES_MAX[quality];
    const pGeo = new BufferGeometry();
    pGeo.setAttribute('position', new BufferAttribute(particlePositions(maxP), 3));
    const pMat = new PointsMaterial({ color: 0x5fd0ff, size: 0.07, map: blob, transparent: true, opacity: 0.8, blending: AdditiveBlending, depthWrite: false, sizeAttenuation: true });
    const points = new Points(pGeo, pMat);
    root.add(points);

    // additive halos behind everything: one always, a wider second one in `full`
    const halos: Array<{ sprite: Sprite; mat: SpriteMaterial; scale: number; k: number; bloomOnly: boolean }> = [];
    const addHalo = (scale: number, k: number, bloomOnly: boolean) => {
      const mat = new SpriteMaterial({ map: blob, color: 0x5fd0ff, transparent: true, opacity: 0.3, blending: AdditiveBlending, depthWrite: false });
      const sprite = new Sprite(mat);
      sprite.scale.set(scale, scale, 1);
      sprite.position.z = -0.5;
      root.add(sprite);
      halos.push({ sprite, mat, scale, k, bloomOnly });
    };
    addHalo(2.7, 0.55, false);
    if (quality === 'full') addHalo(4.4, 0.28, true);

    const colorTmp = new Color();
    let width = 0;
    let height = 0;
    const resize = () => {
      const w = live.current.size ?? el.clientWidth;
      const h = live.current.size ?? el.clientHeight;
      if (!w || !h || (w === width && h === height)) return;
      width = w;
      height = h;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    };

    let raf = 0;
    let visible = true;
    let last = 0;
    let t = 0;
    let lvl = 0;
    let ready = false;
    let lean = 0;
    const spin = { p: 0 };

    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      const cap = live.current.maxFps ?? (Math.max(width, height) > LARGE_PX ? 60 : 30);
      if (last && now - last < 1000 / cap - 1) return;
      const real = last ? Math.min(0.1, (now - last) / 1000) : 0;
      const dt = live.current.frozen ? 0 : real;
      last = now;
      t += dt;
      // the lean eases toward the target (a quarter turn of the head at most), also while the rest is frozen
      lean += (Math.min(1, Math.max(-1, live.current.tilt ?? 0)) * 0.5 - lean) * (1 - Math.exp(-5 * real));
      root.rotation.y = lean;
      resize();
      if (!width) return;
      lvl = followEnergy(lvl, Math.min(1, Math.max(0, live.current.level ?? 0)), dt);
      const p = coreParams(live.current.state, lvl, t, quality);
      const u = sphereMat.uniforms;
      u.uTime!.value = t;
      u.uDisp!.value = p.displacement;
      u.uNoiseSpeed!.value = p.noiseSpeed;
      (u.uColor!.value as Color).setHex(p.color);
      (u.uCore!.value as Color).setHex(p.coreColor);
      u.uGlow!.value = p.glow;
      sphere.scale.setScalar(1 + p.pulse);
      rings.forEach((r, i) => {
        const axis = RING_SPEC[i]!.axis;
        r.rotation[axis] += p.ringSpeeds[i]! * dt;
        ringMats[i]!.color.setHex(p.color);
        ringMats[i]!.opacity = 0.25 + 0.6 * p.glow;
      });
      spin.p += p.particleSpeed * dt;
      points.rotation.y = spin.p;
      points.rotation.x = spin.p * 0.37;
      pGeo.setDrawRange(0, Math.min(maxP, p.particleCount));
      pMat.color.setHex(p.color);
      pMat.opacity = 0.35 + 0.5 * p.glow;
      colorTmp.setHex(p.color);
      for (const h of halos) {
        h.mat.color.copy(colorTmp);
        const on = !h.bloomOnly || p.bloom;
        h.mat.opacity = on ? h.k * p.glow * (0.8 + 2 * Math.max(0, p.pulse)) : 0;
        h.sprite.scale.setScalar(h.scale * (1 + p.pulse));
      }
      renderer.render(scene, camera);
      if (!ready) {
        ready = true;
        cb.current.onReady?.();
      }
    };
    function start() {
      if (dead || raf || !visible || (typeof document !== 'undefined' && document.hidden)) return;
      last = 0;
      raf = requestAnimationFrame(frame);
    }
    function stop() {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    }
    const onVisibility = () => (document.hidden ? stop() : start());
    document.addEventListener('visibilitychange', onVisibility);
    const io =
      typeof IntersectionObserver === 'function'
        ? new IntersectionObserver((entries) => {
            visible = entries[entries.length - 1]?.isIntersecting ?? true;
            if (visible) start();
            else stop();
          })
        : undefined;
    io?.observe(el);
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : undefined;
    ro?.observe(el);
    const onLost = (e: Event) => {
      e.preventDefault();
      fail();
    };
    el.addEventListener('webglcontextlost', onLost);
    resize();
    start();

    return () => {
      dead = true;
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
      el.removeEventListener('webglcontextlost', onLost);
      io?.disconnect();
      ro?.disconnect();
      sphereGeo.dispose();
      sphereMat.dispose();
      for (const g of ringGeos) g.dispose();
      for (const m of ringMats) m.dispose();
      pGeo.dispose();
      pMat.dispose();
      for (const h of halos) h.mat.dispose();
      blob.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    };
  }, [quality]);

  // keyed by quality: the effect's cleanup force-loses the context, and a canvas whose context was lost cannot give out a working one again
  return <canvas key={quality} ref={canvas} className="jo-core3d" aria-hidden="true" style={size ? { width: size, height: size } : undefined} />;
}
