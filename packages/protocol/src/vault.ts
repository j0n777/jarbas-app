import { z } from 'zod';
import { BrainModel } from './brain';
import { Sha256Hex, SkillKind } from './skills';

/*
 * Front 3 (additive to v8): the Obsidian vault as the brain's memory, the reflection after finished work and the skill
 * proposals the future skills front will read. Nothing here carries a note's text, a vault path or a secret on the
 * audit: only codes and counts.
 */
const count = z.number().int().nonnegative();
const ts = z.number().int().nonnegative();
const positiveId = z.number().int().positive();

/** The only folders the Jarbas writes notes into (inside `<vault>/Jarbas/`). */
export const VAULT_WRITE_FOLDERS = ['raw', 'wiki', 'outputs', 'reflexoes'] as const;
export const VaultWriteFolder = z.enum(VAULT_WRITE_FOLDERS);
export type VaultWriteFolder = z.infer<typeof VaultWriteFolder>;

/** Search areas of `buscar_nota`: the Jarbas folders, the exported tasks, or everything outside `Jarbas/`. */
export const VaultArea = z.enum(['raw', 'wiki', 'outputs', 'reflexoes', 'tarefas', 'fora']);
export type VaultArea = z.infer<typeof VaultArea>;

export const REFLECTION_EXCERPT_MAX = 16 * 1024;
export const VAULT_MAP_MAX = 6000;
/** The part of `JARBAS.md` that is the user's own: at most this many characters are read back. */
export const VAULT_MAP_USER_MAX = 2000;
export const VAULT_NOTES_MAX = 5000;
/** Bytes read from one note file. */
export const VAULT_NOTE_READ_MAX = 256 * 1024;
/** Bytes of one note kept in the search index. */
export const VAULT_NOTE_INDEX_MAX = 64 * 1024;
export const VAULT_NOTE_WRITE_MAX = 50 * 1024;
export const VAULT_FOLDER_NOTES_MAX = 2000;
export const VAULT_EXCLUDE_MAX = 20;
export const SKILL_PROPOSAL_EXPIRY_MS = 30 * 24 * 3600 * 1000;

export const VaultScope = z.enum(['jarbas', 'vault']);
export type VaultScope = z.infer<typeof VaultScope>;
/** `automatica` (the default): the Jarbas decides what to remember, after the grounding check; `off`: every proposal waits for the user's click. A stored `baixo_risco` (older versions) reads as `automatica`. */
export const MemoriaAuto = z.preprocess((v) => (v === 'baixo_risco' ? 'automatica' : v), z.enum(['off', 'automatica']));
export type MemoriaAuto = 'off' | 'automatica';

/** An excluded folder name: one path segment, no separators. */
const excludeName = z
  .string()
  .min(1)
  .max(80)
  .refine((s) => !/[\\/]/.test(s) && !s.includes('\0'), 'sem separador de pasta');

export const ReflectionSettings = z
  .object({
    ligada: z.boolean(),
    minMinutos: z.number().int().min(1).max(120),
    maxPorDia: z.number().int().min(1).max(20),
    /** Only a known model alias: anything else is refused (never a silent fallback). */
    modelo: BrainModel,
  })
  .strict();
export type ReflectionSettings = z.infer<typeof ReflectionSettings>;
export const DEFAULT_REFLECTION_SETTINGS: ReflectionSettings = { ligada: true, minMinutos: 10, maxPorDia: 6, modelo: 'haiku' };

export const VaultSettings = z
  .object({
    /** Absolute folder the user picked in the native dialog; null = no vault. */
    folder: z.string().min(1).max(1024).nullable(),
    /** Read scope. After the user picks the vault the brain may read all of it; writes are only ever into `Jarbas/`. */
    scope: VaultScope,
    exclude: z.array(excludeName).max(VAULT_EXCLUDE_MAX),
    memoriaAuto: MemoriaAuto,
    reflexao: ReflectionSettings,
  })
  .strict();
export type VaultSettings = z.infer<typeof VaultSettings>;
export const DEFAULT_VAULT_SETTINGS: VaultSettings = {
  folder: null,
  scope: 'vault',
  exclude: [],
  memoriaAuto: 'automatica',
  reflexao: DEFAULT_REFLECTION_SETTINGS,
};

/** `set_vault_settings` payload: every field optional; the folder only ever comes from the native picker (the bridge checks it). */
export const VaultSettingsPatch = z
  .object({
    folder: z.string().min(1).max(1024).nullable().optional(),
    scope: VaultScope.optional(),
    exclude: z.array(excludeName).max(VAULT_EXCLUDE_MAX).optional(),
    memoriaAuto: MemoriaAuto.optional(),
    reflexao: ReflectionSettings.partial().strict().optional(),
  })
  .strict();
export type VaultSettingsPatch = z.infer<typeof VaultSettingsPatch>;

export const VaultFolderState = z.enum(['sem_vault', 'ok', 'pasta_ausente']);
export type VaultFolderState = z.infer<typeof VaultFolderState>;
export const VaultStatus = z
  .object({
    state: VaultFolderState,
    notes: count,
    /** True when the scan stopped at VAULT_NOTES_MAX. */
    truncated: z.boolean(),
    scanning: z.boolean(),
    mapAt: ts.nullable(),
    mapChars: count,
    /** A `JARBAS.md` the user wrote (no marker): the Jarbas never writes it. */
    mapUserOwned: z.boolean(),
  })
  .strict();
export type VaultStatus = z.infer<typeof VaultStatus>;

const short = (max: number) => z.string().min(1).max(max);

/** The reflection the model returns: one JSON object, `strict`; anything outside the limits discards it whole. */
export const Reflexao = z
  .object({
    titulo: short(100),
    resumo: short(600),
    funcionou: z.array(short(200)).max(5),
    repetiu: z.array(short(200)).max(5),
    aprendizados: z.array(short(200)).max(5),
    memorias: z
      .array(z.object({ categoria: z.enum(['preferencia', 'pessoa', 'projeto', 'regra', 'fato']), texto: short(200), motivo: short(200) }).strict())
      .max(3),
    plano: z.object({ titulo: short(100), passos: z.array(short(200)).min(1).max(8) }).strict().nullable(),
    skill: z
      .object({
        nome: z.string().regex(/^[a-z0-9][a-z0-9-]{1,39}$/),
        descricao: short(200),
        corpo: short(4000),
        motivo: short(200),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type Reflexao = z.infer<typeof Reflexao>;

export const ReflectionKind = z.enum(['tarefa_concluida', 'sessao_encerrada', 'rotina_rodada', 'manual']);
export type ReflectionKind = z.infer<typeof ReflectionKind>;
export const ReflectionStatus = z.enum(['pendente', 'ok', 'ignorada', 'invalida', 'falhou', 'adiada_por_limite', 'indisponivel']);
export type ReflectionStatus = z.infer<typeof ReflectionStatus>;

export const ReflectionRecord = z
  .object({
    id: positiveId,
    kind: ReflectionKind,
    status: ReflectionStatus,
    /** A fixed reason code for a non-ok status (never a text). */
    code: z.string().max(40).nullable(),
    title: z.string().max(100).nullable(),
    summary: z.string().max(600).nullable(),
    /** Relative to the vault (`Jarbas/reflexoes/…`); null when no note was written. */
    notePath: z.string().max(300).nullable(),
    madeMemories: count,
    madePlan: z.boolean(),
    madeSkill: z.boolean(),
    inChars: count,
    outChars: count,
    createdAt: ts,
    finishedAt: ts.nullable(),
  })
  .strict();
export type ReflectionRecord = z.infer<typeof ReflectionRecord>;

export const SkillProposalStatus = z.enum(['pendente', 'aprovada', 'recusada', 'expirada']);
export type SkillProposalStatus = z.infer<typeof SkillProposalStatus>;
export const SkillProposal = z
  .object({
    id: positiveId,
    status: SkillProposalStatus,
    name: z.string().regex(/^[a-z0-9][a-z0-9-]{1,39}$/),
    description: short(200),
    /** Plain text, shown and stored as text only: never executed, no link or image activated. */
    body: short(4000),
    reason: short(200),
    reflectionId: positiveId.nullable(),
    createdAt: ts,
    expiresAt: ts,
    /** Front 4: `melhoria` when a skill with this name is installed; `baseSha` = the installed package's hash the draft was written against. */
    kind: SkillKind.default('nova'),
    baseSha: Sha256Hex.nullable().default(null),
  })
  .strict();
export type SkillProposal = z.infer<typeof SkillProposal>;

export const ReflectionSource = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('task'), id: positiveId }).strict(),
  z.object({ kind: z.literal('session'), id: z.string().min(1).max(200) }).strict(),
]);
export type ReflectionSource = z.infer<typeof ReflectionSource>;
