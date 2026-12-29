import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BrainRequest, DesktopEventDetail, ServerMessage } from '@jarbas/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type VisionModelSpec } from '../../src/main/vision/models';
import { VisionService, type VisionWindowLike } from '../../src/main/vision/vision-service';
import type { MainToRenderer } from '../../src/shared/ipc';
import type { MainToVision, VisionState } from '../../src/shared/vision-ipc';

const dirs: string[] = [];
const services: VisionService[] = [];
afterEach(() => {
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
/** The fake clock of every service below; tests move it. */
const clock = { t: T0 };
const simpleCard = (n: number, extra: Partial<BrainRequest> = {}): ServerMessage => ({
  type: 'brain_request',
  request: { id: `r${n}`, action: 'spawn_session', summary: 's', createdAt: T0 - 5_000, expiresAt: T0 + 60_000, number: n, ...extra } as BrainRequest,
});

function setup(o: { downloadable?: boolean; withModels?: boolean; pending?: ServerMessage[]; hush?: boolean; listen?: boolean; auditFails?: boolean; allow?: boolean; pendingFails?: boolean; confirmNotice?: string } = {}) {
  clock.t = T0;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-vision-svc-'));
  dirs.push(root);
  if (o.withModels) {
    fs.mkdirSync(path.join(root, 'vision'), { recursive: true });
    fs.writeFileSync(path.join(root, 'vision', 'face.tflite'), face);
    fs.writeFileSync(path.join(root, 'vision', 'gesture.task'), gest);
  }
  const win = { opened: 0, closed: 0, sent: [] as MainToVision[] };
  const window: VisionWindowLike = { open: () => void win.opened++, close: () => void win.closed++, send: (m) => void win.sent.push(m) };
  const states: VisionState[] = [];
  const sentMsgs: MainToRenderer[] = [];
  const calls: string[] = [];
  const audits: DesktopEventDetail['vision'][] = [];
  const fetched: string[] = [];
  const asked = { n: 0 };
  const changes = { n: 0 };
  const ref: { svc?: VisionService } = {};
  const svc = new VisionService({
    userDataDir: root,
    window,
    models: MODELS,
    fetch: async (url) => {
      fetched.push(url);
      if (o.downloadable === false) throw new Error('offline');
      const body = url.endsWith('/f') ? face : gest;
      return new Response(new Uint8Array(body), { status: 200, headers: { 'content-length': String(body.byteLength) } });
    },
    send: (m: MainToRenderer) => {
      sentMsgs.push(m);
      if (m.type === 'vision_state') states.push(m.state);
      return true;
    },
    hush: () => (calls.push('hush'), o.hush ?? true),
    listen: () => (calls.push('listen'), o.listen ?? true),
    // the daemon answers a simple card: it is resolved (the push that proves it) unless the test says it refused
    confirm: async (n) => {
      calls.push(`confirm ${n}`);
      if (o.confirmNotice !== undefined) return { notice: o.confirmNotice };
      ref.svc?.onPush({ type: 'brain_request_resolved', requestId: `r${n}`, approved: true, by: 'user' });
    },
    confirmEnable: async () => (asked.n++, o.allow ?? true),
    now: () => clock.t,
    onChange: () => void changes.n++,
    arrival: (ms) => (calls.push(`arrival ${ms}`), true),
    pendingCards: async () => {
      if (o.pendingFails) throw new Error('list failed');
      return o.pending ?? [];
    },
    audit: async (d) => {
      if (o.auditFails) throw new Error('daemon down');
      audits.push(d);
    },
    loadRuntime: async () => ({ wasm: new Uint8Array([1]), loader: new Uint8Array([2]) }),
    log: () => {},
  });
  services.push(svc);
  ref.svc = svc;
  return { svc, root, win, states, sentMsgs, calls, audits, fetched, asked, changes, last: () => states.at(-1)! };
}
/** Turns the camera on the way the UI does; `connected: false` keeps the daemon away (audit queued, card list unknown). */
const on = async (t: ReturnType<typeof setup>, connected = true) => {
  await t.svc.start();
  if (connected) {
    t.svc.onDaemonConnected();
    await settle();
  }
  t.svc.onRenderer({ type: 'vision_set', enabled: true });
  await settle();
  t.svc.onWindow({ type: 'hello' });
  await settle();
  t.svc.onWindow({ type: 'ready', delegate: 'CPU' });
};

describe('VisionService: off by default, on only by the click', () => {
  it('starts off: no window, no download, no camera, nothing audited', async () => {
    const t = setup();
    await t.svc.start();
    await settle();
    expect(t.svc.optIn).toBe(false);
    expect(t.last()).toEqual({ enabled: false, camera: 'off' });
    expect(t.win.opened).toBe(0);
    expect(t.fetched).toEqual([]);
  });

  it('a window message while off is ignored (no events, no gestures)', async () => {
    const t = setup({ pending: [simpleCard(7)] });
    await t.svc.start();
    t.svc.onWindow({ type: 'event', event: { kind: 'gesto', gesture: 'Open_Palm', score: 0.9, ts: 1 } });
    expect(t.calls).toEqual([]);
  });

  it('the click downloads the two models (verified), opens the window, sends the models on hello, and says "on" at ready', async () => {
    const t = setup();
    await on(t);
    expect(t.fetched).toEqual([MODELS[0]!.url, MODELS[1]!.url]);
    expect(t.win.opened).toBe(1);
    const models = t.win.sent.find((m) => m.type === 'models');
    expect(models).toMatchObject({ type: 'models' });
    expect(t.last()).toEqual({ enabled: true, camera: 'on' });
    await settle();
    expect(t.audits).toEqual([{ action: 'on' }, { action: 'model_downloaded' }]);
    expect(fs.existsSync(path.join(t.root, 'vision-settings.json'))).toBe(true);
  });

  it('with the models already verified there is no download', async () => {
    const t = setup({ withModels: true });
    await on(t);
    expect(t.fetched).toEqual([]);
    await settle();
    expect(t.audits).toEqual([{ action: 'on' }]);
  });

  it('a failed download turns the opt-in off, opens no window and shows a PT-BR error', async () => {
    const t = setup({ downloadable: false });
    await t.svc.start();
    t.svc.onRenderer({ type: 'vision_set', enabled: true });
    await settle();
    expect(t.win.opened).toBe(0);
    expect(t.svc.optIn).toBe(false);
    expect(t.last().enabled).toBe(false);
    expect(t.last().error).toMatch(/modelo de visão/);
  });

  it('turning it off destroys the window and clears the state; a camera error does the same', async () => {
    const t = setup({ withModels: true });
    await on(t);
    t.svc.onRenderer({ type: 'vision_set', enabled: false });
    expect(t.win.closed).toBeGreaterThan(0);
    expect(t.last()).toEqual({ enabled: false, camera: 'off' });
    await settle();
    expect(t.audits.at(-1)).toEqual({ action: 'off' });
    const u = setup({ withModels: true });
    await on(u);
    u.svc.onWindow({ type: 'error', code: 'camera_denied' });
    expect(u.svc.optIn).toBe(false);
    expect(u.last()).toMatchObject({ enabled: false, camera: 'off', error: 'O sistema negou o acesso à câmera.' });
  });

  it('the saved choice survives a restart: left on → comes back on (models re-verified)', async () => {
    const t = setup({ withModels: true });
    await on(t);
    const again = new VisionService({ userDataDir: t.root, window: { open: () => void (t.win.opened += 10), close: () => {}, send: () => {} }, models: MODELS, fetch: async () => new Response(null, { status: 500 }), send: () => true, hush: () => true, listen: () => true, confirm: async () => {}, confirmEnable: async () => Promise.reject(new Error('the restore at boot must not ask')), arrival: () => false, pendingCards: async () => [], audit: async () => {}, log: () => {} });
    services.push(again);
    await again.start();
    await settle();
    expect(again.optIn).toBe(true);
    expect(t.win.opened).toBeGreaterThanOrEqual(11);
  });
});

describe('VisionService: the HUD camera signals (a face position and the open palm; no frames)', () => {
  const rosto = (x: number) => ({ type: 'event' as const, event: { kind: 'rosto' as const, x, ts: 1 } });
  const looks = (t: ReturnType<typeof setup>) => t.sentMsgs.filter((m) => m.type === 'hud_look');

  it('a face position goes out as hud_look, at most one per 200 ms whatever the window sends', async () => {
    const t = setup({ withModels: true });
    await on(t);
    t.svc.onWindow(rosto(0.25));
    t.svc.onWindow(rosto(0.3));
    expect(looks(t)).toEqual([{ type: 'hud_look', x: 0.25 }]);
    clock.t += 250;
    t.svc.onWindow(rosto(-0.5));
    expect(looks(t)).toEqual([
      { type: 'hud_look', x: 0.25 },
      { type: 'hud_look', x: -0.5 },
    ]);
  });

  it('nothing about the face is sent while the camera is off', async () => {
    const t = setup({ withModels: true });
    await t.svc.start();
    t.svc.onWindow(rosto(0.5));
    expect(looks(t)).toEqual([]);
  });

  it('the open palm sends hud_palm (and is still the "calar" gesture); the other gestures do not', async () => {
    const t = setup({ withModels: true });
    await on(t);
    t.svc.onWindow({ type: 'event', event: { kind: 'gesto', gesture: 'Pointing_Up', score: 0.9, ts: 1 } });
    expect(t.sentMsgs.some((m) => m.type === 'hud_palm')).toBe(false);
    clock.t += 2_000;
    t.svc.onWindow({ type: 'event', event: { kind: 'gesto', gesture: 'Open_Palm', score: 0.9, ts: 1 } });
    expect(t.sentMsgs.filter((m) => m.type === 'hud_palm')).toHaveLength(1);
    expect(t.calls).toContain('hush');
  });

  it('a position outside [-1, 1] or not a number never leaves the window schema', async () => {
    const { VisionToMain } = await import('../../src/shared/vision-ipc');
    for (const x of [2, -1.01, Number.NaN, '0.5']) expect(VisionToMain.safeParse({ type: 'event', event: { kind: 'rosto', x, ts: 1 } }).success, String(x)).toBe(false);
    expect(VisionToMain.safeParse({ type: 'event', event: { kind: 'rosto', x: 0.5, ts: 1 } }).success).toBe(true);
  });
});

describe('VisionService: gestures', () => {
  const gesto = (gesture: 'Open_Palm' | 'Pointing_Up' | 'Thumb_Up') => ({ type: 'event' as const, event: { kind: 'gesto' as const, gesture, score: 0.9, ts: 1 } });
  /** Past the main-side gesture cooldown and the thumb's "the card was seen" margin. */
  const later = () => void (clock.t += 2_000);

  it('palm and pointing go to the voice; each accepted gesture is audited and shown as a notice', async () => {
    const t = setup({ withModels: true });
    await on(t);
    t.svc.onWindow(gesto('Open_Palm'));
    later();
    t.svc.onWindow(gesto('Pointing_Up'));
    expect(t.calls).toEqual(['hush', 'listen']);
    await settle();
    expect(t.audits.filter((a) => a.action === 'gesture')).toEqual([
      { action: 'gesture', gesture: 'Open_Palm', effect: 'calar' },
      { action: 'gesture', gesture: 'Pointing_Up', effect: 'ouvir' },
    ]);
    expect(t.last().notice?.text).toBe('Gesto: indicador para cima — estou ouvindo');
  });

  it('a thumbs-up on exactly one simple card confirms it by the spoken path, and the audit/toast say confirmed only once the card is gone', async () => {
    const t = setup({ withModels: true, pending: [simpleCard(4)] });
    await on(t);
    t.svc.onWindow(gesto('Thumb_Up'));
    expect(t.calls).toEqual(['confirm 4']);
    await settle();
    expect(t.audits.at(-1)).toEqual({ action: 'gesture', gesture: 'Thumb_Up', effect: 'confirmar' });
    expect(t.last().notice?.text).toBe('Gesto: joinha — pedido #4 confirmado');
  });

  it('the daemon refusing the spoken confirmation (card still pending, it answers with a notice) is audited recusado and its own notice is shown', async () => {
    const t = setup({ withModels: true, pending: [simpleCard(4)], confirmNotice: 'precisa do clique no pedido #4' });
    await on(t);
    t.svc.onWindow(gesto('Thumb_Up'));
    await new Promise((r) => setTimeout(r, 1_800)); // the real wait for the resolved push (1.5 s) runs out
    expect(t.audits.at(-1)).toEqual({ action: 'gesture', gesture: 'Thumb_Up', effect: 'recusado' });
    expect(t.last().notice?.text).toBe('precisa do clique no pedido #4');
    expect(t.audits.some((a) => a.action === 'gesture' && a.effect === 'confirmar')).toBe(false);
  }, 10_000);

  it('a thumbs-up on a destructive card is refused with the notice; nothing is sent', async () => {
    const t = setup({ withModels: true, pending: [simpleCard(4, { risk: { kind: 'destructive' } as never })] });
    await on(t);
    t.svc.onWindow(gesto('Thumb_Up'));
    expect(t.calls).toEqual([]);
    expect(t.last().notice?.text).toBe('Gesto não confirma isso; use o clique');
    await settle();
    expect(t.audits.at(-1)).toEqual({ action: 'gesture', gesture: 'Thumb_Up', effect: 'recusado' });
  });

  it('pushes are tracked: a second card arriving makes the thumbs-up refuse; resolving it makes it work again', async () => {
    const t = setup({ withModels: true });
    await on(t);
    t.svc.onPush(simpleCard(1));
    t.svc.onPush(simpleCard(2));
    later();
    t.svc.onWindow(gesto('Thumb_Up'));
    expect(t.calls).toEqual([]);
    t.svc.onPush({ type: 'brain_request_resolved', requestId: 'r2', approved: false, by: 'user' });
    later();
    t.svc.onWindow(gesto('Thumb_Up'));
    expect(t.calls).toEqual(['confirm 1']);
  });

  it('a card pushed during the gesture hold is not confirmed by it (too new), and one that has waited for hours is not either', async () => {
    const t = setup({ withModels: true });
    await on(t);
    t.svc.onPush(simpleCard(1));
    clock.t += 300; // the card appeared 300 ms before the gesture was accepted
    t.svc.onWindow(gesto('Thumb_Up'));
    expect(t.calls).toEqual([]);
    expect(t.last().notice?.text).toBe('Gesto não confirma isso; use o clique');
    clock.t += 3 * 3_600_000;
    t.svc.onWindow(gesto('Thumb_Up'));
    expect(t.calls).toEqual([]);
    const old = setup({ withModels: true, pending: [simpleCard(9, { createdAt: T0 - 3 * 3_600_000 })] });
    await on(old);
    old.svc.onWindow(gesto('Thumb_Up'));
    expect(old.calls).toEqual([]);
  });

  it('without a known card list (daemon not connected / list not read) a thumbs-up is refused: fail closed', async () => {
    const t = setup({ withModels: true });
    await on(t, false);
    t.svc.onPush(simpleCard(1));
    later();
    t.svc.onWindow(gesto('Thumb_Up'));
    expect(t.calls).toEqual([]);
    t.svc.onDaemonConnected();
    await settle();
    t.svc.onPush(simpleCard(1));
    later();
    t.svc.onWindow(gesto('Thumb_Up'));
    expect(t.calls).toEqual(['confirm 1']);
    t.svc.onDaemonDisconnected();
    later();
    t.svc.onWindow(gesto('Thumb_Up'));
    expect(t.calls).toEqual(['confirm 1']);
  });

  it('a list that fails (any of the three) keeps the card list unknown: the thumbs-up stays refused even with a card on screen', async () => {
    const t = setup({ withModels: true, pendingFails: true });
    await on(t);
    t.svc.onPush(simpleCard(1));
    later();
    t.svc.onWindow(gesto('Thumb_Up'));
    expect(t.calls).toEqual([]);
  });

  it('a gesture while the camera is still starting does nothing', async () => {
    const t = setup({ withModels: true });
    await t.svc.start();
    t.svc.onRenderer({ type: 'vision_set', enabled: true });
    await settle();
    t.svc.onWindow(gesto('Open_Palm'));
    expect(t.calls).toEqual([]);
  });

  it('main enforces the cooldown itself: a window claiming many gestures at once gets one', async () => {
    const t = setup({ withModels: true });
    await on(t);
    for (let i = 0; i < 20; i++) t.svc.onWindow(gesto('Open_Palm'));
    expect(t.calls).toEqual(['hush']);
    later();
    t.svc.onWindow(gesto('Open_Palm'));
    expect(t.calls).toEqual(['hush', 'hush']);
  });

  it('nothing counts before the window said ready (events right after hello are ignored)', async () => {
    const t = setup({ withModels: true });
    await t.svc.start();
    t.svc.onRenderer({ type: 'vision_set', enabled: true });
    await settle();
    t.svc.onWindow({ type: 'hello' });
    await settle();
    t.svc.onWindow(gesto('Open_Palm'));
    t.svc.onWindow({ type: 'event', event: { kind: 'chegou', awayMs: 9 * 3_600_000, ts: 1 } });
    expect(t.calls).toEqual([]);
  });
});

describe('VisionService: presence is timed by main, not by the window', () => {
  const chegou = (extra: { awayMs?: number; ts?: number } = {}) => ({ type: 'event' as const, event: { kind: 'chegou' as const, ts: 10, ...extra } });
  const saiu = (ts = 20) => ({ type: 'event' as const, event: { kind: 'saiu' as const, ts } });

  it('the absence is main\'s: saiu then chegou 9 h later hands the routines THAT (the window\'s awayMs is ignored); both audited in whole hours', async () => {
    const t = setup({ withModels: true });
    await on(t);
    t.svc.onWindow(chegou({ awayMs: 5 }));
    expect(t.calls).toEqual([]); // the first ever arrival: nothing known about an absence
    clock.t += 60_000;
    t.svc.onWindow(saiu());
    clock.t += 9 * 3_600_000;
    t.svc.onWindow(chegou({ awayMs: 5 }));
    // saiu at S → last seen S-45 s; chegou at S+9 h: away = 9 h + 45 s - 3 s (the face run before the arrival)
    expect(t.calls).toEqual([`arrival ${9 * 3_600_000 + 42_000}`]);
    await settle();
    expect(t.audits.slice(-3)).toEqual([{ action: 'chegou' }, { action: 'saiu' }, { action: 'chegou', awayHours: 9 }]);
  });

  it('a window claiming awayMs = 1e12 (or any ts) cannot fire the arrival routine', async () => {
    const t = setup({ withModels: true });
    await on(t);
    t.svc.onWindow(chegou({ awayMs: 1e12, ts: 9e15 }));
    expect(t.calls).toEqual([]);
    clock.t += 60_000;
    t.svc.onWindow(saiu(9e15));
    clock.t += 5_000; // gone 5 s past the 45 s: nowhere near hours
    t.svc.onWindow(chegou({ awayMs: 1e12 }));
    expect(t.calls).toEqual([`arrival ${5_000 + 45_000 - 3_000}`]);
  });

  it('a first arrival with an unknown absence fires no routine', async () => {
    const t = setup({ withModels: true });
    await on(t);
    t.svc.onWindow(chegou());
    expect(t.calls).toEqual([]);
  });

  it('rate limit: duplicates and impossible sequences change nothing (chegou while present, saiu while absent, saiu seconds after chegou)', async () => {
    const t = setup({ withModels: true });
    await on(t);
    t.svc.onWindow(saiu()); // absent already
    t.svc.onWindow(chegou());
    t.svc.onWindow(chegou()); // present already
    clock.t += 5_000;
    t.svc.onWindow(saiu()); // a departure needs ≥ 45 s without a face: 5 s after the arrival is impossible
    await settle();
    expect(t.audits.filter((a) => a.action === 'chegou' || a.action === 'saiu')).toEqual([{ action: 'chegou' }]);
    clock.t += 41_000;
    t.svc.onWindow(saiu());
    await settle();
    expect(t.audits.filter((a) => a.action === 'saiu')).toHaveLength(1);
  });

  it('the last seen time saved is main\'s clock (the window\'s ts is ignored), written atomically', async () => {
    const t = setup({ withModels: true });
    await on(t);
    t.svc.onWindow(chegou());
    clock.t += 60_000;
    t.svc.onWindow(saiu(12345));
    await settle();
    expect(JSON.parse(fs.readFileSync(path.join(t.root, 'vision-settings.json'), 'utf8'))).toMatchObject({ enabled: true, lastSeenAt: clock.t - 45_000 });
    expect(fs.existsSync(path.join(t.root, 'vision-settings.json.tmp'))).toBe(false);
  });
});

describe('VisionService: a turn-on from the renderer needs a native yes', () => {
  it('asks once per turn-on; "Ligar" opens the window', async () => {
    const t = setup({ withModels: true });
    await on(t);
    expect(t.asked.n).toBe(1);
    expect(t.win.opened).toBe(1);
  });

  it('a refusal turns nothing on (no window, no download, no prefs flag) and re-sends the state so the switch goes back; asking again right away is ignored', async () => {
    const t = setup({ allow: false });
    await t.svc.start();
    t.svc.onRenderer({ type: 'vision_set', enabled: true });
    await settle();
    expect(t.asked.n).toBe(1);
    expect(t.svc.optIn).toBe(false);
    expect(t.win.opened).toBe(0);
    expect(t.fetched).toEqual([]);
    expect(t.last()).toEqual({ enabled: false, camera: 'off' });
    t.svc.onRenderer({ type: 'vision_set', enabled: true });
    await settle();
    expect(t.asked.n).toBe(1); // inside the cooldown: no second box
    clock.t += 11_000;
    t.svc.onRenderer({ type: 'vision_set', enabled: true });
    await settle();
    expect(t.asked.n).toBe(2);
  });

  it('two clicks while the box is open show one box', async () => {
    const t = setup({ withModels: true });
    await t.svc.start();
    t.svc.onRenderer({ type: 'vision_set', enabled: true });
    t.svc.onRenderer({ type: 'vision_set', enabled: true });
    await settle();
    expect(t.asked.n).toBe(1);
  });

  it('turnOff (the tray item) turns the camera off and audits it', async () => {
    const t = setup({ withModels: true });
    await on(t);
    t.svc.turnOff();
    expect(t.svc.optIn).toBe(false);
    expect(t.win.closed).toBeGreaterThan(0);
    await settle();
    expect(t.audits.at(-1)).toEqual({ action: 'off' });
  });

  it('closing the app with the camera on audits off but keeps the saved choice (the next start restores it)', async () => {
    const t = setup({ withModels: true });
    await on(t);
    t.svc.close();
    await settle();
    expect(t.audits.at(-1)).toEqual({ action: 'off' });
    expect(JSON.parse(fs.readFileSync(path.join(t.root, 'vision-settings.json'), 'utf8'))).toMatchObject({ enabled: true });
  });

  it('onChange fires with the state (the tray tooltip follows it)', async () => {
    const t = setup({ withModels: true });
    await on(t);
    expect(t.changes.n).toBeGreaterThan(0);
  });
});

describe('VisionService: the settings file', () => {
  it('writes are serialized and atomic: a burst ends with the last state on disk and no .tmp left', async () => {
    const t = setup({ withModels: true });
    await on(t);
    t.svc.onWindow({ type: 'event', event: { kind: 'chegou', ts: 1 } });
    for (let i = 0; i < 5; i++) {
      clock.t += 60_000;
      t.svc.onWindow({ type: 'event', event: { kind: 'saiu', ts: 1 } });
      clock.t += 5_000;
      t.svc.onWindow({ type: 'event', event: { kind: 'chegou', ts: 1 } });
    }
    // a dozen writes one after the other: a busy machine (CI) needs more than a fixed wait
    await vi.waitFor(
      () => {
        const saved = JSON.parse(fs.readFileSync(path.join(t.root, 'vision-settings.json'), 'utf8')) as { lastSeenAt: number };
        expect(saved.lastSeenAt).toBe(clock.t);
      },
      { timeout: 10_000, interval: 20 },
    );
    expect(fs.readdirSync(t.root).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });
});

describe('VisionService: the audit is queued while the daemon is away', () => {
  it('nothing is lost: the queue goes when the connection opens', async () => {
    const t = setup({ withModels: true });
    await on(t, false);
    expect(t.audits).toEqual([]);
    t.svc.onDaemonConnected();
    await settle();
    expect(t.audits).toEqual([{ action: 'on' }]);
  });
});
