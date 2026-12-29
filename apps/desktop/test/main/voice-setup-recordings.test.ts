import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SETUP_CLIP_MAX } from '@jarbas/protocol';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { RECORDINGS_DIR, RecordingStore, USER_DERIVED_FILES, recordingsRoot, removeUserDerived, sessionName } from '../../src/main/voice/setup/recordings';
import { readClipWav } from '../../src/main/voice/setup/wav';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-recordings-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const repoRoot = path.resolve(__dirname, '../../../..');
const loud = () => Int16Array.from({ length: 32_000 }, (_, i) => Math.round(8000 * Math.sin(i / 5)));
let seq = 0;
function store(forbidden: string[] = []) {
  const home = path.join(tmp, `home-${++seq}`);
  let now = Date.UTC(2026, 9, 5, 14, 30, 12);
  const s = RecordingStore.create({ root: recordingsRoot(home), forbidden: [repoRoot, ...forbidden], now: () => now++ })!;
  return { s, home, root: recordingsRoot(home) };
}

describe('the recordings folder (spec 3B.1 §2 ③ and §4)', () => {
  it('keep writes <root>/<AAAAMMDD-HHMMSS>/NN.wav and index.json (phrase, number, time)', async () => {
    const { s, root } = store();
    expect(path.basename(root)).toBe(RECORDINGS_DIR);
    expect(fs.existsSync(root)).toBe(false); // nothing is created before the first kept clip
    const a = await s.keep(loud(), 'Jarbas');
    const b = await s.keep(loud(), 'ei Jarbas');
    expect([a.n, b.n, a.file, b.file]).toEqual([1, 2, '01.wav', '02.wav']);
    expect(path.dirname(s.session!)).toBe(fs.realpathSync.native(root));
    expect(path.basename(s.session!)).toMatch(/^\d{8}-\d{6}$/);
    expect(readClipWav(fs.readFileSync(path.join(s.session!, '01.wav')))).toEqual(loud());
    const index = JSON.parse(fs.readFileSync(path.join(s.session!, 'index.json'), 'utf8'));
    expect(index).toEqual({ version: 1, clips: [a, b] });
    expect(index.clips[1].phrase).toBe('ei Jarbas');
    expect(fs.readdirSync(s.session!).sort()).toEqual(['01.wav', '02.wav', 'index.json']); // no tmp file left
  });

  it('numbering continues after a delete; read gives the clip back', async () => {
    const { s } = store();
    await s.keep(loud(), 'Jarbas');
    await s.keep(loud(), 'ei Jarbas');
    expect(await s.remove(2)).toBe(true);
    expect(await s.remove(7)).toBe(false);
    expect(fs.existsSync(path.join(s.session!, '02.wav'))).toBe(false);
    const c = await s.keep(loud(), 'Jarbas');
    expect(c.n).toBe(3);
    expect(s.clips.map((x) => x.n)).toEqual([1, 3]);
    expect(await s.read(3)).toEqual(loud());
    expect(await s.read(2)).toBeUndefined();
  });

  it('a clip is published only after index.json lists it (the count does not move during the index write)', async () => {
    const { s } = store();
    await s.keep(loud(), 'Jarbas');
    const realRename = fs.promises.rename.bind(fs.promises);
    const seen: number[] = [];
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (path.basename(String(to)) === 'index.json') seen.push(s.clips.length);
      return realRename(from, to);
    });
    try {
      const b = await s.keep(loud(), 'ei Jarbas');
      expect(seen).toEqual([1]); // still 1 while the index was being renamed into place
      // positive control: published after a successful index write
      expect(s.clips.map((x) => x.n)).toEqual([1, 2]);
      expect(JSON.parse(fs.readFileSync(path.join(s.session!, 'index.json'), 'utf8')).clips).toEqual([s.clips[0], b]);
    } finally {
      spy.mockRestore();
    }
  });

  it('an index write that fails rolls the clip back (count unchanged, NN.wav gone) and its number is not reused', async () => {
    const { s } = store();
    await s.keep(loud(), 'Jarbas');
    const realRename = fs.promises.rename.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (path.basename(String(to)) === 'index.json') throw new Error('disco cheio');
      return realRename(from, to);
    });
    try {
      await expect(s.keep(loud(), 'ei Jarbas')).rejects.toThrow('disco cheio');
    } finally {
      spy.mockRestore();
    }
    expect(s.clips.map((x) => x.n)).toEqual([1]);
    expect(fs.existsSync(path.join(s.session!, '02.wav'))).toBe(false);
    expect(fs.readdirSync(s.session!).sort()).toEqual(['01.wav', 'index.json']); // no tmp left either
    expect(JSON.parse(fs.readFileSync(path.join(s.session!, 'index.json'), 'utf8')).clips.map((c: { n: number }) => c.n)).toEqual([1]);
    const c = await s.keep(loud(), 'Jarbas');
    expect(c.n).toBe(3);
    expect(s.clips.map((x) => x.n)).toEqual([1, 3]);
  });

  it(`never more than SETUP_CLIP_MAX (${SETUP_CLIP_MAX}) clips in a session; a bad clip writes nothing`, async () => {
    const { s } = store();
    await expect(s.keep(new Int16Array(0), 'Jarbas')).rejects.toThrow();
    expect(s.session).toBeUndefined(); // the folder is not even created for a refused clip
    const short = new Int16Array(1600).fill(4000);
    for (let i = 0; i < SETUP_CLIP_MAX; i++) await s.keep(short, 'Jarbas');
    await expect(s.keep(short, 'Jarbas')).rejects.toThrow();
    expect(s.clips).toHaveLength(SETUP_CLIP_MAX);
    expect(fs.readdirSync(s.session!).filter((f) => f.endsWith('.wav'))).toHaveLength(SETUP_CLIP_MAX);
  });

  it('refuses a recordings root inside the repository or the data dir', () => {
    const data = path.join(tmp, 'data');
    expect(RecordingStore.create({ root: path.join(repoRoot, RECORDINGS_DIR), forbidden: [repoRoot] })).toBeUndefined();
    expect(RecordingStore.create({ root: path.join(data, 'voice', RECORDINGS_DIR), forbidden: [repoRoot, data] })).toBeUndefined();
    expect(RecordingStore.create({ root: 'relative/dir', forbidden: [] })).toBeUndefined();
    // a root that HOLDS a forbidden folder is refused too
    expect(RecordingStore.create({ root: tmp, forbidden: [data] })).toBeUndefined();
    // positive control: a home outside both
    expect(RecordingStore.create({ root: recordingsRoot(path.join(tmp, 'ok-home')), forbidden: [repoRoot, data] })).toBeDefined();
  });

  it('judges the real location: a home that is a link into the data dir is refused', () => {
    const data = path.join(tmp, 'data-linked');
    fs.mkdirSync(path.join(data, 'inner'), { recursive: true });
    const link = path.join(tmp, 'home-link');
    fs.symlinkSync(path.join(data, 'inner'), link, 'junction');
    expect(RecordingStore.create({ root: recordingsRoot(link), forbidden: [data] })).toBeUndefined();
    expect(RecordingStore.create({ root: recordingsRoot(link), forbidden: [] })!.root).toBe(path.join(fs.realpathSync.native(path.join(data, 'inner')), RECORDINGS_DIR));
  });

  it('"apagar todos" removes every app session (also older ones) and never what it did not write', async () => {
    const { s, root } = store();
    await s.keep(loud(), 'Jarbas');
    const old = path.join(root, '20260101-101010');
    fs.mkdirSync(old);
    fs.writeFileSync(path.join(old, '01.wav'), 'x');
    fs.writeFileSync(path.join(old, 'index.json'), '{}');
    const mixed = path.join(root, '20260102-101010');
    fs.mkdirSync(mixed);
    fs.writeFileSync(path.join(mixed, '01.wav'), 'x');
    fs.writeFileSync(path.join(mixed, 'index.json'), '{}');
    fs.writeFileSync(path.join(mixed, 'notas.txt'), 'meu');
    const foreign = path.join(root, 'minhas-gravacoes');
    fs.mkdirSync(foreign);
    fs.writeFileSync(path.join(foreign, '01.wav'), 'x');
    fs.writeFileSync(path.join(root, 'user-000.wav'), 'x'); // record.py's
    const noIndex = path.join(root, '20260103-101010');
    fs.mkdirSync(noIndex);
    fs.writeFileSync(path.join(noIndex, '01.wav'), 'x');
    const session = s.session!;
    expect(await s.removeAll()).toBe(3);
    expect(fs.existsSync(session)).toBe(false);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.readdirSync(mixed)).toEqual(['notas.txt']);
    expect(fs.existsSync(path.join(foreign, '01.wav'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'user-000.wav'))).toBe(true);
    expect(fs.existsSync(path.join(noIndex, '01.wav'))).toBe(true);
    expect(s.session).toBeUndefined();
    expect(s.clips).toEqual([]);
  });

  it('"apagar todos" never follows a session-named link out of the root', async () => {
    const { s, root } = store();
    await s.keep(loud(), 'Jarbas');
    const outside = path.join(tmp, `outside-${seq}`);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, '01.wav'), 'x');
    fs.writeFileSync(path.join(outside, 'index.json'), '{}');
    fs.symlinkSync(outside, path.join(root, '20250101-000000'), 'junction');
    expect(await s.removeAll()).toBe(1);
    expect(fs.readdirSync(outside).sort()).toEqual(['01.wav', 'index.json']);
  });

  it('the training data derived from the clips goes only when run_pipeline.py marked it', async () => {
    const data = path.join(tmp, 'wakeword-data');
    fs.mkdirSync(data);
    for (const f of USER_DERIVED_FILES) if (f !== '.user-derived') fs.writeFileSync(path.join(data, f), 'x');
    expect(await removeUserDerived(data)).toBe(false);
    expect(fs.readdirSync(data).length).toBe(USER_DERIVED_FILES.length - 1);
    fs.writeFileSync(path.join(data, '.user-derived'), 'x');
    fs.writeFileSync(path.join(data, 'negative-stream.wav'), 'x');
    expect(await removeUserDerived(data)).toBe(true);
    expect(fs.readdirSync(data)).toEqual(['negative-stream.wav']);
  });

  it('after a restart the most recent valid session is resumed: its clips are listed and new ones append to it', async () => {
    const { s, home, root } = store();
    await s.keep(loud(), 'Jarbas');
    await s.keep(loud(), 'ei Jarbas');
    await s.keep(loud(), 'Jarbas');
    expect(await s.remove(3)).toBe(true);
    const session = s.session!;
    // an older session (not counted), a newer one with an invalid index and one with a duplicated number (skipped)
    const older = path.join(root, '20200101-000000');
    fs.mkdirSync(older);
    fs.writeFileSync(path.join(older, '01.wav'), 'x');
    fs.writeFileSync(path.join(older, 'index.json'), JSON.stringify({ version: 1, clips: [{ n: 1, file: '01.wav', phrase: 'Jarbas', recordedAt: 1 }] }));
    const broken = path.join(root, '20991231-235959');
    fs.mkdirSync(broken);
    fs.writeFileSync(path.join(broken, 'index.json'), '{"version":1,"clips":[],"extra":true}');
    const dup = path.join(root, '20991231-235958');
    fs.mkdirSync(dup);
    const e = { n: 1, file: '01.wav', phrase: 'Jarbas', recordedAt: 1 };
    fs.writeFileSync(path.join(dup, 'index.json'), JSON.stringify({ version: 1, clips: [e, e] }));
    // the "restart": a new store over the same home
    const again = RecordingStore.create({ root: recordingsRoot(home), forbidden: [repoRoot], now: () => Date.UTC(2026, 9, 6) })!;
    expect(again.clips).toEqual([]);
    expect(await again.resume()).toBe(true);
    expect(again.session).toBe(session);
    expect(again.clips.map((c) => [c.n, c.phrase])).toEqual([
      [1, 'Jarbas'],
      [2, 'ei Jarbas'],
    ]);
    expect(await again.read(2)).toEqual(loud());
    // numbering continues after the highest number listed or left on disk (a deleted 03 is gone from both: reusable)
    expect(again.lastNumber).toBe(2);
    const c = await again.keep(loud(), 'Jarbas');
    expect(c.n).toBe(3);
    expect(fs.readdirSync(root).filter((n) => /^\d{8}-\d{6}$/.test(n))).toHaveLength(4); // no new folder
    expect(JSON.parse(fs.readFileSync(path.join(session, 'index.json'), 'utf8')).clips.map((x: { n: number }) => x.n)).toEqual([1, 2, 3]);
    // only once: a store that already has a session does not switch
    expect(await again.resume()).toBe(false);
    // "apagar todos" still clears every session
    expect(await again.removeAll()).toBe(4); // 01, 02, 03 + the older session's 01
    expect(again.clips).toEqual([]);
  });

  it('resume: an indexed clip whose WAV is gone is not listed; nothing to resume → false and nothing created', async () => {
    const { s, home, root } = store();
    await s.keep(loud(), 'Jarbas');
    await s.keep(loud(), 'ei Jarbas');
    fs.rmSync(path.join(s.session!, '01.wav'));
    // a WAV the index does not list (an index write that failed and a rollback that failed too): its number is spent
    fs.writeFileSync(path.join(s.session!, '05.wav'), 'x');
    const again = RecordingStore.create({ root: recordingsRoot(home), forbidden: [repoRoot] })!;
    expect(await again.resume()).toBe(true);
    expect(again.clips.map((c) => c.n)).toEqual([2]);
    expect(again.lastNumber).toBe(5);
    expect((await again.keep(loud(), 'Jarbas')).n).toBe(6);
    const empty = store();
    expect(await empty.s.resume()).toBe(false);
    expect(fs.existsSync(empty.root)).toBe(false);
    expect(fs.existsSync(root)).toBe(true);
  });

  it('session names are local AAAAMMDD-HHMMSS', () => {
    expect(sessionName(new Date(2026, 9, 5, 9, 3, 7).getTime())).toBe('20261005-090307');
  });
});
