/*
 * The songs of the music picker ("Escolher da lista"): only names and Spotify track ids, no lyrics, audio or covers. Each id was checked against
 * open.spotify.com (oEmbed title and the embed page's artists) on 2026-12-30.
 */
export interface Song {
  title: string;
  artist: string;
  track: string;
}
export interface SongGroup {
  name: string;
  songs: readonly Song[];
}

export const MUSIC_GROUPS: readonly SongGroup[] = [
  {
    name: 'Rock clássico',
    songs: [
      { title: 'Bohemian Rhapsody', artist: 'Queen', track: '7tFiyTwD0nx5a1eklYtX2J' },
      { title: 'Hotel California', artist: 'Eagles', track: '40riOy7x9W7GXjyGp4pjAv' },
      { title: 'Stairway to Heaven', artist: 'Led Zeppelin', track: '5CQ30WqJwcep0pYcV4AMNc' },
      { title: "Sweet Child O' Mine", artist: "Guns N' Roses", track: '7o2CTH4ctstm8TNelqjb51' },
      { title: 'Back in Black', artist: 'AC/DC', track: '08mG3Y1vljYA6bvDt4Wqkj' },
    ],
  },
  {
    name: 'MPB',
    songs: [
      { title: 'Aquarela', artist: 'Toquinho', track: '4LhxdvP3lfgH3ciOyO1BX1' },
      { title: 'Águas de Março', artist: 'Elis Regina e Tom Jobim', track: '15ouqiBsgL12olEwP3COsH' },
      { title: 'Como Nossos Pais', artist: 'Belchior', track: '0BoCuzEjDEcULyknBHf3Ii' },
    ],
  },
  {
    name: 'Sertanejo raiz',
    songs: [
      { title: 'Chico Mineiro', artist: 'Tonico e Tinoco', track: '2mgR5xKh5B2ZTDVZ9ibua1' },
      { title: 'Tristeza do Jeca', artist: 'Tonico e Tinoco', track: '2dWLPQcTf0hvwMRxrDdy1X' },
      { title: 'O Menino da Porteira', artist: 'Sérgio Reis', track: '6lfDlHdveFFxM67BZNMTU6' },
      { title: 'Romaria', artist: 'Sérgio Reis', track: '1lDdfiSbf8QRWvQKBKh2TK' },
      { title: 'Tocando em Frente', artist: 'Almir Sater', track: '0tmLxce2w4Mxf9gGxRceVl' },
    ],
  },
  {
    name: 'Gauchesca',
    songs: [
      { title: 'Querência Amada', artist: 'Teixeirinha e Mary Terezinha', track: '7AvW3rSqZxFoeL9np6VmdL' },
      { title: 'Canto Alegretense', artist: 'Neto Fagundes', track: '52LAsACX01jrEWCqDUPbUr' },
      { title: 'Céu, Sol, Sul, Terra e Cor', artist: 'Leonardo', track: '2Yl4MAK4X2UKZyxt226QlG' },
      { title: 'Coração de Luto', artist: 'Teixeirinha', track: '7tZyS4ZpaLKqDEd5SzKoBu' },
    ],
  },
  {
    name: 'Trilhas',
    songs: [
      { title: 'Eye of the Tiger', artist: 'Survivor', track: '2KH16WveTQWT6KOG9Rg6e2' },
      { title: 'Gonna Fly Now (Rocky)', artist: 'Bill Conti', track: '4hszow3YBRAbGGA0WbbR6r' },
      { title: 'Main Title (Star Wars)', artist: 'John Williams', track: '7f79mwP8and3HUzda6rdvO' },
      { title: 'Chariots of Fire (Titles)', artist: 'Vangelis', track: '36qn2bFfZzUwM6eIv2XOc9' },
    ],
  },
  {
    name: 'Calmas',
    songs: [
      { title: 'What a Wonderful World', artist: 'Louis Armstrong', track: '29U7stRjqHU6rMiS8BfaI9' },
      { title: 'Imagine', artist: 'John Lennon', track: '7pKfPomDEeI4TPT6EOYjn9' },
      { title: 'Here Comes the Sun', artist: 'The Beatles', track: '6dGnYIeXmHdcikdzNNDMm2' },
      { title: 'Clair de Lune', artist: 'Debussy', track: '0qGkaEK2BDIi49Bl69ZKqf' },
      { title: 'Gymnopédie nº 1', artist: 'Erik Satie (Philippe Entremont)', track: '5NGtFXVpXSvwunEIGeviY3' },
    ],
  },
];
export const MUSIC_SONGS: readonly Song[] = MUSIC_GROUPS.flatMap((g) => g.songs);
export const songOf = (track: string): Song | undefined => MUSIC_SONGS.find((s) => s.track === track);
