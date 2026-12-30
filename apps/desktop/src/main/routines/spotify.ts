import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { type RoutineAction, SPOTIFY_RESULTS_MAX, type SpotifySearchResult, SpotifyQuery, type SpotifyTrack, SpotifyTrackId } from '@jarbas/protocol';
import type { Log } from '../layout-store';
import { cleanText } from '../world/feed';

/*
 * Modo Jarvis: plays one Spotify track for some seconds and pauses it, through `spotify_cli.exe`, the command-line tool the Spotify app
 * itself installs (found live on 2026-12-16 with the Store version 1.313). No account, key or network of ours. A `spotify:track:` link
 * is NOT enough: the app only shows the page, and a "play" then resumes whatever it had last. So the track playing is read back and
 * must be the one asked; anything else counts as "could not play". The only text that reaches the command line is the 22-character id.
 */
const CALL_MS = 8_000;
/** Spotify closed: opening it and signing the session in. */
const START_MS = 25_000;
const RETRY_MS = 700;

/** Where Spotify puts its tool: the alias Windows keeps for the Store app, then the folder of the site's installer (not proven live). */
function findCli(): string | undefined {
  if (process.platform !== 'win32') return undefined;
  const { LOCALAPPDATA, APPDATA } = process.env;
  for (const file of [LOCALAPPDATA && path.join(LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'spotify_cli.exe'), APPDATA && path.join(APPDATA, 'Spotify', 'spotify_cli.exe')]) {
    if (!file) continue;
    try {
      fs.lstatSync(file); // the alias is a reparse point, which `stat` cannot follow
      return file;
    } catch {
      /* not there */
    }
  }
  return undefined;
}

/** What the tool printed, or undefined when it failed (Spotify closed, signed out, too slow). */
export type SpotifyCli = (args: readonly string[]) => Promise<string | undefined>;

const realCli = (): SpotifyCli | undefined => {
  const file = findCli();
  return file === undefined ? undefined : (args) => new Promise((resolve) => execFile(file, [...args], { timeout: CALL_MS, windowsHide: true, maxBuffer: 256 * 1024 }, (err, out) => resolve(err ? undefined : out)));
};

/** The track Spotify is playing right now (its URI), or undefined: paused, nothing, or an answer of another shape. */
export function playingUri(json: string | undefined): string | undefined {
  try {
    const now = (JSON.parse(json ?? '') as { currently_playing?: { uri?: unknown; is_playing?: unknown } | null } | null)?.currently_playing;
    return now?.is_playing === true && typeof now.uri === 'string' ? now.uri : undefined;
  } catch {
    return undefined;
  }
}

const record = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {});

/** The tracks of `search --format json`, or undefined when it is not an answer of that shape. Every text is someone else's: cleaned and capped. */
export function parseSearch(json: string): SpotifyTrack[] | undefined {
  let list: unknown;
  try {
    const d = record(JSON.parse(json));
    list = Array.isArray(d.tracks) ? d.tracks : record(d.tracks).items;
  } catch {
    return undefined;
  }
  if (!Array.isArray(list)) return undefined;
  const out = new Map<string, SpotifyTrack>();
  for (const raw of list) {
    const t = record(raw);
    const track = typeof t.uri === 'string' ? /^spotify:track:([A-Za-z0-9]{22})$/.exec(t.uri)?.[1] : undefined;
    const title = cleanText(t.name ?? t.title, 120);
    if (track === undefined || title === undefined || out.has(track)) continue;
    const names = Array.isArray(t.artists) ? t.artists.map((a) => (typeof a === 'string' ? a : record(a).name)) : [t.artist];
    const artist = cleanText(names.filter((n) => typeof n === 'string').join(', '), 120) ?? '';
    out.set(track, { track, title, artist });
    if (out.size >= SPOTIFY_RESULTS_MAX) break;
  }
  return [...out.values()];
}

/** "Buscar pelo nome": one `search` call, never `open` or `play`. The text is one argument of execFile (no shell). */
export async function searchTracks(cli: SpotifyCli | undefined, query: string): Promise<SpotifySearchResult> {
  const none = (status: SpotifySearchResult['status']): SpotifySearchResult => ({ status, tracks: [] });
  const q = SpotifyQuery.safeParse(query);
  if (!q.success) return none('failed');
  if (!cli) return none('no_app');
  const out = await cli(['search', q.data.trim(), '--type', 'track', '--limit', String(SPOTIFY_RESULTS_MAX), '--format', 'json']);
  const tracks = out === undefined ? undefined : parseSearch(out);
  if (tracks) return { status: 'ok', tracks };
  const status = await cli(['status', '--format', 'json']);
  let running = false;
  try {
    running = record(JSON.parse(status ?? '')).running === true;
  } catch {
    /* "not running" in words */
  }
  return none(running ? 'failed' : 'closed');
}

export interface SpotifyPlayerOptions {
  log: Log;
  /** Tests: the tool (default: the one Spotify installed; undefined when there is none). */
  cli?: () => SpotifyCli | undefined;
}

export class SpotifyPlayer {
  readonly #o: SpotifyPlayerOptions;
  #playing = false;

  constructor(o: SpotifyPlayerOptions) {
    this.#o = o;
  }

  search(query: string): Promise<SpotifySearchResult> {
    return searchTracks((this.#o.cli ?? realCli)(), query);
  }

  /** From the moment the track is asked for until it is paused. */
  get playing(): boolean {
    return this.#playing;
  }

  /** True once the track played and was paused; false: it could not be played. An abort pauses at once. */
  async play(a: Extract<RoutineAction, { kind: 'music' }>, signal: AbortSignal): Promise<boolean> {
    const cli = (this.#o.cli ?? realCli)();
    if (!cli || !SpotifyTrackId.safeParse(a.track).success || signal.aborted) {
      if (!cli) this.#o.log('routines: no spotify', { code: 'music_unavailable' });
      return false;
    }
    const uri = `spotify:track:${a.track}`;
    const now = () => cli(['now-playing', '--format', 'json']).then(playingUri);
    const wait = (ms: number) =>
      new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        const done = () => (clearTimeout(t), signal.removeEventListener('abort', done), resolve());
        const t = setTimeout(done, ms);
        signal.addEventListener('abort', done, { once: true });
      });
    let asked = false;
    this.#playing = true;
    try {
      const deadline = Date.now() + START_MS;
      let opened = false;
      for (;;) {
        if ((await cli(['play', uri])) !== undefined) {
          asked = true;
          await wait(RETRY_MS);
          if (signal.aborted) return true;
          if ((await now()) === uri) break;
        } else if (!opened && !signal.aborted) {
          opened = true;
          await cli(['open']);
        }
        await wait(RETRY_MS);
        if (signal.aborted) return false;
        if (Date.now() >= deadline) {
          this.#o.log('routines: spotify did not play', { code: 'music_unavailable' });
          return false;
        }
      }
      await wait(a.seconds * 1000);
      // the user picked another song meanwhile: it is theirs
      if (!signal.aborted && (await now()) !== uri) asked = false;
      return true;
    } finally {
      if (asked) await cli(['pause']);
      this.#playing = false;
    }
  }
}

/** TEST ONLY (the e2e's fake voice gate): no music, no browser, no network. Writes what it would have done to the log. */
export const fakeSpotifySearch = async (): Promise<SpotifySearchResult> => ({ status: 'ok', tracks: [{ track: '4LhxdvP3lfgH3ciOyO1BX1', title: 'Aquarela', artist: 'Toquinho' }] });
export const fakeRoutineWorld = (log: Log) => ({
  playMusic: (a: Extract<RoutineAction, { kind: 'music' }>, signal: AbortSignal): Promise<boolean> =>
    new Promise((resolve) => {
      log('TEST ONLY: routine music', { track: a.track, seconds: a.seconds });
      const t = setTimeout(() => resolve(true), 3_000);
      signal.addEventListener('abort', () => (clearTimeout(t), log('TEST ONLY: routine music paused'), resolve(true)), { once: true });
    }),
  openSite: async (url: string): Promise<void> => log('TEST ONLY: routine site', { url }),
  news: async () => ({ lines: ['No Jornal Bitcoin: manchete de teste.', 'Bitcoin a cerca de 42 mil dólares.'], partial: false }),
});
