/** v9 (Front 4): skill messages and the skill_update push (control only), the run_skill routine action. v8 (Plan 3S-1): snapshot_db, audit_event, health.schemaVersion. v7 (Plan 3R): voice_event 'routine' and wake {claps, ignored}. v6 (Plan 3B): brain_say.origin, voice_event, voice_state. Backward compatible with v5–v8 clients. */
export const PROTOCOL_VERSION = 9;
/** Header values the daemon accepts (a v5–v8 client simply never sends the newer messages). */
export const COMPATIBLE_PROTOCOL_VERSIONS: readonly number[] = [5, 6, 7, 8, 9];
