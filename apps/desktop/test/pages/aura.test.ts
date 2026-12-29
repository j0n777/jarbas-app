// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { auraClass, auraVisible } from '../../src/shared/aura-ipc';
import * as auraClassModule from '../../src/shared/aura-class';
import { WAKE_MS, applyAura, auraUpdate } from '../../src/renderer/pages/aura/aura';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p: string): string => fs.readFileSync(path.join(here, p), 'utf8');

/** The body of the `{ … }` block that starts at the first `{` after `from` (braces balanced). */
function blockAt(css: string, from: number): string {
  const open = css.indexOf('{', from);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}' && --depth === 0) return css.slice(open + 1, i);
  }
  throw new Error('unbalanced css');
}

function allBlocks(css: string, head: string): string[] {
  const out: string[] = [];
  for (let i = css.indexOf(head); i !== -1; i = css.indexOf(head, i + head.length)) out.push(blockAt(css, i));
  return out;
}

describe('auraUpdate (spec §2: state → class; a flash once on the wake)', () => {
  it('maps the state and flags the wake only on entering listening', () => {
    const a = auraUpdate(undefined, { phase: 'sleeping', mic: 'watching' });
    expect(a).toEqual({ state: 'watching', phase: 'sleeping', mic: 'watching', wake: false });
    const b = auraUpdate(a, { phase: 'listening', mic: 'listening' });
    expect(b.state).toBe('listening');
    expect(b.wake).toBe(true);
    const c = auraUpdate(b, { phase: 'listening', mic: 'listening' });
    expect(c.wake).toBe(false);
    const d = auraUpdate(c, { phase: 'thinking', mic: 'watching' });
    expect(d).toMatchObject({ state: 'thinking', wake: false });
    expect(auraUpdate(d, { phase: 'off', mic: 'off' })).toMatchObject({ state: 'off', wake: false });
    // the first state ever being listening is a wake too (the window just appeared)
    expect(auraUpdate(undefined, { phase: 'listening', mic: 'listening' }).wake).toBe(true);
  });

  it('a wake only from sleeping/off/error — a follow-up turn (speaking/thinking → listening) never flashes', () => {
    const at = (phase: 'sleeping' | 'off' | 'error' | 'speaking' | 'thinking') =>
      auraUpdate(auraUpdate(undefined, { phase, mic: phase === 'off' ? 'off' : 'watching' }), { phase: 'listening', mic: 'listening' }).wake;
    expect(at('sleeping')).toBe(true);
    expect(at('off')).toBe(true);
    expect(at('error')).toBe(true);
    expect(at('speaking')).toBe(false);
    expect(at('thinking')).toBe(false);
  });

  it('shares the main process\'s mapping (schema-free module re-exported by aura-ipc)', () => {
    expect(auraClass({ phase: 'error', mic: 'watching' })).toBe('error');
    expect(auraVisible({ phase: 'sleeping', mic: 'off' })).toBe(false);
    expect(auraClass).toBe(auraClassModule.auraClass);
    expect(auraVisible).toBe(auraClassModule.auraVisible);
  });
});

describe('applyAura (DOM only: attributes and one class, never text)', () => {
  afterEach(() => vi.useRealTimers());

  it('sets data-state/phase/mic; re-triggers is-wake on each wake and clears it after WAKE_MS', async () => {
    const root = document.createElement('div');
    applyAura(root, auraUpdate(undefined, { phase: 'sleeping', mic: 'watching' }));
    expect(root.dataset).toMatchObject({ state: 'watching', phase: 'sleeping', mic: 'watching' });
    expect(root.classList.contains('is-wake')).toBe(false);
    applyAura(root, { state: 'listening', phase: 'listening', mic: 'listening', wake: true });
    expect(root.classList.contains('is-wake')).toBe(true);
    expect(root.textContent).toBe('');
    await new Promise((r) => setTimeout(r, WAKE_MS + 50));
    expect(root.classList.contains('is-wake')).toBe(false);
    expect(root.dataset.state).toBe('listening');
  });

  it('two wakes within WAKE_MS: the first timer does not clear the second flash', () => {
    vi.useFakeTimers();
    const root = document.createElement('div');
    const wake = { state: 'listening', phase: 'listening', mic: 'listening', wake: true } as const;
    applyAura(root, wake);
    vi.advanceTimersByTime(WAKE_MS - 100);
    applyAura(root, wake);
    vi.advanceTimersByTime(150); // the first wake's timer would have fired here
    expect(root.classList.contains('is-wake')).toBe(true);
    vi.advanceTimersByTime(WAKE_MS - 150);
    expect(root.classList.contains('is-wake')).toBe(false);
  });
});

describe('the aura page files', () => {
  const css = read('../../src/renderer/pages/aura/aura.css');

  it('the page has no React, no text, no script but its own; the CSS ignores the pointer and has a rule per state', () => {
    const html = read('../../src/renderer/aura.html');
    expect(html).toContain('<div id="aura" class="aura" data-state="off" data-phase="off" data-mic="off"></div>');
    expect(html).toContain('<script type="module" src="./pages/aura/main.ts"></script>');
    expect(html).not.toMatch(/react/i);
    expect(css).toMatch(/html, body \{[^}]*pointer-events: none;/);
    expect(css).toMatch(/background: transparent;/);
    for (const s of ['watching', 'listening', 'thinking', 'speaking', 'error']) expect(css).toContain(`.aura[data-state='${s}']`);
    expect(css).toContain('.aura.is-wake');
    expect(css).toMatch(/prefers-reduced-motion: reduce/);
    const main = read('../../src/renderer/pages/aura/main.ts');
    expect(main).toContain('window.jarbasAura.on(');
    expect(main).toContain('if (root && window.jarbasAura)');
    expect(main).not.toMatch(/window\.jarbas\b|\.send\(/);
  });

  it('the page never pulls the schemas in: aura.ts and aura-class.ts import types only from the protocol', () => {
    const page = read('../../src/renderer/pages/aura/aura.ts');
    for (const line of page.split('\n').filter((l) => /aura-ipc'/.test(l))) expect(line).toMatch(/^import type /);
    expect(page).toMatch(/from '..\/..\/..\/shared\/aura-class'/);
    const shared = read('../../src/shared/aura-class.ts');
    for (const line of shared.split('\n').filter((l) => /^import /.test(l))) expect(line).toMatch(/^import type /);
  });

  it('animates opacity only: no box-shadow transition or keyframe; the glows live on ::before/::after with will-change', () => {
    expect(css).not.toMatch(/transition:[^;]*box-shadow/);
    expect(css).not.toMatch(/transition: all/);
    const frames = allBlocks(css, '@keyframes');
    expect(frames.length).toBeGreaterThanOrEqual(3);
    for (const f of frames) {
      expect(f).not.toMatch(/box-shadow/);
      expect(f).toMatch(/opacity/);
    }
    expect(css).toMatch(/\.aura::before,\s*\.aura::after \{[^}]*will-change: opacity;/);
    expect(css).toMatch(/\.aura\[data-state='listening'\]::before \{[^}]*animation: aura-pulse /);
    expect(css).toMatch(/\.aura\.is-wake::after \{[^}]*animation: aura-wake /);
    // blur capped for small screens
    expect(css).toMatch(/min\(110px, 8vmin\)/);
  });

  it('error is a short red (~1.6 s) that settles to the faint watching look; reduced motion: static faint red, nothing moves', () => {
    expect(css).toMatch(/\.aura\[data-state='error'\]::before \{[^}]*animation: aura-error 1\.6s [^;]*1 forwards;/);
    const [errorFrames] = allBlocks(css, '@keyframes aura-error');
    expect(errorFrames).toMatch(/0%\s*\{\s*opacity: 1;\s*\}/);
    expect(errorFrames).toMatch(/100%\s*\{\s*opacity: 0;\s*\}/);
    // what remains under the faded red: the faint watching glow (a static layer, never animated)
    const watching = /\.aura\[data-state='watching'\][^{]*\{[^}]*box-shadow: ([^;]+);/.exec(css)?.[1];
    expect(watching).toBeDefined();
    expect(css).toMatch(new RegExp(`\\.aura\\[data-state='error'\\] \\{[^}]*box-shadow: ${watching!.replace(/[()]/g, '\\$&')};`));
    const [reduced] = allBlocks(css, '@media (prefers-reduced-motion: reduce)');
    expect(reduced).toMatch(/animation: none !important;/);
    expect(reduced).toMatch(/transition: none !important;/);
    expect(reduced).toMatch(/\.aura\[data-state='error'\]::before \{[^}]*opacity: 0\.4;/);
    expect(reduced).toMatch(/\.aura\.is-wake::after \{[^}]*opacity: 0;/);
  });
});
