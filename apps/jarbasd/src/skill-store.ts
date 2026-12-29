import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { type SkillPackage, type SkillPackageFile, hashPackage, isInside, isReservedWindowsName, shortSha } from '@jarbas/core';
import { SKILL_FILES_MAX, SKILL_HISTORY_KEEP, SKILL_NAME_RE, SKILL_PACKAGE_MAX, SKILL_PATH_DEPTH_MAX } from '@jarbas/protocol';
import { ExportError, ownDir, writeConfined } from './obsidian-write';

/*
 * Front 4: the skill base on disk. `<dataDir>/skillbase/` is both the folder of the skills and the root of a generated
 * Claude Code plugin (`--plugin-dir`): it holds `.claude-plugin/plugin.json`, `skills/<name>/` and, outside `skills/`
 * where Claude never looks, `.history/` and the `.tmp-*` of an install in progress. The Jarbas writes the plugin
 * manifest itself and never creates hooks, MCP, agents or commands. What is on disk is verified against the hash the
 * database holds (the one the user approved); anything else is moved to `<dataDir>/skillbase-quarentena/`. Nothing
 * here touches `~/.claude`, and the confinement primitives are the export's (ownDir, writeConfined).
 */

export const SKILLBASE_DIR = 'skillbase';
export const QUARANTINE_DIR = 'skillbase-quarentena';
/** A skill the user turned off for sessions waits here (outside the plugin, so no session can load it) with its approved bytes. */
export const PARKED_DIR = 'skillbase-desligadas';
/** The one plugin manifest the base ever has: written by the Jarbas, compared on every check. */
export const PLUGIN_MANIFEST = `${JSON.stringify({ name: 'jarbas-skills', description: 'Skills do Jarbas', version: '1.0.0' })}\n`;

export type SkillStoreErrorCode = 'invalid_name' | 'invalid_hash' | 'bad_shape' | 'hash_mismatch' | 'write_failed' | 'unknown_skill' | 'unsafe_path';
export class SkillStoreError extends Error {
  constructor(
    readonly code: SkillStoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SkillStoreError';
  }
}

export type SkillDiskState = 'ok' | 'alterada_fora' | 'ausente' | 'desconhecida';
export interface SkillCheck {
  name: string;
  estado: SkillDiskState;
}

export interface SkillStoreOptions {
  dataDir: string;
  /** Test seam: the confined writer (default: the export's `writeConfined`). */
  writeFile?: typeof writeConfined;
  now?: () => number;
}

const ROOT_ALLOWED = (n: string): boolean => n === '.claude-plugin' || n === 'skills' || n === '.history' || n.startsWith('.tmp-');
const isHex12 = (s: string): boolean => /^[0-9a-f]{12}$/.test(s);
const errCode = (e: unknown) => (e as NodeJS.ErrnoException | null)?.code;

function checkName(name: string): void {
  if (!SKILL_NAME_RE.test(name) || isReservedWindowsName(name)) throw new SkillStoreError('invalid_name', 'nome de skill inválido');
}

/** Every file of one skill folder (lstat only: a link, a special file, a file kind outside .md/.txt or any excess is an error). */
function readPackageDir(dir: string, name: string): SkillPackage {
  const files: SkillPackageFile[] = [];
  let bytes = 0;
  const walk = (abs: string, rel: string, depth: number): void => {
    for (const entry of fs.readdirSync(abs)) {
      const p = path.join(abs, entry);
      const r = rel === '' ? entry : `${rel}/${entry}`;
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) throw new SkillStoreError('bad_shape', 'link dentro da skill');
      if (st.isDirectory()) {
        if (depth >= SKILL_PATH_DEPTH_MAX) throw new SkillStoreError('bad_shape', 'pastas demais dentro da skill');
        walk(p, r, depth + 1);
        continue;
      }
      if (!st.isFile()) throw new SkillStoreError('bad_shape', 'arquivo especial dentro da skill');
      if (r !== 'SKILL.md' && !/\.(?:md|txt)$/i.test(r)) throw new SkillStoreError('bad_shape', 'arquivo de tipo não permitido dentro da skill');
      bytes += st.size;
      if (files.length >= SKILL_FILES_MAX || bytes > SKILL_PACKAGE_MAX) throw new SkillStoreError('bad_shape', 'skill grande demais no disco');
      files.push({ path: r, content: fs.readFileSync(p, 'utf8') });
    }
  };
  walk(dir, '', 0);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { name, files };
}

export class SkillStore {
  readonly baseDir: string;
  readonly quarantineDir: string;
  readonly parkedDir: string;
  readonly #skillsDir: string;
  readonly #historyDir: string;
  readonly #write: typeof writeConfined;
  readonly #now: () => number;

  constructor(opts: SkillStoreOptions) {
    const data = path.resolve(opts.dataDir);
    this.baseDir = path.join(data, SKILLBASE_DIR);
    this.quarantineDir = path.join(data, QUARANTINE_DIR);
    this.parkedDir = path.join(data, PARKED_DIR);
    this.#skillsDir = path.join(this.baseDir, 'skills');
    this.#historyDir = path.join(this.baseDir, '.history');
    this.#write = opts.writeFile ?? writeConfined;
    this.#now = opts.now ?? Date.now;
  }

  /** Creates the base (the fixed plugin manifest, `skills/`, `.history/`; 0700). Safe to call again; it rewrites the manifest. */
  ensureBase(): void {
    const dataDir = path.dirname(this.baseDir);
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try {
      ownDir(dataDir, SKILLBASE_DIR);
      ownDir(this.baseDir, '.claude-plugin');
      ownDir(this.baseDir, 'skills');
      ownDir(this.baseDir, '.history');
      this.#write(path.join(this.baseDir, '.claude-plugin'), 'plugin.json', PLUGIN_MANIFEST, (n) => n === 'plugin.json', () => true);
    } catch (err) {
      if (err instanceof ExportError) throw new SkillStoreError('write_failed', 'não foi possível preparar a base de skills');
      throw err;
    }
  }

  /**
   * The root may hold only `.claude-plugin/` (just the fixed manifest), `skills/` (directories only), `.history/` and `.tmp-*`;
   * a `hooks`, `.mcp.json`, `agents`, `commands`, `settings*` or anything else is an error: a session then does not use the base.
   */
  assertPluginShape(): void {
    let names: string[];
    try {
      names = fs.readdirSync(this.baseDir);
    } catch {
      throw new SkillStoreError('bad_shape', 'a base de skills não existe');
    }
    const extra = names.filter((n) => !ROOT_ALLOWED(n));
    if (extra.length > 0) throw new SkillStoreError('bad_shape', 'a base de skills tem arquivos que não são do Jarbas (hooks, MCP, agentes ou comandos)');
    for (const n of ['.claude-plugin', 'skills', '.history']) {
      let st: fs.Stats;
      try {
        st = fs.lstatSync(path.join(this.baseDir, n));
      } catch {
        throw new SkillStoreError('bad_shape', 'a base de skills está incompleta');
      }
      if (st.isSymbolicLink() || !st.isDirectory()) throw new SkillStoreError('bad_shape', 'a base de skills tem um link no lugar de uma pasta');
    }
    const plugin = fs.readdirSync(path.join(this.baseDir, '.claude-plugin'));
    if (plugin.length !== 1 || plugin[0] !== 'plugin.json') throw new SkillStoreError('bad_shape', 'a pasta .claude-plugin tem arquivos além do manifesto');
    let manifest: string;
    try {
      manifest = fs.readFileSync(path.join(this.baseDir, '.claude-plugin', 'plugin.json'), 'utf8');
    } catch {
      throw new SkillStoreError('bad_shape', 'o manifesto do plugin não pôde ser lido');
    }
    if (manifest !== PLUGIN_MANIFEST) throw new SkillStoreError('bad_shape', 'o manifesto do plugin foi alterado');
    for (const n of fs.readdirSync(this.#skillsDir)) {
      const st = fs.lstatSync(path.join(this.#skillsDir, n));
      if (st.isSymbolicLink() || !st.isDirectory()) throw new SkillStoreError('bad_shape', 'a pasta skills tem algo que não é uma skill');
    }
  }

  #dest(name: string): string {
    checkName(name);
    const dest = path.join(this.#skillsDir, name);
    if (!isInside(this.#skillsDir, dest) || path.dirname(dest) !== this.#skillsDir) throw new SkillStoreError('unsafe_path', 'caminho de skill recusado');
    return dest;
  }

  #historyOf(name: string): string {
    checkName(name);
    return path.join(this.#historyDir, name);
  }

  #hashOf(dir: string, name: string): string | null {
    try {
      return hashPackage(readPackageDir(dir, name));
    } catch {
      return null;
    }
  }

  /** Keeps the newest SKILL_HISTORY_KEEP + 1 entries of a skill's history: the installed version and the 5 before it. */
  #prune(hist: string): void {
    const entries = fs
      .readdirSync(hist)
      .map((n) => ({ n, m: fs.statSync(path.join(hist, n)).mtimeMs }))
      .sort((a, b) => b.m - a.m || (a.n < b.n ? 1 : -1));
    for (const old of entries.slice(SKILL_HISTORY_KEEP + 1)) fs.rmSync(path.join(hist, old.n), { recursive: true, force: true });
  }

  /** Moves a skill folder into `.history/<name>/<sha12>/` (the version's own hash, read from disk). */
  #archive(name: string, dest: string): string {
    const sha = this.#hashOf(dest, name);
    const label = sha === null ? randomBytes(6).toString('hex') : shortSha(sha);
    const hist = this.#historyOf(name);
    fs.mkdirSync(hist, { recursive: true, mode: 0o700 });
    const target = path.join(hist, label);
    fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(dest, target);
    const t = new Date(this.#now());
    fs.utimesSync(target, t, t);
    this.#prune(hist);
    return target;
  }

  /**
   * A copy of the version just installed goes to `.history/<name>/<sha12>/` too: the approved bytes stay restorable even after
   * the folder in `skills/` is altered and quarantined (the button "Restaurar a aprovada"). A failed copy never fails the install.
   */
  #snapshot(name: string, dest: string, sha256: string): void {
    try {
      const hist = this.#historyOf(name);
      fs.mkdirSync(hist, { recursive: true, mode: 0o700 });
      const target = path.join(hist, shortSha(sha256));
      fs.rmSync(target, { recursive: true, force: true });
      fs.cpSync(dest, target, { recursive: true });
      const t = new Date(this.#now());
      fs.utimesSync(target, t, t);
      this.#prune(hist);
    } catch {
      // the install itself is done; only the restore point is missing
    }
  }

  /**
   * Installs exactly `pkg` (whose hash must be `expectedSha256`): written to `.tmp-<nonce>/`, read back and compared, the
   * previous version moved to `.history/`, then one `rename` puts the new folder in place. A failure leaves the previous
   * version where it was and no `.tmp` behind.
   */
  install(pkg: SkillPackage, expectedSha256: string): void {
    const dest = this.#dest(pkg.name);
    if (!/^[0-9a-f]{64}$/.test(expectedSha256)) throw new SkillStoreError('invalid_hash', 'hash inválido');
    if (hashPackage(pkg) !== expectedSha256) throw new SkillStoreError('hash_mismatch', 'o pacote não é o que foi mostrado');
    this.ensureBase();
    const tmpName = `.tmp-${randomBytes(8).toString('hex')}`;
    const tmp = path.join(this.baseDir, tmpName);
    try {
      ownDir(this.baseDir, tmpName);
      for (const f of pkg.files) {
        const parts = f.path.split('/');
        let dir = tmp;
        for (const seg of parts.slice(0, -1)) dir = ownDir(dir, seg);
        if (!this.#write(dir, parts[parts.length - 1]!, f.content, () => true)) throw new SkillStoreError('write_failed', 'não foi possível gravar a skill');
      }
      const back = this.#hashOf(tmp, pkg.name);
      if (back !== expectedSha256) throw new SkillStoreError('hash_mismatch', 'o que foi gravado não confere com o que foi mostrado');
    } catch (err) {
      fs.rmSync(tmp, { recursive: true, force: true });
      if (err instanceof SkillStoreError) throw err;
      if (err instanceof ExportError) throw new SkillStoreError('write_failed', 'não foi possível gravar a skill');
      throw err;
    }
    let archived: string | null = null;
    try {
      if (fs.existsSync(dest)) archived = this.#archive(pkg.name, dest);
      fs.renameSync(tmp, dest);
    } catch (err) {
      fs.rmSync(tmp, { recursive: true, force: true });
      // the previous version goes back where it was
      if (archived !== null && !fs.existsSync(dest)) {
        try {
          fs.renameSync(archived, dest);
        } catch {
          // nothing more can be done: verify() will report the skill as missing
        }
      }
      throw err instanceof SkillStoreError ? err : new SkillStoreError('write_failed', 'não foi possível instalar a skill');
    }
    this.#snapshot(pkg.name, dest, expectedSha256);
  }

  #parkedDest(name: string): string {
    checkName(name);
    return path.join(this.parkedDir, name);
  }

  /** "Indisponível para sessões": the folder leaves the plugin (`skills/`) for `skillbase-desligadas/`, so a session cannot load it. Idempotent. */
  park(name: string): void {
    const dest = this.#dest(name);
    if (!fs.existsSync(dest)) return;
    fs.mkdirSync(this.parkedDir, { recursive: true, mode: 0o700 });
    const target = this.#parkedDest(name);
    fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(dest, target);
  }

  /** Puts a parked skill back into the plugin. Idempotent; a copy already in `skills/` wins (the parked one is dropped). */
  unpark(name: string): void {
    const target = this.#parkedDest(name);
    if (!fs.existsSync(target)) return;
    const dest = this.#dest(name);
    if (fs.existsSync(dest)) {
      fs.rmSync(target, { recursive: true, force: true });
      return;
    }
    fs.renameSync(target, dest);
  }

  /** Takes a skill out of the base (into `.history/`, which is kept). False when there was none. Also drops a parked copy. */
  remove(name: string): boolean {
    const dest = this.#dest(name);
    this.unpark(name);
    if (!fs.existsSync(dest)) return false;
    this.#archive(name, dest);
    return true;
  }

  /** Moves a skill folder (or any stray entry of `skills/`) out of the plugin into `skillbase-quarentena/`; the last copy of a name is replaced. */
  quarantine(name: string): string {
    const dest = this.#dest(name);
    fs.mkdirSync(this.quarantineDir, { recursive: true, mode: 0o700 });
    const target = path.join(this.quarantineDir, name);
    fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(dest, target);
    return target;
  }

  /**
   * Compares the disk with what the database says is installed (`name → full hash`). A folder whose hash differs, or that cannot
   * be read as a plain skill, is quarantined (`alterada_fora`); an entry nobody installed is quarantined too (`desconhecida`); a
   * missing folder is `ausente`. Called when listing and before each session that uses the base.
   */
  verify(expected: ReadonlyMap<string, string>, parked: ReadonlySet<string> = new Set()): SkillCheck[] {
    const out: SkillCheck[] = [];
    let present: string[] = [];
    try {
      present = fs.readdirSync(this.#skillsDir);
    } catch {
      present = [];
    }
    for (const [name, sha] of expected) {
      // turned off for sessions yet inside the plugin (a failed park, or a copy put back by hand): it goes back out first. A failure
      // here throws: the caller then keeps every session away from the base (never a base with a skill the user turned off)
      if (parked.has(name) && present.includes(name)) {
        if (this.#hashOf(path.join(this.#skillsDir, name), name) === sha) {
          this.park(name);
          out.push({ name, estado: 'ok' });
        } else {
          this.quarantine(name);
          out.push({ name, estado: 'alterada_fora' });
        }
        continue;
      }
      // turned off for sessions: its approved bytes wait outside the plugin and are checked there
      if (parked.has(name)) {
        const where = this.#parkedDest(name);
        if (!fs.existsSync(where)) out.push({ name, estado: 'ausente' });
        else if (this.#hashOf(where, name) === sha) out.push({ name, estado: 'ok' });
        else {
          fs.mkdirSync(this.quarantineDir, { recursive: true, mode: 0o700 });
          const target = path.join(this.quarantineDir, name);
          fs.rmSync(target, { recursive: true, force: true });
          fs.renameSync(where, target);
          out.push({ name, estado: 'alterada_fora' });
        }
        continue;
      }
      if (!present.includes(name)) {
        out.push({ name, estado: 'ausente' });
        continue;
      }
      const actual = this.#hashOf(path.join(this.#skillsDir, name), name);
      if (actual === sha) {
        out.push({ name, estado: 'ok' });
        continue;
      }
      this.quarantine(name);
      out.push({ name, estado: 'alterada_fora' });
    }
    for (const name of present) {
      if (expected.has(name)) continue;
      if (SKILL_NAME_RE.test(name) && !isReservedWindowsName(name)) this.quarantine(name);
      else this.#quarantineOdd(name);
      out.push({ name, estado: 'desconhecida' });
    }
    return out;
  }

  /** An entry of `skills/` with a name that is not a skill name: out of the plugin under a safe name. */
  #quarantineOdd(entry: string): void {
    fs.mkdirSync(this.quarantineDir, { recursive: true, mode: 0o700 });
    fs.renameSync(path.join(this.#skillsDir, entry), path.join(this.quarantineDir, `odd-${randomBytes(6).toString('hex')}`));
  }

  /** The skill as it is on disk now (null when absent or unreadable). The caller compares its hash. */
  read(name: string): SkillPackage | null {
    const dest = this.#dest(name);
    try {
      if (!fs.existsSync(dest) && fs.existsSync(this.#parkedDest(name))) return readPackageDir(this.#parkedDest(name), name);
      return readPackageDir(dest, name);
    } catch (err) {
      if (errCode(err) === 'ENOENT' || err instanceof SkillStoreError) return null;
      return null;
    }
  }

  /** An archived version (`.history/<name>/<sha12>`), or null. */
  readVersion(name: string, sha12: string): SkillPackage | null {
    if (!isHex12(sha12)) return null;
    const dir = path.join(this.#historyOf(name), sha12);
    try {
      return readPackageDir(dir, name);
    } catch {
      return null;
    }
  }

  /** Whether the quarantined copy of a name exists (the UI offers the diff against it). */
  readQuarantined(name: string): SkillPackage | null {
    checkName(name);
    try {
      return readPackageDir(path.join(this.quarantineDir, name), name);
    } catch {
      return null;
    }
  }
}
