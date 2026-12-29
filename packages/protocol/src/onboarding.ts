import { z } from 'zod';

/*
 * Item 0 fase 1 (additive to v8): accounts detected read-only (never a token), the persistent external-session index,
 * session names, and the guided first run's state. Nothing here carries a secret, a message text or a file path to read.
 */
const count = z.number().int().nonnegative();
const ts = z.number().int().nonnegative();

export const AccountProvider = z.enum(['claude', 'codex', 'opencode']);
export type AccountProvider = z.infer<typeof AccountProvider>;
export const AccountState = z.enum(['not_installed', 'logged_out', 'logged_in', 'unknown']);
export type AccountState = z.infer<typeof AccountState>;
/** One tool's state: the provider, a state and (when installed) a short version. Never an e-mail, a plan or a token. */
export const AccountStatus = z.object({ provider: AccountProvider, state: AccountState, version: z.string().max(40).optional() }).strict();
export type AccountStatus = z.infer<typeof AccountStatus>;
export const AccountsState = z.object({ accounts: z.array(AccountStatus).max(3), checkedAt: ts }).strict();
export type AccountsState = z.infer<typeof AccountsState>;
export const ACCOUNT_LABEL: Readonly<Record<AccountProvider, string>> = { claude: 'Claude Code', codex: 'Codex', opencode: 'opencode' };
/** DISPLAY ONLY: what the user will see in the terminal the daemon opens. The daemon's own table decides what runs. */
export const ACCOUNT_LOGIN_COMMAND: Readonly<Record<AccountProvider, string>> = { claude: 'claude auth login', codex: 'codex login', opencode: 'opencode auth login' };
/** Refusal codes of open_account_login (the `error` of an error_response is the code itself). */
export const AccountCode = z.enum(['not_installed', 'launch_failed', 'unsupported_platform', 'busy']);
export type AccountCode = z.infer<typeof AccountCode>;

export const ExternalIndexMode = z.enum(['off', 'all', 'folders']);
export type ExternalIndexMode = z.infer<typeof ExternalIndexMode>;
export const ExternalIndexStatus = z
  .object({
    mode: ExternalIndexMode,
    scanning: z.boolean(),
    /** True when the rows are persisted (mode all|folders); false: a live preview (mode off). */
    persisted: z.boolean(),
    scannedAt: ts.optional(),
    total: count,
    byProvider: z.object({ claude: count, codex: count, opencode: count }).strict(),
    folders: z.array(z.object({ cwd: z.string().min(1).max(1024), count }).strict()).max(200),
    scopeFolders: z.array(z.string().min(1).max(1024)).max(100),
  })
  .strict();
export type ExternalIndexStatus = z.infer<typeof ExternalIndexStatus>;

/** Persisted sessions in the index (the 3S-2 live listing keeps its own cap of EXTERNAL_LIST_MAX). */
export const EXTERNAL_INDEX_MAX = 20_000;
export const EXTERNAL_INDEX_FOLDERS_MAX = 100;
export const EXTERNAL_INDEX_EVERY_MS = 300_000;
export const EXTERNAL_INDEX_ROUND_MS = 8_000;
/** A session file touched within this window may be open in another terminal. */
export const RECENT_ACTIVE_MS = 120_000;
export const SESSION_NAME_MAX = 60;

export const FirstRunStatus = z.enum(['pending', 'done', 'skipped']);
export type FirstRunStatus = z.infer<typeof FirstRunStatus>;
export const FirstRunState = z.object({ status: FirstRunStatus }).strict();
export type FirstRunState = z.infer<typeof FirstRunState>;
/** Renderer -> main: the only two things the dialog may ask. */
export const FirstRunSetRequest = z.object({ type: z.literal('first_run_set'), action: z.enum(['complete', 'skip']) }).strict();
export type FirstRunSetRequest = z.infer<typeof FirstRunSetRequest>;
