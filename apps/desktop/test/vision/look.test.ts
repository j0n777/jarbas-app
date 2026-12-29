import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DesktopEventDetail } from '@jarbas/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VisionModelSpec } from '../../src/main/vision/models';
import { VisionService, type VisionWindowLike } from '../../src/main/vision/vision-service';
import type { MainToRenderer } from '../../src/shared/ipc';
import type { MainToVision, VisionState } from '../../src/shared/vision-ipc';

const dirs: string[] = [];
const services: VisionService[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const s of services.splice(0)) s.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
const settle = async () => {
  for (let i = 0; i < 30; i++) await new Promise<void>((r) => setTimeout(r, 10));
};
const face = Buffer.from('face model bytes');
const gest = Buffer.from('gesture model bytes!');
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const MODELS: VisionModelSpec[] = [
  { id: 'face', file: 'face.tflite', url: 'https://storage.googleapis.com/mediapipe-models/f', bytes: face.byteLength, sha256: sha(face) },
  { id: 'gesture', file: 'gesture.task', url: 'https://storage.googleapis.com/mediapipe-models/g', bytes: gest.byteLength, sha256: sha(gest) },
];
const T0 = 1_700_000_000_000;
const clock = { t: T0 };

/** A JPEG-looking frame with a marker that must never show up anywhere but in the tool's result. */
const MARKER = 'PIXELS-OF-THE-ROOM';
const jpeg = (): Uint8Array => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...Buffer.from(MARKER), 0xff, 0xd9]);
const jpegB64 = () => Buffer.from(jpeg()).toString('base64');

interface Opts {
  sees?: boolean | 'throws';
  allowLook?: boolean;
}

function setup(o: Opts = {}) {
  clock.t = T0;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-vision-look-'));
  dirs.push(root);
  fs.mkdirSync(path.join(root, 'vision'), { recursive: true });
  fs.writeFileSync(path.join(root, 'vision', 'face.tflite'), face);
  fs.writeFileSync(path.join(root, 'vision', 'gesture.task'), gest);
  const win = { sent: [] as MainToVision[], closed: 0 };
  const window: VisionWindowLike = { open: () => {}, close: () => void win.closed++, send: (m) => void win.sent.push(m) };
  const states: VisionState[] = [];
  const sentMsgs: MainToRenderer[] = [];
  const audits: DesktopEventDetail['vision'][] = [];
  const logs: string[] = [];
  const asked = { enable: 0, look: 0, sees: 0, enableArgs: [] as unknown[] };
  const make = (allowLook = o.allowLook ?? true) =>
    new VisionService({
      userDataDir: root,
      window,
      models: MODELS,
      fetch: async () => new Response(null, { status: 500 }),
      send: (m: MainToRenderer) => {
        sentMsgs.push(m);
        if (m.type === 'vision_state') states.push(m.state);
        return true;
      },
      hush: () => true,
      listen: () => true,
      confirm: async () => {},
      confirmEnable: async (opts) => (asked.enable++, asked.enableArgs.push(opts), true),
      confirmLook: async () => (asked.look++, allowLook),
      canSeeImages: async () => {
        asked.sees++;
        if (o.sees === 'throws') throw new Error('daemon down');
        return o.sees ?? true;
      },
      now: () => clock.t,
      arrival: () => false,
      pendingCards: async () => [],
      audit: async (d) => void audits.push(d),
      loadRuntime: async () => ({ wasm: new Uint8Array([1]), loader: new Uint8Array([2]) }),
      log: (m, x) => void logs.push(`${m} ${JSON.stringify(x ?? {})}`),
    });
  const svc = make();
  services.push(svc);
  return { svc, make, root, win, states, sentMsgs, audits, logs, asked, last: () => states.at(-1)!, captures: () => win.sent.filter((m) => m.type === 'capture') as Extract<MainToVision, { type: 'capture' }>[] };
}
type T = ReturnType<typeof setup>;

/** The camera on and ready, the daemon connected (the way the UI gets there). */
const cameraOn = async (t: T) => {
  await t.svc.start();
  t.svc.onDaemonConnected();
  await settle();
  t.svc.onRenderer({ type: 'vision_set', enabled: true });
  await settle();
  t.svc.onWindow({ type: 'hello' });
  await settle();
  t.svc.onWindow({ type: 'ready', delegate: 'CPU' });
};
const lookOn = async (t: T) => {
  t.svc.onRendererLook({ type: 'vision_look_set', enabled: true });
  await settle();
};
/** Everything on, then real timers off and fake ones on (the capture timeout is a timer). */
const ready = async (o: Opts = {}) => {
  const t = setup(o);
  await cameraOn(t);
  await lookOn(t);
  return t;
};
const answer = (t: T, data: Uint8Array = jpeg()) => {
  const id = t.captures().at(-1)!.id;
  t.svc.onWindow({ type: 'frame', id, data });
};

describe('the switch "olhar pela câmera"', () => {
  it('is off by default: no `look` in the state, nothing saved, no question asked', async () => {
    const t = setup();
    await cameraOn(t);
    expect(t.last().look).toBeUndefined();
    expect(t.asked.look).toBe(0);
    expect(fs.readFileSync(path.join(t.root, 'vision-settings.json'), 'utf8')).not.toMatch(/look/);
  });

  it('turning it ON asks the native question, then saves it and shows it in the state; the audit has the code only', async () => {
    const t = setup();
    await cameraOn(t);
    await lookOn(t);
    expect(t.asked.look).toBe(1);
    expect(t.last()).toEqual({ enabled: true, camera: 'on', look: true });
    expect(JSON.parse(fs.readFileSync(path.join(t.root, 'vision-settings.json'), 'utf8'))).toMatchObject({ enabled: true, look: true });
    expect(t.audits).toContainEqual({ action: 'look_on' });
  });

  it('a refused question leaves it off, and asking again right away is ignored (no dialog spam)', async () => {
    const t = setup({ allowLook: false });
    await cameraOn(t);
    await lookOn(t);
    expect(t.asked.look).toBe(1);
    expect(t.last().look).toBeUndefined();
    await lookOn(t);
    expect(t.asked.look).toBe(1);
  });

  it('cannot be turned on while the camera opt-in is off (the question is not even asked)', async () => {
    const t = setup();
    await t.svc.start();
    await lookOn(t);
    expect(t.asked.look).toBe(0);
    expect(t.last().look).toBeUndefined();
  });

  it('turning it OFF needs no question; turning the camera off does not reset it, but the tool then refuses', async () => {
    const t = await ready();
    t.svc.onRendererLook({ type: 'vision_look_set', enabled: false });
    await settle();
    expect(t.asked.look).toBe(1);
    expect(t.last().look).toBeUndefined();
    expect(t.audits).toContainEqual({ action: 'look_off' });

    const u = await ready();
    u.svc.onRenderer({ type: 'vision_set', enabled: false });
    expect(u.last().look).toBe(true);
    const r = await u.svc.look();
    expect(r.ok).toBe(false);
    expect(u.captures()).toHaveLength(0);
  });

  it('comes back after a restart without asking (like the camera itself)', async () => {
    const t = await ready();
    const again = t.make();
    services.push(again);
    await again.start();
    await settle();
    expect(again.state.look).toBe(true);
    expect(t.asked.look).toBe(1);
  });
});

describe('the tool\'s gates: no frame request reaches the window unless every gate is open', () => {
  it('camera off → PT-BR text saying where to turn it on; the window is never asked', async () => {
    const t = setup();
    await t.svc.start();
    const r = await t.svc.look();
    expect(r).toMatchObject({ ok: false });
    expect(r.ok === false && r.text).toMatch(/câmera.*desligada/i);
    expect(r.ok === false && r.text).toMatch(/Menu → Voz e autonomia → Voz → Câmera/);
    expect(t.captures()).toHaveLength(0);
    expect(t.win.sent).toEqual([]);
    expect(t.svc.optIn).toBe(false);
    expect(t.asked.sees).toBe(0);
  });

  it('camera on but the switch off → text, nothing asked of the window, and it never turns the switch on', async () => {
    const t = setup();
    await cameraOn(t);
    const r = await t.svc.look();
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.text).toMatch(/Deixar o Jarbas olhar pela câmera/);
    expect(t.captures()).toHaveLength(0);
    expect(t.last().look).toBeUndefined();
    expect(t.asked.look).toBe(0);
  });

  it('the camera still starting (no `ready` yet) → text, no request', async () => {
    const t = setup();
    await t.svc.start();
    t.svc.onDaemonConnected();
    t.svc.onRenderer({ type: 'vision_set', enabled: true });
    await settle();
    const r = await t.svc.look();
    expect(r.ok).toBe(false);
    expect(t.captures()).toHaveLength(0);
  });

  it('an API brain cannot receive images → text only, no capture; the same when the brain cannot be told', async () => {
    for (const sees of [false, 'throws'] as const) {
      const t = await ready({ sees });
      const r = await t.svc.look();
      expect(r.ok, String(sees)).toBe(false);
      expect(r.ok === false && r.text).toMatch(/imagens/);
      expect(t.captures(), String(sees)).toHaveLength(0);
    }
  });

  it('the switch turned off while the brain was being asked → still no capture', async () => {
    const t = await ready();
    const p = t.svc.look();
    t.svc.onRendererLook({ type: 'vision_look_set', enabled: false });
    expect((await p).ok).toBe(false);
    expect(t.captures()).toHaveLength(0);
  });
});

describe('a capture', () => {
  it('asks the window for one frame, bound to an id, and returns the JPEG as base64 with a visible notice and a codes-only audit', async () => {
    const t = await ready();
    const p = t.svc.look('ler a etiqueta');
    await settle();
    expect(t.captures()).toHaveLength(1);
    answer(t);
    const r = await p;
    expect(r).toEqual({ ok: true, data: jpegB64(), mimeType: 'image/jpeg' });
    expect(t.last().lookNotice?.text).toMatch(/^Jarbas olhou pela câmera às \d{2}:\d{2}( \(ler a etiqueta\))?$/);
    expect(t.audits.at(-1)).toEqual({ action: 'look', outcome: 'ok', bytes: jpeg().byteLength });
  });

  it('ignores an answer with another id, an answer nobody asked for, and something that is not a JPEG', async () => {
    const t = await ready();
    t.svc.onWindow({ type: 'frame', id: 99, data: jpeg() });
    const p = t.svc.look();
    await settle();
    const id = t.captures().at(-1)!.id;
    t.svc.onWindow({ type: 'frame', id: id + 1, data: jpeg() });
    let done = false;
    void p.then(() => (done = true));
    await settle();
    expect(done).toBe(false);
    t.svc.onWindow({ type: 'frame', id, data: new Uint8Array([1, 2, 3, 4]) });
    const r = await p;
    expect(r.ok).toBe(false);
    expect(t.audits.at(-1)).toMatchObject({ action: 'look', outcome: 'failed' });
  });

  it('the window saying it could not grab a frame ends the call with text', async () => {
    const t = await ready();
    const p = t.svc.look();
    await settle();
    t.svc.onWindow({ type: 'frame_failed', id: t.captures().at(-1)!.id });
    expect((await p).ok).toBe(false);
  });

  it('one request in flight at a time', async () => {
    const t = await ready();
    const first = t.svc.look();
    await settle();
    const second = await t.svc.look();
    expect(second.ok).toBe(false);
    expect(t.captures()).toHaveLength(1);
    answer(t);
    expect((await first).ok).toBe(true);
  });

  it('turning the camera off while waiting ends the call with text and no image', async () => {
    const t = await ready();
    const p = t.svc.look();
    await settle();
    t.svc.onRenderer({ type: 'vision_set', enabled: false });
    const r = await p;
    expect(r.ok).toBe(false);
  });

  it('the motivo is cut and stripped of control characters before it reaches the notice, and never reaches the audit', async () => {
    const t = await ready();
    const p = t.svc.look(`ver\n\u0007${'x'.repeat(500)}`);
    await settle();
    answer(t);
    await p;
    const text = t.last().lookNotice!.text;
    expect(text.length).toBeLessThanOrEqual(200);
    expect(text).not.toMatch(/[\u0000-\u001f]/);
    expect(JSON.stringify(t.audits)).not.toMatch(/xxxx/);
  });

  it('the motivo also loses Unicode format characters (bidi overrides and isolates, zero-width)', async () => {
    const t = await ready();
    const p = t.svc.look('a‮b​c⁦d');
    await settle();
    answer(t);
    await p;
    const text = t.last().lookNotice!.text;
    expect(text).toMatch(/\(a b c d\)$|\(abcd\)$|\(a ?b ?c ?d\)$/);
    expect(text).not.toMatch(/[‮​⁦]/u);
  });
});

describe('review fixes', () => {
  it('1. the switch turned off while a capture is in flight ends it with text and no image, even if the window then sends a valid frame', async () => {
    const t = await ready();
    const p = t.svc.look();
    await settle();
    t.svc.onRendererLook({ type: 'vision_look_set', enabled: false });
    const late = t.captures().at(-1)!.id;
    t.svc.onWindow({ type: 'frame', id: late, data: jpeg() });
    const r = await p;
    expect(r.ok).toBe(false);
    expect(r).not.toHaveProperty('data');
    expect(t.audits.filter((a) => a.action === 'look').at(-1)).toMatchObject({ outcome: 'failed' });
    expect(t.audits.filter((a) => a.action === 'look' && a.outcome === 'ok')).toHaveLength(0);
  });

  it('3. a frame without the JPEG end marker is refused (ok:false, no data)', async () => {
    const t = await ready();
    const p = t.svc.look();
    await settle();
    t.svc.onWindow({ type: 'frame', id: t.captures().at(-1)!.id, data: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5]) });
    const r = await p;
    expect(r.ok).toBe(false);
    expect(r).not.toHaveProperty('data');
  });

  it('5. a gesture notice right after a look does not wipe the look notice; the look notice expires after 60 s', async () => {
    const t = await ready();
    const p = t.svc.look('ler');
    await settle();
    answer(t);
    await p;
    const text = t.last().lookNotice!.text;
    expect(text).toMatch(/^Jarbas olhou pela câmera às \d{2}:\d{2}/);
    expect(t.last().lookNotice).toMatchObject({ at: T0 });
    // a gesture notice arrives (the open palm: hush)
    t.svc.onWindow({ type: 'event', event: { kind: 'gesto', gesture: 'Open_Palm', score: 0.9, ts: 1 } });
    await settle();
    expect(t.last().notice).toBeDefined();
    expect(t.last().lookNotice?.text).toBe(text);
    vi.useFakeTimers();
    // a new look replaces it; with no new look it expires
    clock.t += 5_000;
    const q = t.svc.look("de novo");
    await vi.advanceTimersByTimeAsync(1);
    clock.t += 60_000;
    const id = (t.win.sent.at(-1) as { id: number }).id;
    t.svc.onWindow({ type: 'frame', id, data: jpeg() });
    await q;
    expect(t.last().lookNotice?.text).toMatch(/de novo/);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(t.last().lookNotice).toBeDefined();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(t.last().lookNotice).toBeUndefined();
  });

  it('6. turning the camera ON asks with look:false normally and look:true when "olhar" is already saved on', async () => {
    const a = setup();
    await a.svc.start();
    a.svc.onRenderer({ type: 'vision_set', enabled: true });
    await settle();
    expect(a.asked.enableArgs).toEqual([{ look: false }]);

    const b = await ready();
    b.svc.onRenderer({ type: 'vision_set', enabled: false });
    await settle();
    b.svc.onRenderer({ type: 'vision_set', enabled: true });
    await settle();
    expect(b.asked.enableArgs.at(-1)).toEqual({ look: true });
  });
});

describe('rate limit and timeout (fake timers)', () => {
  /** One full round: ask, let the window answer. */
  const round = async (t: T): Promise<boolean> => {
    const p = t.svc.look();
    await vi.advanceTimersByTimeAsync(1);
    if (t.captures().length > 0 && t.win.sent.at(-1)?.type === 'capture') {
      const id = (t.win.sent.at(-1) as { id: number }).id;
      t.svc.onWindow({ type: 'frame', id, data: jpeg() });
    }
    return (await p).ok;
  };

  it('at most one capture every 3 s', async () => {
    const t = await ready();
    vi.useFakeTimers();
    expect(await round(t)).toBe(true);
    clock.t += 2_900;
    expect(await round(t)).toBe(false);
    expect(t.captures()).toHaveLength(1);
    clock.t += 200;
    expect(await round(t)).toBe(true);
    expect(t.captures()).toHaveLength(2);
    expect(t.audits.filter((a) => a.action === 'look' && a.outcome === 'limit')).toHaveLength(1);
  });

  it('at most 6 per rolling minute', async () => {
    const t = await ready();
    vi.useFakeTimers();
    for (let i = 0; i < 6; i++) {
      expect(await round(t), `capture ${i + 1}`).toBe(true);
      clock.t += 3_100;
    }
    // 18.6 s in: the 7th is over the minute's budget although the 3 s gap is respected
    expect(await round(t)).toBe(false);
    expect(t.captures()).toHaveLength(6);
    // the first one leaves the window 60 s after it was taken
    clock.t = T0 + 60_100;
    expect(await round(t)).toBe(true);
    expect(t.captures()).toHaveLength(7);
  });

  it('the minute budget survives a restart of the app: only the times are saved, never an image', async () => {
    const t = await ready();
    vi.useFakeTimers();
    for (let i = 0; i < 6; i++) {
      expect(await round(t), `capture ${i + 1}`).toBe(true);
      clock.t += 3_100;
    }
    vi.useRealTimers();
    await settle();
    t.svc.close();
    const saved = fs.readFileSync(path.join(t.root, 'vision-settings.json'), 'utf8');
    expect((JSON.parse(saved) as { looks: number[] }).looks).toEqual([0, 1, 2, 3, 4, 5].map((i) => T0 + i * 3_100));
    expect(saved).not.toContain(MARKER);
    expect(saved).not.toContain(jpegB64());

    const again = { ...t, svc: t.make() };
    services.push(again.svc);
    await cameraOn(again);
    vi.useFakeTimers();
    expect(await round(again)).toBe(false);
    expect(t.captures()).toHaveLength(6);
    clock.t = T0 + 60_100;
    expect(await round(again)).toBe(true);
  });

  it('waits at most 4 s for the frame; a late frame is ignored', async () => {
    const t = await ready();
    vi.useFakeTimers();
    const p = t.svc.look();
    await vi.advanceTimersByTimeAsync(3_900);
    let done = false;
    void p.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    const r = await p;
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.text).toMatch(/não respondeu/);
    expect(t.audits.at(-1)).toEqual({ action: 'look', outcome: 'timeout' });
    // the window finally answers: nothing happens
    const stateBefore = t.states.length;
    answer(t);
    expect(t.states.length).toBe(stateBefore);
    expect(t.audits.at(-1)).toEqual({ action: 'look', outcome: 'timeout' });
  });
});

describe('the pixels stay in memory', () => {
  it('never in the audit, the state, any push to the renderer, the logs or any file under the profile', async () => {
    const t = await ready();
    const p = t.svc.look('o que está na mesa');
    await settle();
    answer(t);
    const r = await p;
    expect(r.ok && r.data).toBe(jpegB64());
    t.svc.close();
    await settle();
    const everything = JSON.stringify({ audits: t.audits, states: t.states, sent: t.sentMsgs, win: t.win.sent.filter((m) => m.type !== 'models') }) + t.logs.join('\n');
    expect(everything).not.toContain(MARKER);
    expect(everything).not.toContain(jpegB64());
    const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
    for (const f of walk(t.root)) {
      const body = fs.readFileSync(f);
      expect(body.includes(Buffer.from(MARKER)), f).toBe(false);
      expect(body.includes(Buffer.from(jpegB64())), f).toBe(false);
    }
  });
});
