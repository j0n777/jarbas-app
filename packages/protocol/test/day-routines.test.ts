import { describe, expect, it } from 'vitest';
import { MUSIC_GROUPS, MUSIC_SONGS, READY_ROUTINES, ROUTINE_ACTIONS_MAX, RoutineAction, RoutineInput, SpotifyTrackId, songOf, SpotifySearchRequest } from '../src';

describe('ready routines (Bom dia, Boa tarde, Boa noite)', () => {
  it('are three valid phrase routines with their own shows', () => {
    expect(READY_ROUTINES.map((r) => r.trigger.kind === 'phrase' && r.trigger.text)).toEqual(['bom dia', 'boa tarde', 'boa noite']);
    for (const r of READY_ROUTINES) {
      expect(RoutineInput.safeParse(r).success, r.name).toBe(true);
      expect(r.actions.length).toBeLessThanOrEqual(ROUTINE_ACTIONS_MAX);
    }
    const [morning, afternoon, night] = READY_ROUTINES.map((r) => r.actions);
    expect(morning!.map((a) => a.kind)).toEqual(['music', 'greet', 'open_sites', 'news', 'briefing']);
    expect(afternoon!.map((a) => a.kind)).toEqual(['music', 'greet', 'news', 'recap']);
    expect(night!.map((a) => a.kind)).toEqual(['music', 'greet', 'news', 'recap', 'news']);
    expect(afternoon).toContainEqual({ kind: 'recap', since: 'morning' });
    expect(night).toContainEqual({ kind: 'recap', since: 'day' });
  });
  it('recap takes only a known period', () => {
    expect(RoutineAction.safeParse({ kind: 'recap', since: 'week' }).success).toBe(false);
    expect(RoutineAction.safeParse({ kind: 'news', sources: ['mercado'], items: 1 }).success).toBe(true);
  });
});

describe('music catalogue', () => {
  it('has about two dozen songs in groups, unique and with valid ids', () => {
    expect(MUSIC_GROUPS.map((g) => g.name)).toEqual(['Rock clássico', 'MPB', 'Sertanejo raiz', 'Gauchesca', 'Trilhas', 'Calmas']);
    expect(MUSIC_SONGS.length).toBeGreaterThanOrEqual(20);
    for (const s of MUSIC_SONGS) expect(SpotifyTrackId.safeParse(s.track).success, s.title).toBe(true);
    expect(new Set(MUSIC_SONGS.map((s) => s.track)).size).toBe(MUSIC_SONGS.length);
    expect(songOf('08mG3Y1vljYA6bvDt4Wqkj')?.title).toBe('Back in Black');
    expect(songOf('x')).toBeUndefined();
  });
});

describe('spotify_search request', () => {
  it('refuses long, empty, dash-leading and control-character queries', () => {
    const ok = (query: string) => SpotifySearchRequest.safeParse({ type: 'spotify_search', id: 'a1', query }).success;
    expect(ok('aquarela')).toBe(true);
    for (const q of ['', '   ', 'a'.repeat(81), '-x', '  --help', 'a\nb', 'a\u0000b']) expect(ok(q), JSON.stringify(q)).toBe(false);
  });
});
