import { z } from 'zod';
import { AutonomyLevel } from './autonomy';
import { SKILL_ARGS_MAX, SkillName } from './skills';

/*
 * Plan 3R — routines (spec §2). Shapes shared by the desktop's main process (routines.json, the runner), its renderer
 * (the "Rotinas" dialog validates the same shape before sending) and the audit detail. Routines never travel to the
 * daemon or the brain: only the strict `voice_event {event:'routine'}` detail does.
 */
export const ROUTINES_MAX = 20;
export const ROUTINE_ACTIONS_MAX = 8;
export const ROUTINE_NAME_MAX = 60;
export const ROUTINE_PHRASE_MAX = 60;
/** Words of a phrase trigger after folding (checked by @jarbas/voice routineProblems, which has the fold). */
export const ROUTINE_PHRASE_WORDS_MAX = 5;
export const ROUTINE_SPEAK_MAX = 200;
export const ROUTINE_BRAIN_SAY_MAX = 500;
/** One routine at a time, this long in total (spec §1). */
export const ROUTINE_BUDGET_MS = 60_000;
/** A daily routine fires within this of its time (the app opening at 8:07 for an 8:00 routine); never later. */
export const ROUTINE_DAILY_TOLERANCE_MS = 10 * 60_000;
export const ROUTINE_DAILY_CHECK_MS = 30_000;
/** Lote G: an interval routine runs every N minutes (5 to 1440) and at most this many times per local day (a monitor must not burn the subscription). */
export const ROUTINE_INTERVAL_MIN = 5;
export const ROUTINE_INTERVAL_MAX = 1440;
export const ROUTINE_INTERVAL_DAILY_CAP = 48;
/** Vision: a `chegada` routine fires when the user is seen again after being away at least this many hours (default 4), at most once per local day. */
export const ROUTINE_ARRIVAL_HOURS_MIN = 1;
export const ROUTINE_ARRIVAL_HOURS_MAX = 48;
export const ROUTINE_ARRIVAL_HOURS_DEFAULT = 4;
/** The briefing after normalizeForSpeech (spec §4). */
export const BRIEFING_MAX = 600;
export const BRIEFING_TITLES = 3;

/** Modo Jarvis: a `music` action plays this many seconds, then pauses (it must fit the routine's budget with the speech). */
export const ROUTINE_MUSIC_SECONDS_MIN = 5;
export const ROUTINE_MUSIC_SECONDS_MAX = 25;
export const ROUTINE_SITES_MAX = 5;
export const ROUTINE_SITE_URL_MAX = 500;
export const ROUTINE_NEWS_ITEMS_MAX = 5;
/** What the last routine said, kept in memory for the screen (the voice may be off). */
export const ROUTINE_SAID_MAX = 3_000;

export const RoutineId = z.string().regex(/^[a-z0-9-]{1,32}$/);
export type RoutineId = z.infer<typeof RoutineId>;
const text = (max: number) => z.string().min(1).max(max);
/** A skill request is one clean line: no quotes, %, !, line breaks or NUL (the claude command line could not carry them; the daemon refuses them too). */
export const SKILL_ARGS_UNSAFE = /["%!\r\n\0]/;

/** The 22 characters that name a Spotify track: the only part of a link that is kept, so nothing else ever reaches the opener. */
export const SpotifyTrackId = z.string().regex(/^[A-Za-z0-9]{22}$/);
/** The track id in what the user pasted (`https://open.spotify.com/intl-pt/track/<id>?si=…`, `spotify:track:<id>` or the id), or undefined. */
export function spotifyTrackId(pasted: string): string | undefined {
  const s = pasted.trim();
  const id = /^(?:https:\/\/open\.spotify\.com\/(?:intl-[a-z-]{2,8}\/)?track\/|spotify:track:)?([A-Za-z0-9]{22})(?:[?#].*)?$/.exec(s)?.[1];
  return id;
}

/** A site a routine opens in the user's browser: https only, a real host, no user:password@. */
export function isRoutineSite(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return u.protocol === 'https:' && u.username === '' && u.password === '' && u.hostname.includes('.');
}

/** The fixed sources the app itself reads (headlines and numbers, never through the brain). */
export const RoutineNewsSource = z.enum(['jornal_bitcoin', 'gasnow', 'endtimes', 'mercado']);
export type RoutineNewsSource = z.infer<typeof RoutineNewsSource>;

export const RoutineTrigger = z.discriminatedUnion('kind', [
  /** A short phrase after the wake ("Jarbas" or two claps): exact match after folding, ≤ 5 words. */
  z.object({ kind: z.literal('phrase'), text: text(ROUTINE_PHRASE_MAX) }).strict(),
  /** Three claps (at most one routine). */
  z.object({ kind: z.literal('claps3') }).strict(),
  /** Every day at hh:mm local time. */
  z.object({ kind: z.literal('daily'), hour: z.number().int().min(0).max(23), minute: z.number().int().min(0).max(59) }).strict(),
  /** The app opened and the daemon connection is open (once per process; at most one routine). */
  z.object({ kind: z.literal('start') }).strict(),
  /** Lote G: every N minutes while the app is open (no catch-up after a sleep: one run, then the clock restarts). */
  z.object({ kind: z.literal('intervalo'), minutes: z.number().int().min(ROUTINE_INTERVAL_MIN).max(ROUTINE_INTERVAL_MAX) }).strict(),
  /** Vision (camera on): the user was seen again after being away ≥ `awayHours` hours; once per local day, never while the camera is off. */
  z.object({ kind: z.literal('chegada'), awayHours: z.number().int().min(ROUTINE_ARRIVAL_HOURS_MIN).max(ROUTINE_ARRIVAL_HOURS_MAX) }).strict(),
]);
export type RoutineTrigger = z.infer<typeof RoutineTrigger>;
export type RoutineTriggerKind = RoutineTrigger['kind'];
export const ROUTINE_TRIGGER_KINDS: readonly RoutineTriggerKind[] = ['phrase', 'claps3', 'daily', 'start', 'intervalo', 'chegada'];

/** The session kinds `open_project` may open (the New session dialog's list, with its names). */
export const ROUTINE_PRESETS = ['claude', 'shell', 'codex', 'hermes', 'gemini', 'antigravity', 'opencode'] as const;
export type RoutinePreset = (typeof ROUTINE_PRESETS)[number];
export const ROUTINE_PRESET_LABEL: Readonly<Record<RoutinePreset, string>> = { claude: 'Claude Code', shell: 'Shell', codex: 'Codex', hermes: 'Hermes', gemini: 'Gemini CLI (antigo)', antigravity: 'Gemini (Antigravity)', opencode: 'OpenCode' };

/** The closed list of actions (spec §2/§5): nothing here runs a command, writes into a session or raises a level. */
export const RoutineAction = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('speak'), text: text(ROUTINE_SPEAK_MAX) }).strict(),
  /** Composed by the app from list_tasks / list_brain_requests / list_sessions / get_autonomy, never by the brain. */
  z.object({ kind: z.literal('briefing') }).strict(),
  /** What the sessions finished and what waits ('morning'), or the day's wrap-up ('day'): composed by the app from the task and session lists, never by the brain. */
  z.object({ kind: z.literal('recap'), since: z.enum(['morning', 'day']) }).strict(),
  /** `projectId` is the canonical root of a registered project (`Project.root`: its only id). No `preset` = Claude Code. */
  z.object({ kind: z.literal('open_project'), projectId: z.string().min(1).max(1024), preset: z.enum(ROUTINE_PRESETS).optional() }).strict(),
  /** Brings the task's card to the front in the renderer; sends nothing to any session. */
  z.object({ kind: z.literal('focus_task'), taskId: z.number().int().positive() }).strict(),
  /** Only if `level` ≤ the current global level (autonomyRank); equal = no-op; higher → refused (autonomy_raise). */
  z.object({ kind: z.literal('lower_autonomy'), level: AutonomyLevel }).strict(),
  z
    .object({ kind: z.literal('voice'), enabled: z.boolean().optional(), muted: z.boolean().optional() })
    .strict()
    .refine((a) => a.enabled !== undefined || a.muted !== undefined, { message: 'empty voice action' }),
  z.object({ kind: z.literal('new_conversation') }).strict(),
  /** brain_say {origin:'voice'}: the same gate as a spoken request; a routine never confirms anything. */
  z.object({ kind: z.literal('brain_say'), text: text(ROUTINE_BRAIN_SAY_MAX) }).strict(),
  /** Front 4 (v9): runs an installed skill in a registered project (`projectId` = its root, like open_project). The daemon builds the prompt; `args` is one line. */
  z.object({ kind: z.literal('run_skill'), skill: SkillName, projectId: z.string().min(1).max(1024), args: text(SKILL_ARGS_MAX).refine((a) => !SKILL_ARGS_UNSAFE.test(a), { message: 'unsafe skill args' }).optional() }).strict(),
  /** Modo Jarvis: "Bom dia/Boa tarde/Boa noite, ‹nome›." by the local hour, with the name of the Alma (no name: only the greeting). */
  z.object({ kind: z.literal('greet') }).strict(),
  /** Modo Jarvis: plays one Spotify track for `seconds` and pauses it. Without Spotify the routine goes on (music_unavailable). */
  z.object({ kind: z.literal('music'), track: SpotifyTrackId, seconds: z.number().int().min(ROUTINE_MUSIC_SECONDS_MIN).max(ROUTINE_MUSIC_SECONDS_MAX) }).strict(),
  /** Modo Jarvis: opens the sites in the user's default browser. */
  z.object({ kind: z.literal('open_sites'), urls: z.array(text(ROUTINE_SITE_URL_MAX).refine(isRoutineSite, { message: 'https only' })).min(1).max(ROUTINE_SITES_MAX) }).strict(),
  /** Modo Jarvis: `items` headlines of each news source and the market numbers, read by the app (a source that fails is left out). */
  z.object({ kind: z.literal('news'), sources: z.array(RoutineNewsSource).min(1).max(RoutineNewsSource.options.length), items: z.number().int().min(1).max(ROUTINE_NEWS_ITEMS_MAX) }).strict(),
]);
export type RoutineAction = z.infer<typeof RoutineAction>;
export type RoutineActionKind = RoutineAction['kind'];
export const ROUTINE_ACTION_KINDS: readonly RoutineActionKind[] = ['speak', 'briefing', 'recap', 'open_project', 'focus_task', 'lower_autonomy', 'voice', 'new_conversation', 'brain_say', 'run_skill', 'greet', 'music', 'open_sites', 'news'];

export const Routine = z
  .object({
    id: RoutineId,
    name: text(ROUTINE_NAME_MAX),
    enabled: z.boolean(),
    trigger: RoutineTrigger,
    actions: z.array(RoutineAction).min(1).max(ROUTINE_ACTIONS_MAX),
    /** Written by main alone, at each dispatch (the daily trigger never repeats after a restart). */
    lastRunAt: z.number().int().nonnegative().optional(),
    /** Written by main alone: when an interval routine is due next (persisted, so a restart does not restart the clock). */
    nextRunAt: z.number().int().nonnegative().optional(),
    /** Written by main alone: the interval runs of the local day `day` (the daily cap). */
    runs: z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), n: z.number().int().nonnegative() }).strict().optional(),
  })
  .strict();
export type Routine = z.infer<typeof Routine>;
/** What the renderer may send: a routine without the fields main writes (lastRunAt, nextRunAt, runs). */
export const RoutineInput = Routine.omit({ lastRunAt: true, nextRunAt: true, runs: true }).strict();
export type RoutineInput = z.infer<typeof RoutineInput>;

/**
 * Modo Jarvis, the ready-made start: three claps → Back in Black for 15 s, the greeting with the name, the three sites of Jarbas's
 * creator, two headlines, the market and the day. Never seeded on: the tutorial (or the "Rotinas" dialog) creates it after the user saw it.
 */
export const JARVIS_ROUTINE: RoutineInput = {
  id: 'modo-jarvis',
  name: 'Modo Jarvis',
  enabled: true,
  trigger: { kind: 'claps3' },
  actions: [
    { kind: 'music', track: '08mG3Y1vljYA6bvDt4Wqkj', seconds: 15 },
    { kind: 'greet' },
    { kind: 'open_sites', urls: ['https://endtimes.live/', 'https://jornalbitcoin.com.br/', 'https://gasnow.tools/'] },
    { kind: 'news', sources: ['jornal_bitcoin', 'gasnow'], items: 2 },
    { kind: 'briefing' },
  ],
};

/** The three ready-made shows of the "Rotinas" dialog. Offered, never seeded: the user adds them (switched off) with a click. */
export const READY_ROUTINES: readonly RoutineInput[] = [
  {
    id: 'rotina-bom-dia',
    name: 'Bom dia',
    enabled: false,
    trigger: { kind: 'phrase', text: 'bom dia' },
    actions: [
      { kind: 'music', track: '6dGnYIeXmHdcikdzNNDMm2', seconds: 15 },
      { kind: 'greet' },
      { kind: 'open_sites', urls: ['https://jornalbitcoin.com.br/', 'https://endtimes.live/'] },
      { kind: 'news', sources: ['jornal_bitcoin', 'endtimes', 'gasnow', 'mercado'], items: 2 },
      { kind: 'briefing' },
    ],
  },
  {
    id: 'rotina-boa-tarde',
    name: 'Boa tarde',
    enabled: false,
    trigger: { kind: 'phrase', text: 'boa tarde' },
    actions: [
      { kind: 'music', track: '4LhxdvP3lfgH3ciOyO1BX1', seconds: 8 },
      { kind: 'greet' },
      { kind: 'news', sources: ['gasnow', 'mercado'], items: 1 },
      { kind: 'recap', since: 'morning' },
    ],
  },
  {
    id: 'rotina-boa-noite',
    name: 'Boa noite',
    enabled: false,
    trigger: { kind: 'phrase', text: 'boa noite' },
    actions: [
      { kind: 'music', track: '29U7stRjqHU6rMiS8BfaI9', seconds: 20 },
      { kind: 'greet' },
      { kind: 'news', sources: ['gasnow', 'mercado'], items: 1 },
      { kind: 'recap', since: 'day' },
      { kind: 'news', sources: ['jornal_bitcoin', 'endtimes'], items: 2 },
    ],
  },
];
/** What each ready routine does, in the card's words (by id). */
export const READY_ROUTINE_ABOUT: Readonly<Record<string, string>> = {
  'rotina-bom-dia': 'Música, cumprimento, Jornal Bitcoin e EndTimes (abertos e lidos), Bitcoin, dólar e o resumo do dia.',
  'rotina-boa-tarde': 'Música curta, cumprimento, o mercado agora, o que está esperando você e o que as sessões terminaram desde cedo.',
  'rotina-boa-noite': 'Música calma, cumprimento, o fechamento do mercado, o balanço do dia e as manchetes. Não abre site nenhum.',
};

/** Renderer → main: "Buscar pelo nome" in the music picker. The text goes to Spotify's own tool as one argument, never a shell. */
export const SPOTIFY_QUERY_MAX = 80;
export const SPOTIFY_RESULTS_MAX = 6;
export const SpotifyQuery = z
  .string()
  .max(SPOTIFY_QUERY_MAX)
  .refine((q) => q.trim() !== '' && !q.trim().startsWith('-') && !/\p{Cc}/u.test(q), { message: 'unsafe query' });
export const SpotifySearchRequest = z.object({ type: z.literal('spotify_search'), id: z.string().min(1).max(64), query: SpotifyQuery }).strict();
export const SpotifyTrack = z.object({ track: SpotifyTrackId, title: z.string().min(1).max(120), artist: z.string().max(120) }).strict();
export type SpotifyTrack = z.infer<typeof SpotifyTrack>;
/** `no_app`: Spotify is not installed here; `closed`: it is not running (the app is never opened by a search). */
export const SpotifySearchResult = z.object({ status: z.enum(['ok', 'no_app', 'closed', 'failed']), tracks: z.array(SpotifyTrack).max(SPOTIFY_RESULTS_MAX) }).strict();
export type SpotifySearchResult = z.infer<typeof SpotifySearchResult>;

/** Push main → renderer `routines_state`. `said`: the lines of the last routine that spoke (or would have, with the voice off); memory only. */
export const RoutinesState = z.object({ routines: z.array(Routine).max(ROUTINES_MAX), running: RoutineId.optional(), said: z.string().max(ROUTINE_SAID_MAX).optional() }).strict();
export type RoutinesState = z.infer<typeof RoutinesState>;

/** What fired a routine (the audit detail; `manual` = "Executar agora"). */
export const RoutineTriggerSource = z.enum(['phrase', 'claps3', 'daily', 'start', 'intervalo', 'chegada', 'manual']);
export type RoutineTriggerSource = z.infer<typeof RoutineTriggerSource>;
/**
 * Outcome codes (spec §5). Fatal (the routine stops at `failedAt`): autonomy_raise, project_unknown, task_unknown,
 * send_failed, speak_failed, timeout. Notes (the routine goes on, `ok: true` with the first note as `code`): voice_off,
 * briefing_partial. skipped_busy: a second arrival of a routine already running or queued. confirm_refused (fatal,
 * additive in v7): a brain_say whose text reads as `confirmo|recuso N` is never sent — a routine never confirms nor
 * refuses anything (the editor refuses that text too: routineProblems brain_say_reserved). skill_unknown / skill_unavailable (fatal,
 * additive in v9): the run_skill action named a skill the daemon does not have, or one it cannot run now (altered, off, or a claude
 * without --plugin-dir). Modo Jarvis (additive): stopped (fatal: the user said "parar" or clicked Parar) and the notes music_unavailable,
 * sites_failed and news_partial.
 */
export const RoutineCode = z.enum(['voice_off', 'autonomy_raise', 'project_unknown', 'task_unknown', 'send_failed', 'speak_failed', 'timeout', 'skipped_busy', 'briefing_partial', 'confirm_refused', 'skill_unknown', 'skill_unavailable', 'stopped', 'music_unavailable', 'sites_failed', 'news_partial']);
export type RoutineCode = z.infer<typeof RoutineCode>;

/*
 * Renderer → main (the "Rotinas" dialog only; handled by the desktop's main process, never forwarded to the daemon).
 */
export const RoutinesSetRequest = z.object({ type: z.literal('routines_set'), routine: RoutineInput }).strict();
export type RoutinesSetRequest = z.infer<typeof RoutinesSetRequest>;
export const RoutinesDeleteRequest = z.object({ type: z.literal('routines_delete'), id: RoutineId }).strict();
export type RoutinesDeleteRequest = z.infer<typeof RoutinesDeleteRequest>;
/** "Executar agora" (also for a disabled routine: it is the user's click). */
export const RoutinesRunRequest = z.object({ type: z.literal('routines_run'), id: RoutineId }).strict();
export type RoutinesRunRequest = z.infer<typeof RoutinesRunRequest>;
/** "Parar": the routine running now (its music and its speech too) and the ones waiting. */
export const RoutinesStopRequest = z.object({ type: z.literal('routines_stop') }).strict();
export type RoutinesStopRequest = z.infer<typeof RoutinesStopRequest>;
export const RoutinesRendererRequest = z.discriminatedUnion('type', [RoutinesSetRequest, RoutinesDeleteRequest, RoutinesRunRequest, RoutinesStopRequest]);
export type RoutinesRendererRequest = z.infer<typeof RoutinesRendererRequest>;
