import { z } from 'zod';
import { EXTERNAL_TITLE_MAX, OPAQUE_ID_RE } from './external';
import { SESSION_NAME_MAX } from './onboarding';
import { SessionStatus } from './session';

/*
 * The session board: every session the user has (Jarbas's own and the ones known from other tools) in named groups, with
 * a short "emoji + name" like a Discord channel. Kept by the daemon only: nothing is written to the other tools' files.
 */
export const BOARD_GROUPS_MAX = 60;
export const BOARD_ITEMS_MAX = 2000;
export const BOARD_REFS_MAX = 500;
/** Sessions whose title goes to the model in one proposal (the most recent); the others are grouped by folder. */
export const BOARD_AI_ITEMS_MAX = 300;
export const GROUP_NAME_MAX = 40;
/** A name written by the organizer (the user may type up to SESSION_NAME_MAX). */
export const ORGANIZED_NAME_MAX = 32;

/** Exactly one emoji (sequences with ZWJ, skin tone, flags and keycaps included). */
export const Emoji = z
  .string()
  .min(1)
  .max(32)
  .refine((s) => [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(s)].length === 1 && /\p{Extended_Pictographic}|\p{Regional_Indicator}|^[0-9#*]\ufe0f?\u20e3$/u.test(s), 'not one emoji');

export const BoardSource = z.enum(['jarbas', 'claude', 'codex', 'opencode']);
export type BoardSource = z.infer<typeof BoardSource>;
export const BoardRef = z.object({ source: BoardSource, id: z.string().regex(OPAQUE_ID_RE) }).strict();
export type BoardRef = z.infer<typeof BoardRef>;

export const BoardGroup = z.object({ id: z.string().min(1).max(64), name: z.string().min(1).max(GROUP_NAME_MAX), emoji: Emoji, position: z.number().int().nonnegative(), collapsed: z.boolean() }).strict();
export type BoardGroup = z.infer<typeof BoardGroup>;

export const BoardItem = z
  .object({
    ref: BoardRef,
    /** What is shown: the user's or the organizer's name, else the tool's title. UNTRUSTED text. */
    name: z.string().max(Math.max(SESSION_NAME_MAX, EXTERNAL_TITLE_MAX, 200)),
    emoji: Emoji.optional(),
    /** The original title, when `name` is not it. UNTRUSTED text. */
    originalTitle: z.string().max(200).optional(),
    groupId: z.string().max(64).optional(),
    pinned: z.boolean(),
    hidden: z.boolean(),
    /** The tool that runs it: a preset of Jarbas or the external provider. */
    agent: z.string().max(40),
    cwd: z.string().max(1024).optional(),
    updatedAt: z.number().int().nonnegative(),
    /** Jarbas sessions only. */
    status: SessionStatus.optional(),
    /** An external session: whether "Continuar no Jarbas" works. */
    resumable: z.boolean().optional(),
    recentlyActive: z.boolean().optional(),
  })
  .strict();
export type BoardItem = z.infer<typeof BoardItem>;

/** `new`: never organized nor declined (the UI offers it once); `later`: "Agora não"; `done`: a proposal was applied. */
export const BoardOffer = z.enum(['new', 'later', 'done']);
/** `scanning`: the index is still reading the history for the first time; more sessions are coming. */
export const SessionBoard = z
  .object({ groups: z.array(BoardGroup).max(BOARD_GROUPS_MAX), items: z.array(BoardItem).max(BOARD_ITEMS_MAX), total: z.number().int().nonnegative(), offer: BoardOffer, canUndo: z.boolean(), indexOn: z.boolean(), scanning: z.boolean().optional() })
  .strict();
export type SessionBoard = z.infer<typeof SessionBoard>;

export const BoardProposal = z
  .object({
    id: z.string().min(1).max(64),
    /** `ai`: titles and folder names went to the user's Claude; `folder`: grouped here, nothing left the PC. */
    mode: z.enum(['ai', 'folder']),
    groups: z.array(z.object({ key: z.string().min(1).max(64), name: z.string().min(1).max(GROUP_NAME_MAX), emoji: Emoji }).strict()).max(BOARD_GROUPS_MAX),
    items: z.array(z.object({ ref: BoardRef, from: z.string().max(200), name: z.string().min(1).max(SESSION_NAME_MAX), emoji: Emoji, group: z.string().min(1).max(64) }).strict()).max(BOARD_ITEMS_MAX),
    expiresAt: z.number().int(),
  })
  .strict();
export type BoardProposal = z.infer<typeof BoardProposal>;

const reqId = z.string().min(1);
const groupId = z.string().min(1).max(64);
/** All control only. Each change answers the new SessionBoard; every control client also gets `session_board_update`. */
export const BoardMessages = [
  z.object({ type: z.literal('get_session_board'), reqId }).strict(),
  z.object({ type: z.literal('board_group_create'), reqId, name: z.string().trim().min(1).max(GROUP_NAME_MAX), emoji: Emoji }).strict(),
  z.object({ type: z.literal('board_group_update'), reqId, groupId, name: z.string().trim().min(1).max(GROUP_NAME_MAX).optional(), emoji: Emoji.optional(), collapsed: z.boolean().optional() }).strict(),
  /** The sessions of a deleted group go back to "Sem grupo"; no session is ever deleted by the board. */
  z.object({ type: z.literal('board_group_delete'), reqId, groupId }).strict(),
  z.object({ type: z.literal('board_group_order'), reqId, groupIds: z.array(groupId).max(BOARD_GROUPS_MAX) }).strict(),
  /** null clears the field. `name` only with one ref. */
  z.object({ type: z.literal('board_items_set'), reqId, refs: z.array(BoardRef).min(1).max(BOARD_REFS_MAX), groupId: groupId.nullable().optional(), name: z.string().trim().min(1).max(SESSION_NAME_MAX).nullable().optional(), emoji: Emoji.nullable().optional(), pinned: z.boolean().optional(), hidden: z.boolean().optional() }).strict(),
  /** Answers BoardProposal; changes nothing. */
  z.object({ type: z.literal('board_propose'), reqId, mode: z.enum(['ai', 'folder']) }).strict(),
  /** Applies a pending proposal, without the refs the user unticked. Never touches a name the user typed. */
  z.object({ type: z.literal('board_apply'), reqId, proposalId: z.string().min(1).max(64), skip: z.array(BoardRef).max(BOARD_ITEMS_MAX).optional() }).strict(),
  /** Puts back the groups and names as they were before the last board_apply. */
  z.object({ type: z.literal('board_undo'), reqId }).strict(),
  z.object({ type: z.literal('board_offer_later'), reqId }).strict(),
] as const;
export const SessionBoardUpdate = z.object({ type: z.literal('session_board_update'), board: SessionBoard }).strict();
