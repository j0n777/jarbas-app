/*
 * The brain's PC tools (open a program, open a link, run one PowerShell command): the pure parts shared by the policy
 * (which decides the card) and the daemon (which acts). Nothing here touches the machine.
 */

export const LINK_MAX = 2000;
/** Schemes that open with no card: the web (https) and the Spotify app. */
export const LINK_SCHEMES_NO_CARD: readonly string[] = ['https', 'spotify'];
/** Schemes that open only after a card: plain http, a mail draft, a phone call, a WhatsApp chat. */
export const LINK_SCHEMES_CARD: readonly string[] = ['http', 'mailto', 'tel', 'whatsapp'];
/** Everything else is refused, ms-settings, file, javascript, data, vbscript, ftp, steam, search-ms… included. */
export const LINK_REFUSED = 'esse tipo de link não é aberto pelo Jarbas (só https, http, spotify:, mailto:, tel: e whatsapp:)';

export type LinkCheck = { ok: true; href: string; scheme: string; host: string; card: boolean } | { ok: false; reason: string };

// whitespace, control and format characters, quotes, angle brackets, backtick and backslash never belong in a link we open
const LINK_FORBIDDEN = /[\s\p{Cc}\p{Cf}"<>`\\^|{}]/u;
const SPOTIFY_URI = /^spotify:[A-Za-z0-9:_%.-]{1,300}$/;
const TEL_URI = /^tel:[+0-9().;*#-]{1,40}$/i;

/** Judges a link the brain wants opened. `href` is what is opened: normalized for web links, as given for spotify:. */
export function checkLink(raw: string): LinkCheck {
  if (typeof raw !== 'string') return { ok: false, reason: 'link inválido' };
  let url = raw.trim();
  // a Spotify search the brain wrote in plain words ("spotify:search:legião urbana", real run): encode the words here
  const search = /^spotify:search:(.*)$/is.exec(url);
  if (search) {
    let words = search[1]!;
    try {
      words = decodeURIComponent(words);
    } catch {
      // not encoded: take the words as they are
    }
    words = words.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (words === '') return { ok: false, reason: 'link do Spotify inválido' };
    url = `spotify:search:${encodeURIComponent(words).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
  }
  if (url === '' || url.length > LINK_MAX) return { ok: false, reason: 'link vazio ou longo demais' };
  if (LINK_FORBIDDEN.test(url)) return { ok: false, reason: 'link com espaço, aspas ou caractere de controle' };
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(url)?.[1]?.toLowerCase();
  if (scheme === undefined || ![...LINK_SCHEMES_NO_CARD, ...LINK_SCHEMES_CARD].includes(scheme)) return { ok: false, reason: LINK_REFUSED };
  if (scheme === 'spotify') return SPOTIFY_URI.test(url) ? { ok: true, href: url, scheme, host: '', card: false } : { ok: false, reason: 'link do Spotify inválido' };
  if (scheme === 'tel') return TEL_URI.test(url) ? { ok: true, href: url, scheme, host: '', card: true } : { ok: false, reason: 'número inválido' };
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { ok: false, reason: 'link inválido' };
  }
  if (u.username !== '' || u.password !== '') return { ok: false, reason: 'link com usuário e senha não é aberto' };
  if ((scheme === 'http' || scheme === 'https') && u.hostname === '') return { ok: false, reason: 'link sem endereço' };
  return { ok: true, href: u.href, scheme, host: scheme === 'http' || scheme === 'https' ? u.hostname : '', card: LINK_SCHEMES_CARD.includes(scheme) };
}

/** `runas` / `-Verb RunAs` / sudo: the Jarbas never asks Windows for administrator rights. */
export const ELEVATION = /\b(?:runas|sudo|gsudo)\b|-verb\s+['"]?runas/i;
export const REFUSE_ELEVATION = 'o Jarbas não executa nada como administrador';
export const PC_UNAVAILABLE = 'o controle do computador está indisponível';
export const PC_OUTPUT_CAP = 8000;
export const PROGRAM_NAME_MAX = 80;
