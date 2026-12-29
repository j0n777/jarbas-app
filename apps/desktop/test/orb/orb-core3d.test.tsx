// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Core3DProps } from '../../src/renderer/orb/Core3D';
import { OrbStage } from '../../src/renderer/orb/Orb';
import { effectiveEffects3d, onEffects3dMessage, qualityOf, resetEffects3d } from '../../src/renderer/orb/effects3d';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The WebGL canvas does not exist in jsdom: Core3D is replaced by a stub that records its props and lets the test play "first frame" / "WebGL failed". */
const seen: Core3DProps[] = [];
vi.mock('../../src/renderer/orb/Core3D', () => ({
  Core3D: (p: Core3DProps) => {
    seen.push(p);
    return <canvas data-testid="core3d" />;
  },
}));
const last = () => seen[seen.length - 1]!;

function reducedMotion(on: boolean) {
  window.matchMedia = ((q: string) => ({ matches: on && q.includes('reduce'), media: q, addEventListener: () => {}, removeEventListener: () => {} })) as never;
}

beforeEach(() => {
  seen.length = 0;
  reducedMotion(false);
});
afterEach(() => {
  cleanup();
  resetEffects3d();
});

const stage = (state: 'listening' | 'idle' = 'listening') => <OrbStage state={state} line={{ who: 'none' }} level={0.5} />;
const css = (c: HTMLElement) => c.querySelector('.jd-reactor-stage');
const core = (c: HTMLElement) => c.querySelector('[data-testid="core3d"]');

describe('OrbStage with "Efeitos 3D"', () => {
  it('ligado (the default): mounts Core3D with the state, level and full quality; the CSS reactor stays until the first frame, then gives way', () => {
    const r = render(stage());
    expect(core(r.container)).not.toBeNull();
    expect(last()).toMatchObject({ state: 'listening', level: 0.5, quality: 'full', maxFps: 30 });
    expect(css(r.container)).not.toBeNull();
    act(() => last().onReady?.());
    expect(css(r.container)).toBeNull();
    expect(core(r.container)).not.toBeNull();
    expect(r.container.querySelector('.jo-stage')?.hasAttribute('data-core3d')).toBe(true);
    // the click/aria/glyph/spectrum parts are untouched by the 3D core
    expect(r.container.querySelector('.jo-glyph')?.getAttribute('data-glyph')).toBe('mic');
    expect(r.container.querySelectorAll('.jo-bar').length).toBeGreaterThan(0);
  });

  it('the state reaches Core3D as props (no remount)', () => {
    const r = render(stage('idle'));
    const first = core(r.container);
    r.rerender(stage('listening'));
    expect(last().state).toBe('listening');
    expect(core(r.container)).toBe(first);
  });

  it('Core3D reports a failure → the CSS orb, exactly as before, and no 3D', () => {
    const r = render(stage());
    act(() => last().onFail?.());
    expect(core(r.container)).toBeNull();
    expect(css(r.container)).not.toBeNull();
    expect(r.container.querySelector('.jo-stage')?.hasAttribute('data-core3d')).toBe(false);
    expect(r.container.querySelector('.jo-glyph')?.getAttribute('data-glyph')).toBe('mic');
  });

  it('a failure after the first frame (context lost) also falls back to the CSS orb', () => {
    const r = render(stage());
    act(() => last().onReady?.());
    expect(css(r.container)).toBeNull();
    act(() => last().onFail?.());
    expect(core(r.container)).toBeNull();
    expect(css(r.container)).not.toBeNull();
  });

  it('desligado (main\'s appearance message): no Core3D at all, the CSS orb; leve: light quality', () => {
    const r = render(stage());
    expect(last().quality).toBe('full');
    act(() => onEffects3dMessage({ type: 'appearance', mode: 'canvas', effects3d: 'leve' }));
    expect(last().quality).toBe('light');
    act(() => onEffects3dMessage({ type: 'appearance', mode: 'canvas', effects3d: 'desligado' }));
    expect(core(r.container)).toBeNull();
    expect(css(r.container)).not.toBeNull();
    // a message without the field, or about something else, changes nothing
    act(() => onEffects3dMessage({ type: 'appearance', mode: 'canvas' }));
    act(() => onEffects3dMessage({ type: 'conn', state: 'open' }));
    expect(core(r.container)).toBeNull();
    act(() => onEffects3dMessage({ type: 'appearance', mode: 'canvas', effects3d: 'ligado' }));
    expect(core(r.container)).not.toBeNull();
  });

  it('a settings change re-attempts 3D: after a failure, ligado → leve and desligado → ligado mount Core3D again (still pending until its first frame)', () => {
    const r = render(stage());
    act(() => last().onFail?.());
    expect(core(r.container)).toBeNull();
    act(() => onEffects3dMessage({ type: 'appearance', mode: 'canvas', effects3d: 'leve' }));
    expect(core(r.container)).not.toBeNull();
    expect(last().quality).toBe('light');
    expect(css(r.container)).not.toBeNull();
    act(() => last().onReady?.());
    expect(css(r.container)).toBeNull();
    act(() => onEffects3dMessage({ type: 'appearance', mode: 'canvas', effects3d: 'desligado' }));
    act(() => onEffects3dMessage({ type: 'appearance', mode: 'canvas', effects3d: 'ligado' }));
    expect(core(r.container)).not.toBeNull();
    expect(last().quality).toBe('full');
    // not ready again until the new core draws its first frame
    expect(css(r.container)).not.toBeNull();
  });

  it('a genuine failure under the new setting still falls back to the CSS orb', () => {
    const r = render(stage());
    act(() => onEffects3dMessage({ type: 'appearance', mode: 'canvas', effects3d: 'leve' }));
    act(() => last().onFail?.());
    expect(core(r.container)).toBeNull();
    expect(css(r.container)).not.toBeNull();
  });

  it('"reduzir movimento" turns ligado into leve; desligado stays desligado', () => {
    reducedMotion(true);
    const r = render(stage());
    expect(last().quality).toBe('light');
    act(() => onEffects3dMessage({ type: 'appearance', mode: 'canvas', effects3d: 'desligado' }));
    expect(core(r.container)).toBeNull();
  });
});

describe('effects3d helpers', () => {
  it('effectiveEffects3d / qualityOf', () => {
    expect(effectiveEffects3d('ligado', false)).toBe('ligado');
    expect(effectiveEffects3d('ligado', true)).toBe('leve');
    expect(effectiveEffects3d('leve', true)).toBe('leve');
    expect(effectiveEffects3d('desligado', true)).toBe('desligado');
    expect(qualityOf('ligado')).toBe('full');
    expect(qualityOf('leve')).toBe('light');
  });
});
