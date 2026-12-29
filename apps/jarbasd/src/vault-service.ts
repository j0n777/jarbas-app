import fs from 'node:fs';
import path from 'node:path';
import { type BrainVaultPort, VAULT_UNAVAILABLE } from '@jarbas/brain';
import { type AuditActor, stripControl, type Store, type VaultIndexRepo } from '@jarbas/core';
import {
  DEFAULT_VAULT_SETTINGS,
  VAULT_NOTE_INDEX_MAX,
  VAULT_NOTES_MAX,
  type VaultSettings,
  VaultSettings as VaultSettingsSchema,
  type VaultSettingsPatch,
  type VaultStatus,
} from '@jarbas/protocol';
import { EXPORT_DIR, ExportError } from './obsidian-write';
import { inspectMap, type MapOutcome, readMapText, renderAutoBlock, updateMap } from './vault-map';
import { createNote, frontmatter, openVault, parseFrontmatter, readNote, type Vault, VaultFsError, vaultMd, vaultTitle } from './vault-fs';

const SETTINGS_KEY = 'vault_settings';
const AUTO_DEFAULT_KEY = 'memoria_auto_default_v1';
/** A scan runs before a search when the last one is older than this. */
export const VAULT_STALE_MS = 60_000;
const YIELD_EVERY = 50;
const TITLE_MAX = 120;
/** `salvar_nota` ceilings: a runaway brain cannot fill the vault (counted in memory, per daemon run). */
export const NOTES_PER_HOUR = 20;
export const NOTES_PER_DAY = 100;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const TAG_OK = /^[\p{L}0-9_-]{1,30}$/u;

/** Areas under `Jarbas/` the index tells apart; the rest of `Jarbas/` is 'jarbas' and anything else in the vault 'fora'. */
const JARBAS_AREAS: ReadonlySet<string> = new Set(['raw', 'wiki', 'outputs', 'reflexoes', 'tarefas']);

export interface ScanResult {
  /** Notes in the index after the scan. */
  notes: number;
  /** Notes read from disk (new or changed): unchanged ones are only `stat`ed. */
  read: number;
  removed: number;
  /** Notes that could not be read (never named: only counted). */
  failed: number;
  /** The scan stopped at VAULT_NOTES_MAX. */
  truncated: boolean;
}

export interface VaultServiceOptions {
  store: Store;
  index: VaultIndexRepo;
  /** The Jarbas data dir: never a vault, nor inside one. */
  protectedPaths: readonly string[];
  audit?: (actor: AuditActor, action: string, detail: Record<string, unknown>) => void;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  now?: () => number;
  /** Tests only: the note reader the scanner uses (counts reads). */
  readNote?: typeof readNote;
  /** A note was saved by the brain (tests; the map is regenerated shortly after in any case). */
  onNoteSaved?: () => void;
  /** Quiet time after a saved note before the map is regenerated (default 30 s). */
  mapDebounceMs?: number;
}

/** The area of a vault-relative path (see JARBAS_AREAS). */
export function areaOf(rel: string): string {
  const [first, second] = rel.split('/');
  if (first?.toLowerCase() !== EXPORT_DIR.toLowerCase()) return 'fora';
  return second !== undefined && JARBAS_AREAS.has(second.toLowerCase()) && rel.split('/').length > 2 ? second.toLowerCase() : 'jarbas';
}

/** Title of a note: the frontmatter `titulo`, else the first heading, else the file name. One short clean line. */
export function noteTitle(rel: string, text: string): string {
  const clean = (s: string) => stripControl(s).replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX);
  const fm = parseFrontmatter(text).titulo;
  if (fm !== undefined && clean(fm) !== '') return clean(fm);
  const body = text.replace(/^﻿?---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
  for (const line of body.split(/\r?\n/).slice(0, 40)) {
    const m = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (m && clean(m[1]!) !== '') return clean(m[1]!);
  }
  return clean(path.posix.basename(rel).replace(/\.md$/i, '')) || 'sem título';
}

/**
 * The vault on the daemon side (Front 3): its settings, the confined `Vault` handle and the derived search index with
 * its incremental scanner. The notes stay the only source of truth; the index can be dropped and rebuilt any time.
 */
export class VaultService {
  readonly #o: VaultServiceOptions;
  readonly #now: () => number;
  readonly #read: typeof readNote;
  #settings: VaultSettings | undefined;
  #vault: Vault | undefined;
  #scan: Promise<ScanResult> | undefined;
  #lastScanAt: number | undefined;
  #truncated = false;
  readonly #saved: number[] = [];
  #mapTimer: ReturnType<typeof setTimeout> | undefined;
  #mapRun: Promise<MapOutcome | undefined> | undefined;
  #mapQueued = false;
  #listeners: ((status: VaultStatus) => void)[] = [];

  constructor(o: VaultServiceOptions) {
    this.#o = o;
    this.#now = o.now ?? Date.now;
    this.#read = o.readNote ?? readNote;
  }

  /** The server pushes `vault_update` to control clients through this (settings, scan and map changes). */
  onStatus(listener: (status: VaultStatus) => void): void {
    this.#listeners.push(listener);
  }

  #changed(): void {
    if (this.#listeners.length === 0) return;
    try {
      const st = this.status();
      for (const l of this.#listeners) l(st);
    } catch {
      // a push never breaks the vault
    }
  }

  // ---------------------------------------------------------------- settings

  /** The stored settings; absent or invalid reads as the defaults (no vault, everything off): never an error. */
  settings(): VaultSettings {
    if (this.#settings) return this.#settings;
    const row = this.#o.store.db.prepare('SELECT value FROM kv WHERE key = ?').get(SETTINGS_KEY) as { value: string } | undefined;
    let parsed: VaultSettings = DEFAULT_VAULT_SETTINGS;
    if (row) {
      try {
        const r = VaultSettingsSchema.safeParse(JSON.parse(row.value));
        if (r.success) parsed = r.data;
      } catch {
        // an unreadable value is the same as none
      }
    }
    // once: settings stored before the automatic memory became the default still say `off` (it was the default, not a choice)
    const db = this.#o.store.db;
    if (!db.prepare('SELECT 1 FROM kv WHERE key = ?').get(AUTO_DEFAULT_KEY)) {
      if (row && parsed.memoriaAuto === 'off') {
        parsed = { ...parsed, memoriaAuto: 'automatica' };
        db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(SETTINGS_KEY, JSON.stringify(parsed));
      }
      db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING').run(AUTO_DEFAULT_KEY, '1');
    }
    this.#settings = parsed;
    return parsed;
  }

  /**
   * Applies a patch. A new folder must pass `openVault` (local, absolute, existing, not a disk root, clear of the data
   * dir): otherwise the previous settings stay and the refusal is audited by code. `memoriaAuto` is a plain switch (the
   * grounding check protects it; there is no confirmation to turn it on or off).
   * Changing the folder, the scope or the exclusions drops the index (the next scan rebuilds it).
   */
  setSettings(patch: VaultSettingsPatch): VaultSettings {
    const cur = this.settings();
    const next: VaultSettings = {
      folder: patch.folder !== undefined ? patch.folder : cur.folder,
      scope: patch.scope ?? cur.scope,
      exclude: patch.exclude ?? cur.exclude,
      memoriaAuto: patch.memoriaAuto ?? cur.memoriaAuto,
      reflexao: { ...cur.reflexao, ...(patch.reflexao ?? {}) },
    };
    const checked = VaultSettingsSchema.safeParse(next);
    if (!checked.success) {
      this.#audit('vault_refused', { code: 'invalid_settings' });
      throw new Error('configurações do vault inválidas');
    }
    let opened: Vault | undefined;
    if (next.folder !== null && next.folder !== cur.folder) {
      try {
        opened = openVault(next.folder, this.#o.protectedPaths);
      } catch (err) {
        this.#audit('vault_refused', { code: (err as { code?: string }).code ?? 'unknown' });
        throw err;
      }
      next.folder = opened.root;
    }
    const scopeChanged = next.folder !== cur.folder || next.scope !== cur.scope || next.exclude.join('\0') !== cur.exclude.join('\0');
    this.#o.store.db
      .prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(SETTINGS_KEY, JSON.stringify(next));
    this.#settings = next;
    if (opened) this.#vault = opened;
    if (next.folder === null) this.#vault = undefined;
    if (scopeChanged) {
      this.#o.index.clear();
      this.#lastScanAt = undefined;
    }
    const fields = (Object.keys(next) as (keyof VaultSettings)[]).filter((k) => JSON.stringify(next[k]) !== JSON.stringify(cur[k]));
    if (fields.length > 0) {
      this.#audit('vault_settings_changed', { fields });
      this.#changed();
    }
    return next;
  }

  // ------------------------------------------------------------------- vault

  /** The confined handle, or undefined when no vault is chosen or its folder is gone (reopened when it comes back). */
  vault(): Vault | undefined {
    const s = this.settings();
    if (s.folder === null) return undefined;
    if (this.#vault) {
      try {
        if (fs.statSync(this.#vault.root).isDirectory()) return this.#vault;
      } catch {
        // gone: fall through to the reopen attempt, which fails too until the folder returns
      }
      this.#vault = undefined;
    }
    try {
      this.#vault = openVault(s.folder, this.#o.protectedPaths);
    } catch {
      return undefined;
    }
    return this.#vault;
  }

  status(): VaultStatus {
    const s = this.settings();
    const state = s.folder === null ? 'sem_vault' : this.vault() ? 'ok' : 'pasta_ausente';
    const vault = state === 'ok' ? this.vault() : undefined;
    const map = vault ? inspectMap(vault) : undefined;
    let mapAt: number | null = null;
    if (vault && map?.kind === 'mine') {
      try {
        mapAt = Math.floor(fs.statSync(path.join(vault.jarbasDir, 'JARBAS.md')).mtimeMs);
      } catch {
        mapAt = null;
      }
    }
    return {
      state,
      notes: state === 'ok' ? this.#o.index.count() : 0,
      truncated: this.#truncated,
      scanning: this.#scan !== undefined,
      mapAt,
      mapChars: vault ? (readMapText(vault)?.length ?? 0) : 0,
      mapUserOwned: map?.kind === 'user',
    };
  }

  // --------------------------------------------------------------------- map

  /**
   * The vault map as the opening pack carries it (the automatic block of `Jarbas/JARBAS.md` plus the user's part, at most
   * 6 000 characters), read from the file so the user's own edits show at once. Undefined: no vault or no map yet. A
   * `JARBAS.md` the user wrote is returned as is (cut). Never throws.
   */
  mapText(): string | undefined {
    try {
      const vault = this.vault();
      return vault ? readMapText(vault) : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Regenerates `Jarbas/JARBAS.md` from the index (no model): waits for a running scan first, never runs two at once (a
   * call during a run queues exactly one more) and writes only when the content changed. Undefined without a vault.
   */
  refreshMap(): Promise<MapOutcome | undefined> {
    if (this.#mapRun) {
      this.#mapQueued = true;
      return this.#mapRun;
    }
    const run = (async (): Promise<MapOutcome | undefined> => {
      try {
        if (this.#scan) await this.#scan.catch(() => undefined);
        const vault = this.vault();
        if (!vault) return undefined;
        const settings = this.settings();
        const out = updateMap(vault, (_user, budget) => renderAutoBlock(this.#o.index, { scope: settings.scope }, this.#now(), budget));
        if (out.written) this.#audit('vault_map_written', { chars: out.text.length });
        this.#changed();
        return out;
      } catch (err) {
        this.#audit('vault_map_failed', { code: (err as { code?: string }).code ?? 'unknown' });
        return undefined;
      }
    })().finally(() => {
      this.#mapRun = undefined;
      if (this.#mapQueued) {
        this.#mapQueued = false;
        void this.refreshMap();
      }
    });
    this.#mapRun = run;
    return run;
  }

  /** Scan, then map: the vault was just chosen, or the daemon just started. Runs in the background; never throws. */
  async start(): Promise<void> {
    try {
      if (!this.vault()) return;
      await this.scan();
      await this.refreshMap();
    } catch (err) {
      this.#o.log?.('vault start failed', { error: err instanceof Error ? err.name : 'error' });
    }
  }

  /** The map is regenerated after a quiet period (a burst of saves costs one write). */
  scheduleMap(): void {
    if (this.#mapTimer) clearTimeout(this.#mapTimer);
    this.#mapTimer = setTimeout(() => {
      this.#mapTimer = undefined;
      void this.refreshMap();
    }, this.#o.mapDebounceMs ?? 30_000);
    this.#mapTimer.unref?.();
  }

  /** Stops the pending map timer (the daemon is shutting down). */
  stop(): void {
    if (this.#mapTimer) clearTimeout(this.#mapTimer);
    this.#mapTimer = undefined;
  }

  // ----------------------------------------------------------------- scanner

  /**
   * Incremental scan: only `stat` for a note whose mtime and size match the index; a changed or new note is read (at
   * most VAULT_NOTE_INDEX_MAX bytes); a note gone from the disk leaves the index. One scan at a time (a second call
   * waits for the running one). Skips folders and files starting with a dot, links and junctions, the excluded
   * folders and anything but `.md`; at most VAULT_NOTES_MAX notes, `Jarbas/` first.
   */
  scan(): Promise<ScanResult> {
    if (this.#scan) return this.#scan;
    const run = this.#runScan().finally(() => {
      this.#scan = undefined;
    });
    this.#scan = run;
    return run;
  }

  /** Scans when the last scan is older than VAULT_STALE_MS (or never ran). */
  async ensureFresh(): Promise<void> {
    if (this.#scan) {
      await this.#scan;
      return;
    }
    if (this.#lastScanAt === undefined || this.#now() - this.#lastScanAt > VAULT_STALE_MS) await this.scan();
  }

  async #runScan(): Promise<ScanResult> {
    const vault = this.vault();
    const settings = this.settings();
    const result: ScanResult = { notes: this.#o.index.count(), read: 0, removed: 0, failed: 0, truncated: false };
    if (!vault) return result;
    const index = this.#o.index;
    const known = index.signatures();
    const seen = new Set<string>();
    const excluded = new Set(settings.exclude.map((e) => e.toLowerCase()));
    const skipName = (n: string) => n.startsWith('.') || excluded.has(n.toLowerCase());
    let sinceYield = 0;
    let complete = true;

    const visit = async (rel: string): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(rel === '' ? vault.root : path.join(vault.root, ...rel.split('/')), { withFileTypes: true });
      } catch {
        if (rel === '') complete = false;
        result.failed++;
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      const dirs: string[] = [];
      for (const e of entries) {
        if (skipName(e.name) || e.isSymbolicLink()) continue;
        const childRel = rel === '' ? e.name : `${rel}/${e.name}`;
        if (e.isDirectory()) {
          dirs.push(childRel);
          continue;
        }
        if (!e.isFile() || !/\.md$/i.test(e.name) || e.name.length <= 3) continue;
        if (seen.size >= VAULT_NOTES_MAX) {
          result.truncated = true;
          return;
        }
        if (++sinceYield % YIELD_EVERY === 0) await new Promise<void>((r) => setImmediate(r));
        this.#indexOne(vault, settings, childRel, known, seen, result);
      }
      for (const d of dirs) {
        if (result.truncated) return;
        await visit(d);
      }
    };

    // `Jarbas/` first so the cap never leaves out the Jarbas's own notes; the rest of the vault follows
    const jarbasRel = EXPORT_DIR;
    if (fs.existsSync(path.join(vault.root, jarbasRel))) await visit(jarbasRel);
    if (settings.scope === 'vault' && !result.truncated) {
      // the root and its other folders, without walking `Jarbas/` twice
      const walkRoot = async (): Promise<void> => {
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(vault.root, { withFileTypes: true });
        } catch {
          complete = false;
          result.failed++;
          return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const e of entries) {
          if (skipName(e.name) || e.isSymbolicLink() || result.truncated) continue;
          if (e.isDirectory()) {
            if (e.name.toLowerCase() === EXPORT_DIR.toLowerCase()) continue;
            await visit(e.name);
          } else if (e.isFile() && /\.md$/i.test(e.name) && e.name.length > 3) {
            if (seen.size >= VAULT_NOTES_MAX) {
              result.truncated = true;
              break;
            }
            this.#indexOne(vault, settings, e.name, known, seen, result);
          }
        }
      };
      await walkRoot();
    }

    if (complete) {
      for (const p of known.keys()) {
        if (!seen.has(p)) {
          index.remove(p);
          result.removed++;
        }
      }
    }
    this.#lastScanAt = this.#now();
    this.#truncated = result.truncated;
    result.notes = index.count();
    this.#audit('vault_scan', { notes: result.notes, failed: result.failed });
    queueMicrotask(() => this.#changed());
    return result;
  }

  #indexOne(vault: Vault, settings: VaultSettings, rel: string, known: Map<string, { mtime: number; size: number; area: string }>, seen: Set<string>, result: ScanResult): void {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(path.join(vault.root, ...rel.split('/')));
    } catch {
      result.failed++;
      return;
    }
    if (st.isSymbolicLink() || !st.isFile()) return;
    seen.add(rel);
    const area = areaOf(rel);
    const prev = known.get(rel);
    if (prev && prev.mtime === Math.floor(st.mtimeMs) && prev.size === st.size && prev.area === area) return;
    try {
      const n = this.#read(vault, settings.scope, rel, { exclude: settings.exclude, maxBytes: VAULT_NOTE_INDEX_MAX });
      result.read++;
      this.#o.index.upsert({ path: rel, title: noteTitle(rel, n.text), mtime: n.mtime, size: n.size, tainted: n.tainted, area, body: n.text });
    } catch (err) {
      result.failed++;
      if (!(err instanceof VaultFsError || err instanceof ExportError)) this.#o.log?.('vault scan: note unreadable');
      // a note that cannot be read must not stay indexed with stale text
      this.#o.index.remove(rel);
      seen.delete(rel);
    }
  }

  // ------------------------------------------------------------ the brain's tools

  /** The surface `buscar_nota`, `ler_nota` and `salvar_nota` act on (the route wraps it with the audit). */
  brainPort(): BrainVaultPort {
    return {
      search: async ({ consulta, area, limite }) => {
        const settings = this.settings();
        if (!this.vault()) return { ok: false, reason: VAULT_UNAVAILABLE };
        if (area === 'fora' && settings.scope === 'jarbas') return { ok: false, reason: 'a leitura fora da pasta Jarbas está desligada' };
        try {
          await this.ensureFresh();
        } catch {
          // a failed scan still leaves the previous index to search
        }
        return { ok: true, hits: this.#o.index.search(consulta, { ...(area !== undefined ? { area } : {}), limit: limite }) };
      },
      read: async ({ caminho }) => {
        const vault = this.vault();
        if (!vault) return { ok: false, reason: VAULT_UNAVAILABLE };
        const settings = this.settings();
        try {
          const n = readNote(vault, settings.scope, caminho, { exclude: settings.exclude });
          return { ok: true, text: n.text, title: noteTitle(caminho, n.text), truncated: n.truncated, mtime: n.mtime, tainted: n.tainted };
        } catch (err) {
          return { ok: false, reason: refusalReason(err) };
        }
      },
      save: async ({ pasta, titulo, conteudo, tags, tainted }) => {
        const vault = this.vault();
        if (!vault) return { ok: false, reason: VAULT_UNAVAILABLE };
        const now = this.#now();
        while (this.#saved.length > 0 && now - this.#saved[0]! >= DAY_MS) this.#saved.shift();
        if (this.#saved.length >= NOTES_PER_DAY) return { ok: false, reason: `limite de ${NOTES_PER_DAY} notas por dia atingido — o usuário pode pedir mais amanhã` };
        if (this.#saved.filter((t) => now - t < HOUR_MS).length >= NOTES_PER_HOUR) return { ok: false, reason: `limite de ${NOTES_PER_HOUR} notas por hora atingido — espere um pouco` };
        const day = new Date(now);
        const criada = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
        const clean = tags.filter((t) => TAG_OK.test(t)).slice(0, 8);
        const content =
          frontmatter({ titulo: vaultTitle(titulo), criada, origem: tainted ? 'cerebro-contaminado' : 'cerebro', ...(clean.length > 0 ? { tags: clean } : {}) }) +
          `\n# ${vaultTitle(titulo)}\n\n${vaultMd(conteudo)}\n`;
        try {
          const { rel } = createNote(vault, pasta, titulo, content, { now: this.#now });
          this.#saved.push(now);
          this.#indexSaved(vault, rel);
          this.#audit('vault_note_saved', { folder: pasta, chars: content.length, tainted });
          this.scheduleMap();
          try {
            this.#o.onNoteSaved?.();
          } catch {
            // only a test hook
          }
          return { ok: true, path: rel };
        } catch (err) {
          this.#audit('vault_refused', { code: (err as { code?: string }).code ?? 'unknown', tool: 'salvar_nota' });
          return { ok: false, reason: refusalReason(err) };
        }
      },
    };
  }

  /**
   * A note the daemon itself writes (a reflection, a plan): the same confined creation as the brain's `salvar_nota`
   * (new file only, redacted, inside `Jarbas/`) without the brain's hourly ceiling. The caller builds the content from
   * its own template (`vaultMd` / `vaultLine` on every free text). Throws VaultFsError (fixed PT-BR message) on refusal;
   * undefined when there is no vault.
   */
  writeNote(folder: 'raw' | 'wiki' | 'outputs' | 'reflexoes', baseName: string, content: string): { rel: string } | undefined {
    const vault = this.vault();
    if (!vault) return undefined;
    try {
      const { rel } = createNote(vault, folder, baseName, content, { now: this.#now });
      this.#indexSaved(vault, rel);
      this.#audit('vault_note_saved', { folder, chars: content.length, origin: 'daemon' });
      this.scheduleMap();
      return { rel };
    } catch (err) {
      this.#audit('vault_refused', { code: (err as { code?: string }).code ?? 'unknown', tool: 'daemon_note' });
      throw err;
    }
  }

  /** A note the brain just created is searchable at once (the next scan would only find it later). */
  #indexSaved(vault: Vault, rel: string): void {
    try {
      const settings = this.settings();
      const n = this.#read(vault, settings.scope, rel, { exclude: settings.exclude, maxBytes: VAULT_NOTE_INDEX_MAX });
      this.#o.index.upsert({ path: rel, title: noteTitle(rel, n.text), mtime: n.mtime, size: n.size, tainted: n.tainted, area: areaOf(rel), body: n.text });
    } catch {
      // the scanner will pick it up
    }
  }

  #audit(action: string, detail: Record<string, unknown>): void {
    try {
      this.#o.audit?.('system', action, detail);
    } catch {
      // the audit never breaks the vault
    }
  }
}

/** The fixed PT-BR sentence of a refusal (VaultFsError / ExportError messages never echo a path); anything else is generic. */
function refusalReason(err: unknown): string {
  if (err instanceof VaultFsError || err instanceof ExportError) return err.message;
  return 'não foi possível usar o vault agora';
}
