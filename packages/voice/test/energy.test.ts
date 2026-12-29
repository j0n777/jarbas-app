import { describe, expect, it } from 'vitest';
import { rms, toDb } from '../src/audio';
import { BackgroundModel } from '../src/energy';
import { blocks, concat, noise, silence, speechLike } from './signals';

const levels = (s: Float32Array) => blocks(s, 512).map((b) => toDb(rms(b)));

describe('BackgroundModel', () => {
  it('settles on a steady noise floor and calls it "not above"', () => {
    const m = new BackgroundModel({ frameMs: 32 });
    const ls = levels(noise(6000, 0.02));
    const above = ls.map((l) => m.update(l));
    expect(Math.abs(m.backgroundDb - ls.at(-1)!)).toBeLessThan(2);
    expect(above.slice(-50).every((a) => !a)).toBe(true);
  });

  it('speech after silence stays above, and does not drag the floor up', () => {
    const m = new BackgroundModel({ frameMs: 32 });
    for (const l of levels(silence(2000))) m.update(l);
    const floor = m.backgroundDb;
    const above = levels(speechLike(1500)).map((l) => m.update(l));
    expect(above.filter(Boolean).length / above.length).toBeGreaterThan(0.9);
    expect(m.backgroundDb - floor).toBeLessThan(3);
  });

  it('a louder steady noise becomes the new floor within the window', () => {
    const m = new BackgroundModel({ frameMs: 32, windowMs: 5000 });
    for (const l of levels(concat(silence(2000), noise(7000, 0.05)))) m.update(l);
    expect(m.backgroundDb).toBeGreaterThan(toDb(0.05 / Math.sqrt(3)) - 3);
  });

  it('after a loud passage the floor falls back to the quiet room within the window', () => {
    const m = new BackgroundModel({ frameMs: 32, windowMs: 5000 });
    const quiet = toDb(0.003 / Math.sqrt(3));
    for (const l of levels(concat(silence(1000), noise(7000, 0.1), silence(6000)))) m.update(l);
    expect(Math.abs(m.backgroundDb - quiet)).toBeLessThan(3);
  });

  it('first frame is never "above"; the floor option bounds a very quiet floor', () => {
    const m = new BackgroundModel({ frameMs: 32, floorDb: -90 });
    expect(m.update(-20)).toBe(false);
    for (let i = 0; i < 300; i++) m.update(-110);
    expect(m.backgroundDb).toBe(-90);
  });

  it('exact digital silence (-120 dB) is no information: it never becomes the floor, but old levels still expire', () => {
    const m = new BackgroundModel({ frameMs: 32, floorDb: -90 });
    for (let i = 0; i < 100; i++) expect(m.update(-120)).toBe(false);
    expect(m.backgroundDb).toBe(-90);
    // the room right after the startup zeros is the floor at once (not -90 for a whole window)
    const room = levels(silence(1000));
    for (const l of room) m.update(l);
    expect(Math.abs(m.backgroundDb - room.at(-1)!)).toBeLessThan(3);
    // a long digital-silence stretch lets the old floor expire instead of freezing it
    const loud = new BackgroundModel({ frameMs: 32, windowMs: 1000 });
    loud.update(-30);
    for (let i = 0; i < 100; i++) loud.update(-120);
    expect(loud.backgroundDb).toBe(-90);
  });
});
