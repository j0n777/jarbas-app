import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseSearch, searchTracks } from '../../src/main/routines/spotify';

/*
 * NOT a recording: Spotify was closed when this was written. The shape follows the key names found in spotify_cli.exe (tracks, top_hit,
 * uri, name, artists, artist).
 */
const fixture = fs.readFileSync(path.join(__dirname, '../fixtures/routines/spotify-search.json'), 'utf8');

const cli = (answers: Record<string, string | undefined>) => {
  const calls: (readonly string[])[] = [];
  return { calls, run: async (args: readonly string[]) => (calls.push(args), answers[args[0]!]) };
};

describe('spotify search', () => {
  it('keeps only tracks with a valid id, cleaned, once each', () => {
    expect(parseSearch(fixture)).toEqual([
      { track: '4LhxdvP3lfgH3ciOyO1BX1', title: 'Aquarela', artist: 'Toquinho' },
      { track: '5JP9AC0yt5Q2wtWjY9Atv9', title: 'Aquarela', artist: 'Toquinho, Carlinhos Brown' },
      { track: '2UsFMuIbk6vnb12qj571jO', title: 'Aquarela (ao vivo)', artist: 'Toquinho' },
    ]);
  });
  it('caps at 6 and accepts nothing from another shape', () => {
    const many = JSON.stringify({ tracks: Array.from({ length: 20 }, (_, i) => ({ uri: `spotify:track:${String(i).padStart(22, 'a')}`, name: 'x'.repeat(500) })) });
    const out = parseSearch(many)!;
    expect(out).toHaveLength(6);
    expect(out[0]!.title).toHaveLength(120);
    for (const bad of ['', 'Spotify desktop client is not running', '{}', 'null', '{"tracks":5}']) expect(parseSearch(bad), bad).toBeUndefined();
  });
  it('passes the text as one argument of `search`', async () => {
    const t = cli({ search: fixture });
    const r = await searchTracks(t.run, '  águas de março & "x" ');
    expect(r.status).toBe('ok');
    expect(t.calls).toEqual([['search', 'águas de março & "x"', '--type', 'track', '--limit', '6', '--format', 'json']]);
  });
  it('refuses unsafe text without running anything', async () => {
    const t = cli({ search: fixture });
    for (const q of ['', ' ', '-x', '--help', 'a\nb', 'a'.repeat(81)]) expect(await searchTracks(t.run, q), q).toEqual({ status: 'failed', tracks: [] });
    expect(t.calls).toEqual([]);
  });
  it('says when there is no app, when it is closed, and never opens or plays it', async () => {
    expect(await searchTracks(undefined, 'x')).toEqual({ status: 'no_app', tracks: [] });
    const closed = cli({});
    expect(await searchTracks(closed.run, 'x')).toEqual({ status: 'closed', tracks: [] });
    expect(closed.calls.map((c) => c[0])).toEqual(['search', 'status']);
    const odd = cli({ status: '{"running":true,"logged_in":true}' });
    expect(await searchTracks(odd.run, 'x')).toEqual({ status: 'failed', tracks: [] });
  });
});
