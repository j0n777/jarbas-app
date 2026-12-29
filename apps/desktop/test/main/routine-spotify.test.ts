import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SpotifyPlayer, playingUri } from '../../src/main/routines/spotify';

const music = { kind: 'music' as const, track: '08mG3Y1vljYA6bvDt4Wqkj', seconds: 15 };
const URI = `spotify:track:${music.track}`;
const OTHER = 'spotify:track:0000000000000000000000';

/** Spotify's tool: closed until `open`, then ready after `bootMs`. */
function setup(o: { running?: boolean; bootMs?: number; deaf?: boolean; resumesOther?: number } = {}) {
  const calls: string[] = [];
  let readyAt = o.running === false ? Number.POSITIVE_INFINITY : 0;
  let others = o.resumesOther ?? 0;
  const s = { uri: OTHER, on: false };
  const player = new SpotifyPlayer({
    log: () => {},
    cli: () => async (args) => {
      calls.push(args.join(' '));
      if (args[0] === 'open') return ((readyAt = Date.now() + (o.bootMs ?? 4_000)), '');
      if (Date.now() < readyAt) return undefined;
      if (args[0] === 'play') {
        if (!o.deaf) ((s.on = true), (s.uri = others-- > 0 ? OTHER : args[1]!));
        return '';
      }
      if (args[0] === 'pause') return ((s.on = false), '');
      return JSON.stringify({ currently_playing: { description: 'x', uri: s.uri, is_playing: s.on } });
    },
  });
  return { player, calls, s, count: (c: string) => calls.filter((x) => x.startsWith(c)).length };
}
const go = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('SpotifyPlayer: plays one track for some seconds, then pauses it', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('already open: plays the track, checks it is that one, pauses after the seconds', async () => {
    const t = setup();
    let result: boolean | undefined;
    void t.player.play(music, new AbortController().signal).then((r) => (result = r));
    await go(14_000);
    expect(t.s).toEqual({ uri: URI, on: true });
    expect(t.player.playing).toBe(true);
    await go(2_000);
    expect(result).toBe(true);
    expect(t.s.on).toBe(false);
    expect(t.player.playing).toBe(false);
    expect(t.calls).toEqual([`play ${URI}`, 'now-playing --format json', 'now-playing --format json', 'pause']);
  });

  it('closed: opens Spotify once and plays as soon as it answers', async () => {
    const t = setup({ running: false });
    const p = t.player.play(music, new AbortController().signal);
    await go(25_000);
    expect(await p).toBe(true);
    expect(t.count('open')).toBe(1);
    expect(t.count('pause')).toBe(1);
  });

  it('another song coming on is not taken for the one asked: it asks again', async () => {
    const t = setup({ resumesOther: 2 });
    const p = t.player.play(music, new AbortController().signal);
    await go(8_000);
    expect(t.s).toEqual({ uri: URI, on: true });
    await go(15_000);
    expect(await p).toBe(true);
  });

  it('signed out or never ready: false within the limit, and nothing is left playing', async () => {
    for (const o of [{ deaf: true }, { running: false, bootMs: 1e9 }]) {
      const t = setup(o);
      const p = t.player.play(music, new AbortController().signal);
      await go(28_000);
      expect(await p).toBe(false);
      expect(t.s.on).toBe(false);
      expect(t.player.playing).toBe(false);
    }
  });

  it('"Parar" pauses at once, also when the song has just been asked for', async () => {
    for (const at of [100, 5_000]) {
      const t = setup();
      const ac = new AbortController();
      const p = t.player.play(music, ac.signal);
      await go(at);
      expect(t.s.on).toBe(true);
      ac.abort();
      await go(0);
      expect(t.s.on).toBe(false);
      await p;
    }
  });

  it('"Parar" while Spotify is still opening: the song is never asked for', async () => {
    const t = setup({ running: false });
    const ac = new AbortController();
    const p = t.player.play(music, ac.signal);
    await go(2_000);
    ac.abort();
    expect(await p).toBe(false);
    const asked = t.count('play');
    await go(60_000);
    expect(t.count('play')).toBe(asked);
    expect(t.s.on).toBe(false);
  });

  it('the user changed the song meanwhile: it is left playing', async () => {
    const t = setup();
    const p = t.player.play(music, new AbortController().signal);
    await go(5_000);
    t.s.uri = OTHER;
    await go(12_000);
    expect(await p).toBe(true);
    expect(t.s.on).toBe(true);
    expect(t.count('pause')).toBe(0);
  });

  it('no tool, an invalid track or an abort before it: nothing runs', async () => {
    const none = new SpotifyPlayer({ log: () => {}, cli: () => undefined });
    expect(await none.play(music, new AbortController().signal)).toBe(false);
    const t = setup();
    expect(await t.player.play({ ...music, track: 'x" & calc' }, new AbortController().signal)).toBe(false);
    expect(await t.player.play(music, AbortSignal.abort())).toBe(false);
    expect(t.calls).toEqual([]);
  });

  it('playingUri reads only a song that is on', () => {
    expect(playingUri(JSON.stringify({ currently_playing: { uri: URI, is_playing: true } }))).toBe(URI);
    for (const j of [undefined, '', 'null', '{}', '{"currently_playing":null}', JSON.stringify({ currently_playing: { uri: URI, is_playing: false } })]) expect(playingUri(j)).toBeUndefined();
  });
});
