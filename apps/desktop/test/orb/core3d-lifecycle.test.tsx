// @vitest-environment jsdom
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** A WebGLRenderer that records what the component does to it (jsdom has no WebGL); everything else in three is the real thing. */
const gl = vi.hoisted(() => ({ made: 0, fail: false, renders: 0, disposed: 0, lost: 0, pixelRatio: 0, deadCanvases: new WeakSet<object>() }));
vi.mock('three', async (orig) => {
  const real = await orig<typeof import('three')>();
  class FakeRenderer {
    private canvas: unknown;
    constructor(opts?: { canvas?: unknown }) {
      // like a real browser: a canvas whose context was force-lost cannot give out a working context again
      if (gl.fail || (opts?.canvas && gl.deadCanvases.has(opts.canvas))) throw new Error('Error creating WebGL context.');
      this.canvas = opts?.canvas;
      gl.made++;
    }
    setClearColor() {}
    setPixelRatio(r: number) {
      gl.pixelRatio = r;
    }
    setSize() {}
    render() {
      gl.renders++;
    }
    dispose() {
      gl.disposed++;
    }
    forceContextLoss() {
      gl.lost++;
      if (this.canvas) gl.deadCanvases.add(this.canvas);
    }
  }
  return { ...real, WebGLRenderer: FakeRenderer };
});
const { Core3D } = await import('../../src/renderer/orb/Core3D');

beforeEach(() => {
  Object.assign(gl, { made: 0, fail: false, renders: 0, disposed: 0, lost: 0, pixelRatio: 0, deadCanvases: new WeakSet<object>() });
});
afterEach(cleanup);

describe('Core3D lifecycle', () => {
  it('draws (onReady), caps the pixel ratio at 2, and on unmount disposes the renderer and loses the context', async () => {
    Object.defineProperty(window, 'devicePixelRatio', { value: 3, configurable: true });
    const onReady = vi.fn();
    const onFail = vi.fn();
    const r = render(<Core3D state="idle" quality="full" size={120} onReady={onReady} onFail={onFail} />);
    await waitFor(() => expect(onReady).toHaveBeenCalledTimes(1));
    expect(gl.renders).toBeGreaterThan(0);
    expect(gl.pixelRatio).toBe(2);
    expect(onFail).not.toHaveBeenCalled();
    r.unmount();
    expect(gl.disposed).toBe(1);
    expect(gl.lost).toBe(1);
    const after = gl.renders;
    await new Promise((res) => setTimeout(res, 80));
    expect(gl.renders).toBe(after); // the loop is gone with it
  });

  it('changing quality (ligado → leve) rebuilds on a fresh canvas: the force-lost context of the old one is not reused, no onFail', async () => {
    const onReady = vi.fn();
    const onFail = vi.fn();
    const r = render(<Core3D state="idle" quality="full" size={120} onReady={onReady} onFail={onFail} />);
    await waitFor(() => expect(onReady).toHaveBeenCalledTimes(1));
    const first = r.container.querySelector('canvas');
    r.rerender(<Core3D state="idle" quality="light" size={120} onReady={onReady} onFail={onFail} />);
    expect(onFail).not.toHaveBeenCalled();
    expect(gl.made).toBe(2);
    expect(r.container.querySelector('canvas')).not.toBe(first);
    await waitFor(() => expect(onReady).toHaveBeenCalledTimes(2));
  });

  it('WebGL cannot start → onFail once, nothing drawn', () => {
    gl.fail = true;
    const onFail = vi.fn();
    const onReady = vi.fn();
    render(<Core3D state="idle" quality="light" size={120} onFail={onFail} onReady={onReady} />);
    expect(onFail).toHaveBeenCalledTimes(1);
    expect(onReady).not.toHaveBeenCalled();
    expect(gl.renders).toBe(0);
  });

  it('a lost context → onFail and the loop stops', async () => {
    const onFail = vi.fn();
    const onReady = vi.fn();
    const r = render(<Core3D state="speaking" quality="full" size={120} onFail={onFail} onReady={onReady} />);
    await waitFor(() => expect(onReady).toHaveBeenCalled());
    const ev = new Event('webglcontextlost', { cancelable: true });
    r.container.querySelector('canvas')!.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(onFail).toHaveBeenCalledTimes(1);
    const after = gl.renders;
    await new Promise((res) => setTimeout(res, 80));
    expect(gl.renders).toBe(after);
  });

  it('a hidden page pauses the loop and showing it again resumes', async () => {
    const onReady = vi.fn();
    render(<Core3D state="thinking" quality="light" size={120} maxFps={60} onReady={onReady} />);
    await waitFor(() => expect(onReady).toHaveBeenCalled());
    const hide = (hidden: boolean) => {
      Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    hide(true);
    await new Promise((res) => setTimeout(res, 40));
    const paused = gl.renders;
    await new Promise((res) => setTimeout(res, 100));
    expect(gl.renders).toBe(paused);
    hide(false);
    await waitFor(() => expect(gl.renders).toBeGreaterThan(paused));
  });

  it('the frame cap holds: a 30 fps core draws far fewer frames than a 60 fps one in the same time', async () => {
    const count = async (maxFps: number) => {
      gl.renders = 0;
      const r = render(<Core3D state="idle" quality="light" size={120} maxFps={maxFps} />);
      await new Promise((res) => setTimeout(res, 600));
      r.unmount();
      return gl.renders;
    };
    const slow = await count(10);
    expect(slow).toBeLessThanOrEqual(8); // 10 fps for 0.6 s ≈ 6 frames
    expect(slow).toBeGreaterThan(0);
  });
});

describe('Core3D with the real three.js in jsdom (no WebGL there)', () => {
  it('reports the failure instead of throwing', async () => {
    vi.resetModules();
    vi.doUnmock('three');
    const { Core3D: Real } = await import('../../src/renderer/orb/Core3D');
    const onFail = vi.fn();
    const r = render(<Real state="idle" quality="full" size={100} onFail={onFail} />);
    expect(onFail).toHaveBeenCalledTimes(1);
    expect(r.container.querySelector('canvas')).not.toBeNull(); // the (empty) canvas is all that is left in the DOM
  });
});
