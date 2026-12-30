import { MUSIC_GROUPS, ROUTINE_SITE_URL_MAX, SPOTIFY_QUERY_MAX, SpotifyQuery, type SpotifySearchResult, type SpotifyTrack, songOf, spotifyTrackId } from '@jarbas/protocol';
import { useState } from 'react';

export const SEARCH_MESSAGE: Record<Exclude<SpotifySearchResult['status'], 'ok'>, string> = {
  no_app: 'O Spotify não está instalado neste computador. A lista e o link continuam funcionando.',
  closed: 'O Spotify está fechado: abra o app e busque de novo. A lista e o link continuam funcionando.',
  failed: 'A busca não funcionou agora. A lista e o link continuam funcionando.',
};
export const SEARCH_EMPTY = 'Nada encontrado com esse nome.';
const BAD_QUERY = 'Digite o nome da música (sem começar com “-”).';

/**
 * The music of a `music` action, three ways: the built-in list of classics, a search by name in Spotify (main runs it; nothing plays) and
 * a pasted link. Only the track id is kept. The link field keeps what was typed; the draft gets the id once it parses and the raw text
 * until then (so Salvar refuses it with a clear message instead of keeping the old track).
 */
export function MusicPicker({ n, track, onChange, search }: { n: number; track: string; onChange(track: string): void; search(query: string): Promise<SpotifySearchResult> }) {
  const [text, setText] = useState(track);
  const [seen, setSeen] = useState(track);
  const [query, setQuery] = useState('');
  const [looking, setLooking] = useState(false);
  const [found, setFound] = useState<SpotifyTrack[]>([]);
  const [message, setMessage] = useState<string | undefined>();
  const [picked, setPicked] = useState<SpotifyTrack | undefined>();
  if (track !== seen) {
    setSeen(track);
    if ((spotifyTrackId(text) ?? text) !== track) setText(track);
  }
  const choose = (next: string) => {
    setText(next);
    setSeen(next);
    onChange(next);
  };
  const look = async () => {
    if (looking) return;
    setFound([]);
    if (!SpotifyQuery.safeParse(query).success) return setMessage(BAD_QUERY);
    setMessage(undefined);
    setLooking(true);
    const r = await search(query.trim());
    setLooking(false);
    setFound(r.tracks);
    setMessage(r.status !== 'ok' ? SEARCH_MESSAGE[r.status] : r.tracks.length === 0 ? SEARCH_EMPTY : undefined);
  };
  const song = songOf(track) ?? (picked?.track === track ? picked : undefined);
  return (
    <div className="jr-music">
      {song && <span className="jdlg-hint">{`Música escolhida: ${song.title}${song.artist === '' ? '' : ` (${song.artist})`}`}</span>}
      <label className="jab-field">
        <span className="jdlg-label">Escolher da lista</span>
        <select aria-label={`Música da lista da ação ${n}`} value={songOf(track) ? track : ''} onChange={(e) => e.target.value !== '' && choose(e.target.value)}>
          <option value="">(escolha uma música)</option>
          {MUSIC_GROUPS.map((g) => (
            <optgroup key={g.name} label={g.name}>
              {g.songs.map((s) => (
                <option key={s.track} value={s.track}>{`${s.title} (${s.artist})`}</option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>
      <div className="jab-field">
        <span className="jdlg-label">Buscar pelo nome</span>
        <div className="jdlg-row">
          <input
            aria-label={`Nome da música da ação ${n}`}
            placeholder="Nome da música ou do artista"
            value={query}
            maxLength={SPOTIFY_QUERY_MAX}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void look();
              }
            }}
          />
          <button type="button" className="jdlg-btn" aria-label={`Buscar no Spotify da ação ${n}`} disabled={looking || query.trim() === ''} onClick={() => void look()}>
            {looking ? 'Buscando…' : 'Buscar'}
          </button>
        </div>
        {message && (
          <span role="status" className="jdlg-hint">
            {message}
          </span>
        )}
        {found.map((t) => (
          <button
            key={t.track}
            type="button"
            className="jdlg-btn ghost jr-result"
            aria-pressed={t.track === track}
            onClick={() => {
              setPicked(t);
              choose(t.track);
            }}
          >
            {t.artist === '' ? t.title : `${t.title} (${t.artist})`}
          </button>
        ))}
      </div>
      <label className="jab-field">
        <span className="jdlg-label">Colar link</span>
        <input
          aria-label={`Link do Spotify da ação ${n}`}
          placeholder="Link da música no Spotify"
          value={text}
          maxLength={ROUTINE_SITE_URL_MAX}
          onChange={(e) => {
            const next = spotifyTrackId(e.target.value) ?? e.target.value;
            setText(e.target.value);
            setSeen(next);
            onChange(next);
          }}
        />
      </label>
    </div>
  );
}
