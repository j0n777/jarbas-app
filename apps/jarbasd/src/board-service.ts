import { randomUUID } from 'node:crypto';
import { buildOrganizerState, type OrganizerEntry, parseOrganizerAnswer, type SessionOrganizer } from '@jarbas/brain';
import { type AuditActor, type BoardGroupRow, type BoardItemRow, type BoardRepo, type ExternalIndexRepo, foldText, type ScannedProvider, type SessionManager, type Store } from '@jarbas/core';
import {
  BOARD_AI_ITEMS_MAX,
  BOARD_GROUPS_MAX,
  BOARD_ITEMS_MAX,
  type BoardItem,
  type BoardProposal,
  type BoardRef,
  type BoardSource,
  EXTERNAL_INDEX_MAX,
  GROUP_NAME_MAX,
  OPAQUE_ID_RE,
  type SessionBoard,
  type SessionStatus,
} from '@jarbas/protocol';
import { folderName, friendlyFolder, groupEmoji, itemEmoji, nameFromTitle, organizedName, OTHERS_GROUP, plain, titleForModel, validEmoji, withoutEmoji } from './board-names';
import type { ExternalIndexer } from './external-index';
import type { Logger } from './server';

/*
 * The session board: every session (Jarbas's own and the indexed ones of other tools) in the user's groups, with an emoji
 * and a short name. Control clients only; nothing here is reachable by the brain, a voice or a read client, and nothing is
 * written to the other tools' files. A Jarbas session's name is its title, an external one's is its alias.
 */
export const BOARD_PROPOSAL_TTL_MS = 15 * 60_000;
export const BOARD_PUSH_DEBOUNCE_MS = 1000;
const AI_BATCH = 100;
const AI_GROUPS_MAX = 12;
const SCANNED: readonly ScannedProvider[] = ['claude', 'codex', 'opencode'];
export const BOARD_AI_UNAVAILABLE = 'a organização com o Claude não está disponível aqui; use "Por pasta"';
export const BOARD_AI_FAILED = 'o Claude não respondeu direito; tente de novo ou use "Por pasta"';

export interface BoardServiceOptions {
  store: Store;
  repo: BoardRepo;
  aliases: ExternalIndexRepo;
  manager: SessionManager;
  indexer?: ExternalIndexer;
  homeDir?: string;
  /** The confined Claude call; undefined when this computer has none. */
  organizer(): SessionOrganizer | undefined;
  workDir(): string;
  /** Counts only. */
  audit(actor: AuditActor, action: string, detail: Record<string, unknown>): void;
  now?(): number;
  debounceMs?: number;
  log: Logger;
}

export interface BoardChanges {
  groupId?: string | null;
  name?: string | null;
  emoji?: string | null;
  pinned?: boolean;
  hidden?: boolean;
}

/** One session as the board sees it. */
interface Row {
  ref: BoardRef;
  name: string;
  /** The tool's own title, when known. */
  title?: string;
  agent: string;
  cwd?: string;
  updatedAt: number;
  status?: SessionStatus;
  resumable?: boolean;
  recentlyActive?: boolean;
  meta: BoardItemRow;
  userName: boolean;
}

interface Target {
  id?: string;
  name: string;
  emoji: string;
}
interface Pending {
  proposal: BoardProposal;
  groups: Map<string, Target>;
}
interface Suggestion {
  name?: string;
  emoji: string;
  group: { name: string; emoji: string };
}

interface Change<T> {
  before: T;
  after: string;
}
interface Undo {
  source: BoardSource;
  id: string;
  group?: Change<{ id?: string; by?: 'user' | 'organizer' }>;
  emoji?: Change<{ value?: string; by?: 'user' | 'organizer' }>;
  name?: Change<{ value: string | null; by?: 'user' | 'organizer' }>;
}
interface Snapshot {
  items: Undo[];
  groups: string[];
}

const key = (source: string, id: string): string => `${source}:${id}`;

/** Sets or removes an optional field. */
function put<K extends 'groupId' | 'groupBy' | 'emoji' | 'emojiBy' | 'nameBy' | 'originalTitle'>(row: BoardItemRow, field: K, value: BoardItemRow[K] | undefined): void {
  if (value === undefined) delete row[field];
  else row[field] = value;
}

export class BoardService {
  readonly #o: BoardServiceOptions;
  #pending: Pending | undefined;
  #proposing = false;
  /** Bumped when the index is turned off: a proposal being built then is thrown away. */
  #epoch = 0;
  #listener: ((board: SessionBoard) => void) | undefined;
  #wanted: () => boolean = () => true;
  #timer: NodeJS.Timeout | undefined;
  #lastPushed = '';

  constructor(o: BoardServiceOptions) {
    this.#o = o;
    o.manager.onSessionUpdate(() => this.touch());
    o.manager.onRename((id) => this.#named('jarbas', id, 'user'));
    o.indexer?.onAlias((provider, id, alias) => this.#named(provider, id, alias === undefined ? undefined : 'user'));
    o.indexer?.onChange(() => this.touch());
    o.indexer?.onNarrow((kept) => this.#forgetExternal(kept));
  }

  #now(): number {
    return (this.#o.now ?? Date.now)();
  }

  #named(source: BoardSource, id: string, by: 'user' | undefined): void {
    const row = this.#o.repo.item(source, id);
    put(row, 'nameBy', by);
    this.#o.repo.saveItem(row);
    this.touch();
  }

  /** `spawn_session` with a title the user typed: the organizer never changes it. */
  userNamed(sessionId: string): void {
    this.#named('jarbas', sessionId, 'user');
  }

  /** The board is pushed (debounced) to whoever `subscribe`d. */
  subscribe(listener: (board: SessionBoard) => void, wanted: () => boolean = () => true): void {
    this.#listener = listener;
    this.#wanted = wanted;
  }

  touch(): void {
    if (this.#timer || !this.#listener) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      // nobody to tell: the board is not even built
      if (!this.#wanted()) return;
      try {
        const board = this.board();
        const json = JSON.stringify(board);
        if (json === this.#lastPushed) return;
        this.#lastPushed = json;
        this.#listener?.(board);
      } catch (err) {
        this.#o.log('session board: push failed', { error: err instanceof Error ? err.name : 'unknown' });
      }
    }, this.#o.debounceMs ?? BOARD_PUSH_DEBOUNCE_MS);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#listener = undefined;
  }

  /** One row per session, most recent first: a Jarbas session continuing an external one hides it and takes its board row. */
  #rows(): Row[] {
    const { manager, indexer, repo } = this.#o;
    const metas = new Map(repo.items().map((i) => [key(i.source, i.id), i]));
    const metaOf = (source: string, id: string): BoardItemRow => metas.get(key(source, id)) ?? { source, id, pinned: false, hidden: false };
    const external = new Map(indexer?.active() ? indexer.all(EXTERNAL_INDEX_MAX).map((f) => [key(f.provider, f.externalId), f] as const) : []);
    const resume = manager.allResumeStates();
    const held = new Set<string>();
    const rows: Row[] = [];
    const sessions = manager
      .list()
      .filter((s) => s.role === 'worker' && OPAQUE_ID_RE.test(s.id))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    for (const s of sessions) {
      const links: string[] = [];
      if (s.externalOrigin) links.push(key(s.externalOrigin.provider, s.externalOrigin.externalId));
      const state = resume.get(s.id);
      if (state !== undefined) links.push(key(s.preset, state));
      let meta = metaOf('jarbas', s.id);
      for (const link of links) {
        if (external.has(link)) held.add(link);
        const [source, id] = link.split(':') as [string, string];
        const provider = SCANNED.find((x) => x === source);
        if (provider) meta = this.#adopt(provider, metas.get(link) ?? { source, id, pinned: false, hidden: false }, meta, s.title);
      }
      metas.set(key('jarbas', s.id), meta);
      const original = s.externalOrigin?.title || meta.originalTitle;
      rows.push({
        ref: { source: 'jarbas', id: s.id },
        name: s.title,
        ...(original !== undefined ? { title: original } : {}),
        agent: s.preset,
        cwd: s.projectRoot,
        updatedAt: s.updatedAt,
        status: s.status,
        meta,
        userName: meta.nameBy === 'user',
      });
    }
    for (const [k, f] of external) {
      if (held.has(k) || !OPAQUE_ID_RE.test(f.externalId)) continue;
      const meta = metaOf(f.provider, f.externalId);
      rows.push({
        ref: { source: f.provider, id: f.externalId },
        name: f.name,
        title: f.title,
        agent: f.provider,
        ...(f.cwd !== undefined ? { cwd: f.cwd } : {}),
        updatedAt: f.updatedAt,
        resumable: f.resumable,
        recentlyActive: f.recentlyActive,
        meta,
        // an alias nobody recorded as the organizer's was typed by the user
        userName: meta.nameBy === 'user' || (f.alias !== undefined && meta.nameBy !== 'organizer'),
      });
    }
    return rows.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** The external row's group, emoji and pin move to the Jarbas session (once); who named the alias stays where it is. */
  #adopt(provider: ScannedProvider, ext: BoardItemRow, own: BoardItemRow, title: string): BoardItemRow {
    const alias = this.#o.aliases.aliasOf(provider, ext.id);
    const followsName = own.nameBy === undefined && alias === title;
    if (!ext.groupBy && !ext.emojiBy && !ext.pinned && !ext.hidden && !(followsName && ext.nameBy !== 'organizer')) return own;
    const next: BoardItemRow = { ...own, pinned: own.pinned || ext.pinned, hidden: own.hidden || ext.hidden };
    if (!own.groupBy) {
      put(next, 'groupId', ext.groupId);
      put(next, 'groupBy', ext.groupBy);
    }
    if (!own.emojiBy) {
      put(next, 'emoji', ext.emoji);
      put(next, 'emojiBy', ext.emojiBy);
    }
    if (followsName) next.nameBy = ext.nameBy ?? 'user';
    this.#o.repo.saveItem(next);
    this.#o.repo.saveItem({ source: ext.source, id: ext.id, ...(ext.nameBy !== undefined ? { nameBy: ext.nameBy } : {}), pinned: false, hidden: false });
    return next;
  }

  board(): SessionBoard {
    const rows = this.#rows();
    const groups = this.#o.repo.groups().slice(0, BOARD_GROUPS_MAX);
    const known = new Set(groups.map((g) => g.id));
    const items = [...rows]
      .sort((a, b) => Number(b.meta.pinned) - Number(a.meta.pinned) || b.updatedAt - a.updatedAt)
      .slice(0, BOARD_ITEMS_MAX)
      .map((r): BoardItem => {
        const name = plain(r.name, 200);
        const original = r.title !== undefined ? plain(r.title, 200) : '';
        const emoji = r.meta.emoji !== undefined ? validEmoji(r.meta.emoji) : undefined;
        return {
          ref: r.ref,
          name,
          ...(emoji !== undefined ? { emoji } : {}),
          ...(original !== '' && original !== name ? { originalTitle: original } : {}),
          ...(r.meta.groupId !== undefined && known.has(r.meta.groupId) ? { groupId: r.meta.groupId } : {}),
          pinned: r.meta.pinned,
          hidden: r.meta.hidden,
          agent: r.agent.slice(0, 40),
          ...(r.cwd !== undefined ? { cwd: r.cwd.slice(0, 1024) } : {}),
          updatedAt: Math.max(0, Math.round(r.updatedAt)),
          ...(r.status !== undefined ? { status: r.status } : {}),
          ...(r.resumable !== undefined ? { resumable: r.resumable } : {}),
          ...(r.recentlyActive !== undefined ? { recentlyActive: r.recentlyActive } : {}),
        };
      });
    const offer = this.#o.repo.meta('offer');
    return {
      groups: groups.map((g, position) => ({ id: g.id, name: g.name, emoji: g.emoji, position, collapsed: g.collapsed })),
      items,
      total: rows.length,
      offer: offer === 'later' || offer === 'done' ? offer : 'new',
      canUndo: this.#o.repo.meta('undo') !== undefined,
      indexOn: this.#o.indexer?.active() ?? false,
      ...(this.#o.indexer?.filling() ? { scanning: true } : {}),
    };
  }

  #changed(): SessionBoard {
    this.touch();
    return this.board();
  }

  #group(id: string): BoardGroupRow {
    const g = this.#o.repo.groups().find((x) => x.id === id);
    if (!g) throw new Error('grupo não encontrado');
    return g;
  }

  createGroup(name: string, emoji: string): SessionBoard {
    const groups = this.#o.repo.groups();
    if (groups.length >= BOARD_GROUPS_MAX) throw new Error('limite de grupos atingido');
    const clean = plain(name, GROUP_NAME_MAX);
    if (clean === '') throw new Error('nome inválido');
    this.#o.repo.saveGroup({ id: randomUUID(), name: clean, emoji, position: (groups.at(-1)?.position ?? -1) + 1, collapsed: false, setBy: 'user' });
    return this.#changed();
  }

  updateGroup(id: string, change: { name?: string; emoji?: string; collapsed?: boolean }): SessionBoard {
    const g = this.#group(id);
    if (change.name !== undefined) {
      const clean = plain(change.name, GROUP_NAME_MAX);
      if (clean === '') throw new Error('nome inválido');
      g.name = clean;
      g.setBy = 'user';
    }
    if (change.emoji !== undefined) {
      g.emoji = change.emoji;
      g.setBy = 'user';
    }
    if (change.collapsed !== undefined) g.collapsed = change.collapsed;
    this.#o.repo.saveGroup(g);
    return this.#changed();
  }

  deleteGroup(id: string): SessionBoard {
    this.#group(id);
    this.#o.store.transaction(() => this.#o.repo.deleteGroup(id));
    return this.#changed();
  }

  orderGroups(ids: readonly string[]): SessionBoard {
    const rank = (g: BoardGroupRow) => {
      const i = ids.indexOf(g.id);
      return i < 0 ? ids.length + g.position : i;
    };
    this.#o.store.transaction(() => {
      this.#o.repo
        .groups()
        .sort((a, b) => rank(a) - rank(b))
        .forEach((g, position) => this.#o.repo.saveGroup({ ...g, position }));
    });
    return this.#changed();
  }

  setItems(refs: readonly BoardRef[], change: BoardChanges): SessionBoard {
    if (change.name !== undefined && refs.length !== 1) throw new Error('renomeie uma sessão por vez');
    if (typeof change.groupId === 'string') this.#group(change.groupId);
    const rows = new Map(this.#rows().map((r) => [key(r.ref.source, r.ref.id), r]));
    const found = refs.map((ref) => {
      const r = rows.get(key(ref.source, ref.id));
      if (!r) throw new Error('sessão não encontrada');
      return r;
    });
    if (change.name !== undefined) this.#rename(found[0]!, change.name);
    this.#o.store.transaction(() => {
      for (const r of found) {
        const row = this.#o.repo.item(r.ref.source, r.ref.id);
        if (change.groupId !== undefined) {
          put(row, 'groupId', change.groupId ?? undefined);
          row.groupBy = 'user';
        }
        if (change.emoji !== undefined) {
          put(row, 'emoji', change.emoji ?? undefined);
          row.emojiBy = 'user';
        }
        if (change.pinned !== undefined) row.pinned = change.pinned;
        if (change.hidden !== undefined) row.hidden = change.hidden;
        this.#o.repo.saveItem(row);
      }
    });
    return this.#changed();
  }

  /** The user's own rename: the same path as renaming the session anywhere else (which records it as the user's). */
  #rename(r: Row, name: string | null): void {
    const clean = name === null ? null : withoutEmoji(plain(name, 200));
    if (clean === '') throw new Error('nome inválido');
    if (r.ref.source !== 'jarbas') {
      this.#o.indexer?.setAlias(r.ref.source, r.ref.id, clean ?? '');
      return;
    }
    if (clean !== null) {
      this.#o.manager.rename(r.ref.id, clean, 'user');
      return;
    }
    if (r.title === undefined) throw new Error('esta sessão não tem outro nome para voltar');
    this.#o.manager.rename(r.ref.id, plain(r.title, 60) || r.name, 'user');
    this.#named('jarbas', r.ref.id, undefined);
  }

  async propose(mode: 'ai' | 'folder'): Promise<BoardProposal> {
    if (this.#proposing) throw new Error('já há uma proposta sendo montada');
    this.#proposing = true;
    try {
      const epoch = this.#epoch;
      const groups = this.#o.repo.groups();
      const known = new Set(groups.map((g) => g.id));
      // only what a proposal could change: not hidden, not everything set by the user, not taken out of the groups by the user
      const rows = this.#rows()
        .filter((r) => !r.meta.hidden)
        .filter((r) => !(r.userName && r.meta.emojiBy === 'user' && r.meta.groupBy === 'user'))
        .filter((r) => !(r.meta.groupBy === 'user' && (r.meta.groupId === undefined || !known.has(r.meta.groupId))))
        .slice(0, BOARD_ITEMS_MAX);
      const suggestions = mode === 'ai' ? await this.#suggestAi(rows) : this.#suggestFolder(rows);
      if (epoch !== this.#epoch) throw new Error('a proposta foi descartada: o índice de sessões mudou');
      const pending = this.#compose(mode, rows, suggestions, groups);
      this.#pending = pending;
      this.#o.audit('user', 'board_propose', { mode, items: pending.proposal.items.length, groups: pending.proposal.groups.length });
      return pending.proposal;
    } finally {
      this.#proposing = false;
    }
  }

  #folder(r: Row): string {
    return folderName(r.cwd, this.#o.homeDir);
  }

  #fallback(r: Row, group: { name: string; emoji: string }): Suggestion {
    const title = r.title ?? r.name;
    const name = nameFromTitle(r.name) ?? organizedName(`Sessão ${this.#folder(r)}`);
    return { ...(name !== undefined ? { name } : {}), emoji: itemEmoji(title, group.emoji), group };
  }

  #folderGroup(r: Row): { name: string; emoji: string } {
    const name = friendlyFolder(this.#folder(r), GROUP_NAME_MAX);
    return name === '' ? OTHERS_GROUP : { name, emoji: groupEmoji(name) };
  }

  #suggestFolder(rows: readonly Row[]): Suggestion[] {
    return rows.map((r) => this.#fallback(r, this.#folderGroup(r)));
  }

  /** Only a local number, the redacted title, the tool, the last folder name and the month leave the daemon. */
  async #suggestAi(rows: readonly Row[]): Promise<Suggestion[]> {
    const organize = this.#o.organizer();
    if (!organize) throw new Error(BOARD_AI_UNAVAILABLE);
    const sent = rows.slice(0, BOARD_AI_ITEMS_MAX);
    const groups = new Map<string, { name: string; emoji: string }>();
    const out: (Suggestion | undefined)[] = rows.map(() => undefined);
    const groupOf = (name: string): { name: string; emoji: string } => groups.get(foldText(plain(name, GROUP_NAME_MAX))) ?? OTHERS_GROUP;
    for (let start = 0; start < sent.length; start += AI_BATCH) {
      const entries: OrganizerEntry[] = sent.slice(start, start + AI_BATCH).map((r, i) => ({
        n: start + i + 1,
        titulo: titleForModel(r.name),
        ferramenta: r.agent,
        pasta: this.#folder(r),
        mes: new Date(r.updatedAt).toISOString().slice(0, 7),
      }));
      let answer: ReturnType<typeof parseOrganizerAnswer>;
      try {
        answer = parseOrganizerAnswer(await organize(buildOrganizerState(entries, [...groups.values()].map((g) => g.name)), { workDir: this.#o.workDir() }));
      } catch (err) {
        this.#o.log('session board: the organizer failed', { error: err instanceof Error ? err.name : 'unknown' });
      }
      if (!answer) throw new Error(BOARD_AI_FAILED);
      for (const g of answer.grupos) {
        const name = withoutEmoji(plain(g.nome, GROUP_NAME_MAX));
        const k = foldText(name);
        if (name === '' || groups.has(k) || k === foldText(OTHERS_GROUP.name) || groups.size >= AI_GROUPS_MAX - 1) continue;
        groups.set(k, { name, emoji: validEmoji(g.emoji) ?? groupEmoji(name) });
      }
      for (const item of answer.itens) {
        // only the numbers of this batch count
        if (item.n <= start || item.n > start + entries.length) continue;
        const r = rows[item.n - 1]!;
        const name = organizedName(item.nome);
        out[item.n - 1] = { ...(name !== undefined ? { name } : {}), emoji: validEmoji(item.emoji) ?? itemEmoji(r.name, groupOf(item.grupo).emoji), group: groupOf(item.grupo) };
      }
    }
    // past the limit: by folder, into the same groups (a folder's usual group, or a group with its name)
    const byFolder = new Map<string, { name: string; emoji: string }>();
    out.forEach((s, i) => {
      const folder = this.#folder(rows[i]!);
      if (s && folder !== '' && s.group !== OTHERS_GROUP && !byFolder.has(folder)) byFolder.set(folder, s.group);
    });
    return rows.map((r, i) => {
      const given = out[i];
      if (given) return given;
      if (i < sent.length) return this.#fallback(r, OTHERS_GROUP);
      return this.#fallback(r, byFolder.get(this.#folder(r)) ?? groupOf(this.#folderGroup(r).name));
    });
  }

  /** The suggestions against what is there: the user's choices stay, existing groups are reused, rows with no change drop out. */
  #compose(mode: 'ai' | 'folder', rows: readonly Row[], suggestions: readonly Suggestion[], existing: readonly BoardGroupRow[]): Pending {
    const byName = new Map(existing.map((g) => [foldText(g.name), g]));
    const byId = new Map(existing.map((g) => [g.id, g]));
    // groups that would be new, the largest first: past the board's limit the rest goes to "Outras"
    const sizes = new Map<string, number>();
    for (const s of suggestions) if (!byName.has(foldText(s.group.name))) sizes.set(foldText(s.group.name), (sizes.get(foldText(s.group.name)) ?? 0) + 1);
    sizes.delete(foldText(OTHERS_GROUP.name));
    const room = Math.max(0, BOARD_GROUPS_MAX - existing.length - 1);
    const allowed = new Set([...sizes.entries()].sort((a, b) => b[1] - a[1]).slice(0, room).map(([k]) => k));
    const targets = new Map<string, Target>();
    const keys = new Map<string, string>();
    const keyFor = (t: Target): string => {
      const k = t.id ?? foldText(t.name);
      let found = keys.get(k);
      if (found === undefined) {
        found = `g${keys.size + 1}`;
        keys.set(k, found);
        targets.set(found, t);
      }
      return found;
    };
    const items: BoardProposal['items'] = [];
    rows.forEach((r, i) => {
      const s = suggestions[i]!;
      let target: Target;
      if (r.meta.groupBy === 'user') target = byId.get(r.meta.groupId!)!;
      else {
        const wanted = foldText(s.group.name);
        target = byName.get(wanted) ?? (allowed.has(wanted) ? s.group : (byName.get(foldText(OTHERS_GROUP.name)) ?? OTHERS_GROUP));
      }
      const name = r.userName || s.name === undefined ? (withoutEmoji(plain(r.name, 60)) || 'Sessão') : s.name;
      const emoji = (r.meta.emojiBy === 'user' && r.meta.emoji !== undefined ? r.meta.emoji : undefined) ?? s.emoji;
      const same = (r.userName || name === r.name) && (r.meta.emojiBy === 'user' || emoji === r.meta.emoji) && target.id !== undefined && target.id === r.meta.groupId;
      if (same) return;
      items.push({ ref: r.ref, from: plain(r.name, 200), name, emoji, group: keyFor(target) });
    });
    return {
      proposal: {
        id: randomUUID(),
        mode,
        groups: [...targets].map(([k, t]) => ({ key: k, name: t.name, emoji: t.emoji })),
        items,
        expiresAt: this.#now() + BOARD_PROPOSAL_TTL_MS,
      },
      groups: targets,
    };
  }

  apply(proposalId: string, skip: readonly BoardRef[] = []): SessionBoard {
    const pending = this.#pending;
    if (!pending || pending.proposal.id !== proposalId || this.#now() > pending.proposal.expiresAt) throw new Error('proposta expirada: peça outra');
    const skipped = new Set(skip.map((r) => key(r.source, r.id)));
    const rows = new Map(this.#rows().map((r) => [key(r.ref.source, r.ref.id), r]));
    const announce: (() => void)[] = [];
    const snapshot: Snapshot = { items: [], groups: [] };
    let renamed = 0;
    this.#o.store.transaction(() => {
      const groups = this.#o.repo.groups();
      const made = new Map<string, string | undefined>();
      const groupId = (k: string): string | undefined => {
        if (made.has(k)) return made.get(k);
        const t = pending.groups.get(k)!;
        let id = groups.find((g) => g.id === t.id)?.id ?? groups.find((g) => foldText(g.name) === foldText(t.name))?.id;
        if (id === undefined && groups.length < BOARD_GROUPS_MAX) {
          const g: BoardGroupRow = { id: randomUUID(), name: t.name, emoji: t.emoji, position: (groups.at(-1)?.position ?? -1) + 1, collapsed: false, setBy: 'organizer' };
          this.#o.repo.saveGroup(g);
          groups.push(g);
          snapshot.groups.push(g.id);
          id = g.id;
        }
        made.set(k, id);
        return id;
      };
      for (const item of pending.proposal.items) {
        const k = key(item.ref.source, item.ref.id);
        const r = rows.get(k);
        if (!r || skipped.has(k)) continue;
        // the board as it is NOW: what the user set since the proposal stays
        const row = this.#o.repo.item(item.ref.source, item.ref.id);
        const undo: Undo = { source: item.ref.source, id: item.ref.id };
        const target = row.groupBy === 'user' ? undefined : groupId(item.group);
        if (target !== undefined && target !== row.groupId) {
          undo.group = { before: { ...(row.groupId !== undefined ? { id: row.groupId } : {}), ...(row.groupBy !== undefined ? { by: row.groupBy } : {}) }, after: target };
          row.groupId = target;
          row.groupBy = 'organizer';
        }
        if (row.emojiBy !== 'user' && row.emoji !== item.emoji) {
          undo.emoji = { before: { ...(row.emoji !== undefined ? { value: row.emoji } : {}), ...(row.emojiBy !== undefined ? { by: row.emojiBy } : {}) }, after: item.emoji };
          row.emoji = item.emoji;
          row.emojiBy = 'organizer';
        }
        if (!r.userName && item.name !== r.name) {
          const source = item.ref.source;
          const before = source === 'jarbas' ? r.name : (this.#o.aliases.aliasOf(source, item.ref.id) ?? null);
          undo.name = { before: { value: before, ...(row.nameBy !== undefined ? { by: row.nameBy } : {}) }, after: item.name };
          if (source === 'jarbas') {
            if (row.originalTitle === undefined) row.originalTitle = r.name;
            announce.push(this.#o.manager.retitle(item.ref.id, item.name));
          } else this.#o.aliases.setAlias(source, item.ref.id, item.name, this.#now());
          row.nameBy = 'organizer';
          renamed++;
        }
        if (!undo.group && !undo.emoji && !undo.name) continue;
        this.#o.repo.saveItem(row);
        snapshot.items.push(undo);
      }
      if (snapshot.items.length > 0) this.#o.repo.setMeta('undo', JSON.stringify(snapshot));
      this.#o.repo.setMeta('offer', 'done');
    });
    this.#pending = undefined;
    for (const a of announce) a();
    this.#o.audit('user', 'board_apply', { items: snapshot.items.length, renamed, groups: snapshot.groups.length });
    return this.#changed();
  }

  #snapshot(): Snapshot | undefined {
    const raw = this.#o.repo.meta('undo');
    return raw === undefined ? undefined : (JSON.parse(raw) as Snapshot);
  }

  /** Puts back what the last apply changed, field by field, unless the user changed it afterwards. */
  undo(): SessionBoard {
    const snapshot = this.#snapshot();
    if (!snapshot) throw new Error('nada para desfazer');
    const announce: (() => void)[] = [];
    this.#o.store.transaction(() => {
      const known = new Set(this.#o.repo.groups().map((g) => g.id));
      for (const u of snapshot.items) {
        const row = this.#o.repo.item(u.source, u.id);
        if (u.group && row.groupBy === 'organizer' && row.groupId === u.group.after) {
          const back = u.group.before.id !== undefined && known.has(u.group.before.id) ? u.group.before.id : undefined;
          put(row, 'groupId', back);
          put(row, 'groupBy', u.group.before.by);
        }
        if (u.emoji && row.emojiBy === 'organizer' && row.emoji === u.emoji.after) {
          put(row, 'emoji', u.emoji.before.value);
          put(row, 'emojiBy', u.emoji.before.by);
        }
        if (u.name && row.nameBy === 'organizer') {
          if (u.source === 'jarbas') {
            if (this.#o.manager.get(u.id)?.title === u.name.after && u.name.before.value !== null) {
              announce.push(this.#o.manager.retitle(u.id, u.name.before.value));
              put(row, 'nameBy', u.name.before.by);
            }
          } else if (this.#o.aliases.aliasOf(u.source, u.id) === u.name.after) {
            this.#o.aliases.setAlias(u.source, u.id, u.name.before.value, this.#now());
            put(row, 'nameBy', u.name.before.by);
          }
        }
        this.#o.repo.saveItem(row);
      }
      for (const g of this.#o.repo.groups()) {
        if (snapshot.groups.includes(g.id) && g.setBy === 'organizer' && !this.#o.repo.groupInUse(g.id)) this.#o.repo.deleteGroup(g.id);
      }
      this.#o.repo.setMeta('undo', undefined);
    });
    for (const a of announce) a();
    this.#o.audit('user', 'board_undo', { items: snapshot.items.length });
    return this.#changed();
  }

  offerLater(): SessionBoard {
    if (this.#o.repo.meta('offer') === undefined) this.#o.repo.setMeta('offer', 'later');
    return this.#changed();
  }

  /** The index was turned off or limited: nothing derived from what left it stays (the names the user typed do, as before). */
  #forgetExternal(kept: ReadonlySet<string>): void {
    this.#epoch++;
    this.#pending = undefined;
    this.#o.store.transaction(() => {
      for (const i of this.#o.repo.items()) {
        const provider = SCANNED.find((p) => p === i.source);
        if (!provider || kept.has(key(i.source, i.id))) continue;
        if (i.nameBy === 'organizer') this.#o.aliases.setAlias(provider, i.id, null, this.#now());
        this.#o.repo.deleteItem(i.source, i.id);
      }
      const snapshot = this.#snapshot();
      if (snapshot) {
        const items = snapshot.items.filter((u) => u.source === 'jarbas' || kept.has(key(u.source, u.id)));
        this.#o.repo.setMeta('undo', items.length > 0 ? JSON.stringify({ ...snapshot, items }) : undefined);
      }
    });
    this.touch();
  }
}
