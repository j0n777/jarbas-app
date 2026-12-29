import { z } from 'zod';

/*
 * Front 4 (protocol v9): the Jarbas skill base, previews, approvals and the allowed sources. Every message that carries
 * these shapes is control-only; nothing here carries a token (v1 uses none), and an audit detail only ever holds codes
 * and counts. Text of a skill, proposal or source is data: clients render it as plain text.
 */
const ts = z.number().int().nonnegative();
const positiveId = z.number().int().positive();

/** The one shape of a skill name (also the proposals' and the folder's). ASCII only: a homoglyph never matches. */
export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
export const SkillName = z.string().regex(SKILL_NAME_RE);
export type SkillName = z.infer<typeof SkillName>;

export const SKILL_MD_MAX = 32 * 1024;
export const SKILL_MD_LINES_MAX = 500;
export const SKILL_PACKAGE_MAX = 256 * 1024;
export const SKILL_FILES_MAX = 20;
export const SKILL_PATH_DEPTH_MAX = 4;
export const SKILL_SOURCES_MAX = 10;
export const SKILL_ARGS_MAX = 200;
export const SKILL_HISTORY_KEEP = 5;
export const SKILL_PREVIEW_TTL_MS = 10 * 60_000;
export const SKILL_QUERY_MAX = 100;
/** Description caps: the Jarbas' own (and a proposal's) versus a downloaded skill's. */
export const SKILL_DESCRIPTION_MAX = 200;
export const SKILL_DESCRIPTION_MAX_DOWNLOADED = 1000;
export const SKILL_BODY_MAX = 4000;

export const Sha12 = z.string().regex(/^[0-9a-f]{12}$/);
export const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

export const SkillOrigin = z.enum(['propria', 'proposta', 'github', 'hermes', 'restaurada', 'embutida']);
export type SkillOrigin = z.infer<typeof SkillOrigin>;
export const SkillKind = z.enum(['nova', 'melhoria']);
export type SkillKind = z.infer<typeof SkillKind>;
export const SkillState = z.enum(['ok', 'alterada_fora']);
export type SkillState = z.infer<typeof SkillState>;

/** What the UI shows about where a skill came from: `owner/repo@sha12` for GitHub, `Hermes` for the local import. */
export const SkillSourceLabel = z.object({ tipo: z.enum(['github', 'hermes']), rotulo: z.string().min(1).max(200) }).strict();
export type SkillSourceLabel = z.infer<typeof SkillSourceLabel>;

export const SkillView = z
  .object({
    nome: SkillName,
    descricao: z.string().max(SKILL_DESCRIPTION_MAX_DOWNLOADED),
    origem: SkillOrigin,
    /** Short hash (sha12) of the installed package. */
    versao: Sha12,
    disponivelParaSessoes: z.boolean(),
    /** "Pode ser usada sozinha pelo agente" (off by default: the file carries `disable-model-invocation: true`). */
    automatica: z.boolean(),
    estado: SkillState,
    instaladaEm: ts,
    fonte: SkillSourceLabel.nullable(),
    /** Why a session cannot run it now (off for sessions, altered outside the Jarbas, no plugin support); absent: it can. Only `list_skills` fills it. */
    bloqueio: z.string().max(200).optional(),
  })
  .strict();
export type SkillView = z.infer<typeof SkillView>;

/** `conteudo`: the full text of every file but SKILL.md (which has its own field), so the user reads what the agent will read. */
export const SkillFileEntry = z
  .object({ caminho: z.string().min(1).max(200), bytes: z.number().int().nonnegative().max(SKILL_PACKAGE_MAX), conteudo: z.string().max(SKILL_PACKAGE_MAX).optional() })
  .strict();
export type SkillFileEntry = z.infer<typeof SkillFileEntry>;

export const SkillDetail = z
  .object({
    view: SkillView,
    skillMd: z.string().max(SKILL_MD_MAX),
    arquivos: z.array(SkillFileEntry).max(SKILL_FILES_MAX),
    historico: z.array(z.object({ sha12: Sha12, em: ts }).strict()).max(SKILL_HISTORY_KEEP),
    /** Short hash of the copy altered outside the Jarbas (kept in quarantine): what "Aceitar esta" passes to `restore_skill_version`. */
    alteradaSha12: Sha12.optional(),
  })
  .strict();
export type SkillDetail = z.infer<typeof SkillDetail>;

/**
 * What the user sees before anything is installed (D5): the whole normalized content as plain text, the files, what the
 * normalization removed, the diff against the installed version. The daemon installs exactly the package whose hash is
 * `contentSha256` (kept in memory under `previewId`).
 */
export const SkillPreview = z
  .object({
    previewId: z.string().min(1).max(64),
    contentSha256: Sha256Hex,
    origem: SkillOrigin,
    kind: SkillKind,
    nome: SkillName,
    skillMdFinal: z.string().max(SKILL_MD_MAX),
    arquivos: z.array(SkillFileEntry).max(SKILL_FILES_MAX),
    /** Total bytes of the normalized package (the native confirmation repeats it). */
    bytes: z.number().int().nonnegative().max(SKILL_PACKAGE_MAX),
    removidoNaNormalizacao: z.array(z.string().max(300)).max(100),
    diff: z.string().max(400_000).nullable(),
    aviso: z.array(z.string().max(300)).max(20),
    /** `owner/repo@sha12` (github) or `Hermes`; null for an own skill or a proposal. */
    fonte: SkillSourceLabel.nullable(),
    expiraEm: ts,
  })
  .strict();
export type SkillPreview = z.infer<typeof SkillPreview>;
/** `check_skill_update` answer when there is nothing new. */
export const SkillNoUpdate = z.object({ semNovidade: z.literal(true) }).strict();
export type SkillNoUpdate = z.infer<typeof SkillNoUpdate>;

const GithubOwner = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/);
const GithubRepo = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,100}$/)
  .refine((v) => !v.includes('..'), { message: 'repo with ..' });
const GithubRef = z
  .string()
  .regex(/^[A-Za-z0-9._/-]{1,100}$/)
  .refine((v) => !v.includes('..'), { message: 'ref with ..' });

/** A source the user allows: a GitHub repo pinned by ref (resolved to a commit SHA at use) or the local Hermes skills. */
export const SkillSource = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('github'), owner: GithubOwner, repo: GithubRepo, ref: GithubRef }).strict(),
  z.object({ kind: z.literal('hermes') }).strict(),
]);
export type SkillSource = z.infer<typeof SkillSource>;

export const SkillSourceRecord = z
  .object({
    id: positiveId,
    kind: z.enum(['github', 'hermes']),
    owner: GithubOwner.nullable(),
    repo: GithubRepo.nullable(),
    ref: GithubRef.nullable(),
    addedAt: ts,
  })
  .strict();
export type SkillSourceRecord = z.infer<typeof SkillSourceRecord>;

export const SkillBrowseItem = z
  .object({
    path: z.string().min(1).max(300),
    name: z.string().min(1).max(100),
    description: z.string().max(SKILL_DESCRIPTION_MAX_DOWNLOADED),
    bytes: z.number().int().nonnegative().max(SKILL_MD_MAX),
  })
  .strict();
export const SkillBrowseResult = z.object({ commitSha: z.string().regex(/^[0-9a-f]{40}$/), items: z.array(SkillBrowseItem).max(200) }).strict();
export type SkillBrowseResult = z.infer<typeof SkillBrowseResult>;

/** Control-only edit of a proposal's draft before the preview (the daemon revalidates both fields). */
export const SkillProposalDraft = z
  .object({ description: z.string().min(1).max(SKILL_DESCRIPTION_MAX), body: z.string().min(1).max(SKILL_BODY_MAX) })
  .strict();
export type SkillProposalDraft = z.infer<typeof SkillProposalDraft>;

/** Reasons a `skill_update` push carries. */
export const SkillUpdateReason = z.enum(['installed', 'removed', 'proposals', 'flags', 'tampered', 'auto']);
export type SkillUpdateReason = z.infer<typeof SkillUpdateReason>;

/** Lote G: the OpenClaw skills repository (layout `skills/<owner>/<skill>/SKILL.md`), offered in the Fontes tab but never pre-enabled. */
export const OPENCLAW_SOURCE = { owner: 'openclaw', repo: 'skills', ref: 'main' } as const;
export const isOpenClawSource = (s: { owner: string | null; repo: string | null }): boolean => s.owner?.toLowerCase() === OPENCLAW_SOURCE.owner && s.repo?.toLowerCase() === OPENCLAW_SOURCE.repo;
