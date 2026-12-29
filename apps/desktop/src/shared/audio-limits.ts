/** The assistant asks for 2 s; the window refuses anything outside 0.5–4 s (spec 3B.1 §1). No imports: the audio page
 * imports this file without pulling zod into its bundle. */
export const RECORD_MIN_MS = 500;
export const RECORD_MAX_MS = 4000;
/** main tags each `record` with an id (1..RECORD_ID_MAX) that the window echoes in `recorded` / `record_failed`. */
export const RECORD_ID_MAX = 1_000_000_000;
/** The window fails a clip that has not completed `ms + RECORD_DEADLINE_SLACK_MS` after the request (wall clock). */
export const RECORD_DEADLINE_SLACK_MS = 2000;
/**
 * Why the window answered `record` with `record_failed` (codes only): a listening turn is open, muted, a clip already in
 * progress, a length outside RECORD_MIN_MS–RECORD_MAX_MS, no config / no capture graph yet, or the clip was cut by a
 * turn, mute or a graph restart.
 */
export const RECORD_FAIL_REASONS = ['turn', 'muted', 'busy', 'length', 'not_ready', 'interrupted'] as const;
export type RecordFailReason = (typeof RECORD_FAIL_REASONS)[number];
/** A two-stage `wake_candidate` clip: 16 kHz samples, 0.2–7.5 s (a speech segment of up to 6 s plus its lead and trail). */
export const CANDIDATE_MIN_SAMPLES = 3_200;
export const CANDIDATE_MAX_SAMPLES = 120_000;
