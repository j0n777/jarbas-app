import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { containsAny, isInside, isUnderAny, type MemoryRepo, realResolve, type TaskRepo } from '@jarbas/core';
import { type ExportResult, type ExportWindow, type SessionInfo, TASK_MAX_NOTES } from '@jarbas/protocol';
import { EXPORT_MARKER, renderCanvas, renderMemories, renderTaskMarkdown, TASK_FILE, taskFileName } from './obsidian-render';

/** The only directory the export writes into, inside the folder the user picked. */
export const EXPORT_DIR = 'Jarbas';
const TASKS_DIR = 'tarefas';
const MEMORY_FILE = 'memoria.md';
export const CANVAS_FILE = 'Jarbas.canvas';
/**
 * The export's own record of the non-Markdown files it wrote (the canvas): JSON Canvas has no place for a marker
 * Obsidian is sure to keep, so a canvas is the export's own only while listed here — in a manifest it wrote.
 */
export const MANIFEST_FILE = '.jarbas-export.json';
/** How much of an existing file is read to find the marker (frontmatter or manifest). */
const MARKER_SCAN_BYTES = 64 * 1024;

/** A refusal with a PT-BR message (never a task text; the folder path only where the user chose it). */
export class ExportError extends Error {
  /** A fixed code for the audit (`tasks_export_refused`): the message may name a folder, the code never does. */
  readonly code: ExportRefusalCode;
  constructor(code: ExportRefusalCode, message: string) {
    super(message);
    this.name = 'ExportError';
    this.code = code;
  }
}

export type ExportRefusalCode =
  | 'invalid_folder'
  | 'missing_folder'
  | 'not_a_folder'
  | 'disk_root'
  | 'data_dir'
  | 'not_plain_dir'
  | 'mkdir_failed'
  | 'link'
  | 'invalid_name'
  | 'not_regular_file'
  | 'check_failed'
  | 'write_failed';

const errCode = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code;
const samePath = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

/** The folder picked by the user (spec §3.3): local, absolute, an existing directory, not a disk root, clear of the data dir. */
export function checkExportFolder(folder: string, protectedPaths: readonly string[]): string {
  if (folder.includes('\0') || /^[\\/]{2}/.test(folder) || !path.isAbsolute(folder)) {
    throw new ExportError('invalid_folder', 'pasta inválida: escolha uma pasta local pelo seletor');
  }
  const abs = path.resolve(folder);
  let st: fs.Stats;
  try {
    st = fs.statSync(abs);
  } catch {
    throw new ExportError('missing_folder', 'a pasta escolhida não existe');
  }
  if (!st.isDirectory()) throw new ExportError('not_a_folder', 'o caminho escolhido não é uma pasta');
  for (const p of [abs, realResolve(abs)]) if (path.parse(p).root === p) throw new ExportError('disk_root', 'não exporte para a raiz do disco');
  if (containsAny(abs, protectedPaths) || isUnderAny(abs, protectedPaths)) {
    throw new ExportError('data_dir', 'não exporte para dentro (ou acima) da pasta de dados do Jarbas');
  }
  return abs;
}

/** A directory that is really itself: not a link or junction, a directory. */
export function assertPlainDir(dir: string, name: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch {
    throw new ExportError('not_plain_dir', `a pasta ${name} não existe`);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new ExportError('not_plain_dir', `${name} na pasta escolhida é um link ou não é uma pasta: exportação recusada`);
}

/** `<parent>/<name>`, created if missing: never a link or junction, and its real path sits right inside parent's. */
export function ownDir(parent: string, name: string): string {
  const dir = path.join(parent, name);
  try {
    fs.mkdirSync(dir);
  } catch (err) {
    if (errCode(err) !== 'EEXIST') throw new ExportError('mkdir_failed', `não foi possível criar a pasta ${name}`);
  }
  assertPlainDir(dir, name);
  if (!samePath(path.dirname(fs.realpathSync.native(dir)), fs.realpathSync.native(parent))) {
    throw new ExportError('link', `${name} na pasta escolhida aponta para outro lugar (link): exportação recusada`);
  }
  return dir;
}

/** The first bytes of a regular file, as text (the file was just checked with lstat). */
function head(file: string): string {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(MARKER_SCAN_BYTES);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/** A Markdown file the export wrote: a YAML frontmatter opening the file, with the marker line among its keys. */
export function hasMarkdownMarker(file: string): boolean {
  const lines = head(file).split('\n');
  if (lines[0]?.trimEnd() !== '---') return false;
  for (const line of lines.slice(1)) {
    const l = line.trimEnd();
    if (l === '---') return false;
    if (l === EXPORT_MARKER) return true;
  }
  return false;
}

/**
 * The manifest, when the export wrote it (`"jarbas": true`): the files it lists; undefined when there is none;
 * null when a manifest exists that the export did not write (it is then never overwritten).
 */
function readManifest(file: string): Set<string> | undefined | null {
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) return null;
  } catch (err) {
    if (errCode(err) === 'ENOENT') return undefined;
    return null;
  }
  try {
    const data = JSON.parse(head(file)) as unknown;
    if (typeof data !== 'object' || data === null || (data as { jarbas?: unknown }).jarbas !== true) return null;
    const files = (data as { files?: unknown }).files;
    return new Set(Array.isArray(files) ? files.filter((f): f is string => typeof f === 'string') : []);
  } catch {
    return null;
  }
}

/**
 * One file, atomically (temporary file + rename) inside `dir`. Refuses (throws) a name outside the allowlist or with
 * a separator, a `dir` that is a link, and a target that exists but is not a regular file (a link or junction would
 * redirect the write). A regular file already there is replaced only when `owned(target)` recognizes it as the
 * export's own; otherwise it is left untouched and false is returned. True when written.
 */
export function writeConfined(
  dir: string,
  name: string,
  content: string,
  allowed: (name: string) => boolean,
  owned: (target: string) => boolean = () => false,
): boolean {
  if (!allowed(name) || name !== path.basename(name) || /[\\/]/.test(name) || name === '.' || name === '..') {
    throw new ExportError('invalid_name', 'nome de arquivo inválido');
  }
  const where = path.resolve(dir);
  // Messages name the directory, never the file: a task file name is derived from the task's (untrusted) title.
  const label = path.basename(where);
  assertPlainDir(where, label);
  const target = path.join(where, name);
  if (!isInside(where, target) || path.dirname(target) !== where) throw new ExportError('invalid_name', 'nome de arquivo inválido');
  try {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) throw new ExportError('not_regular_file', `um arquivo em ${label} já existe e não é um arquivo comum (link?): exportação recusada`);
    let mine: boolean;
    try {
      mine = owned(target);
    } catch {
      mine = false;
    }
    if (!mine) return false;
  } catch (err) {
    if (err instanceof ExportError) throw err;
    if (errCode(err) !== 'ENOENT') throw new ExportError('check_failed', `não foi possível verificar um arquivo em ${label}`);
  }
  const tmp = path.join(where, `.${name}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, content, { flag: 'wx' });
    fs.renameSync(tmp, target);
  } catch {
    fs.rmSync(tmp, { force: true });
    throw new ExportError('write_failed', `não foi possível gravar um arquivo em ${label}`);
  }
  return true;
}

export interface ExportObsidianOptions {
  folder: string;
  /** The Jarbas data dir: never written into, nor any folder containing it. */
  protectedPaths: readonly string[];
  tasks: TaskRepo;
  memories: MemoryRepo;
  session(id: string): SessionInfo | undefined;
  /** A registered project's name by its canonical root. */
  projectName(root: string): string | null;
  windows: readonly ExportWindow[];
}

/**
 * One-way export (spec §3.3) into `<folder>/Jarbas/`: overwrites only files it wrote itself (Markdown with the
 * frontmatter marker, the canvas listed in its manifest), counts the others as skipped, and never deletes anything.
 * A file that cannot be written (refused or failed) is counted as failed and the export goes on with the others: the
 * result says how partial it was. The folder and its `Jarbas/` directories are checked first (refused as a whole).
 */
export function exportObsidian(o: ExportObsidianOptions): ExportResult {
  const base = checkExportFolder(o.folder, o.protectedPaths);
  const root = ownDir(base, EXPORT_DIR);
  const tasksDir = ownDir(root, TASKS_DIR);
  const tasks = o.tasks.listAllForExport();
  let files = 0;
  let skipped = 0;
  let failed = 0;
  /** writeConfined, counted; true when written. */
  const write = (...args: Parameters<typeof writeConfined>): boolean => {
    let written: boolean;
    try {
      written = writeConfined(...args);
    } catch (err) {
      if (!(err instanceof ExportError)) throw err;
      failed++;
      return false;
    }
    if (written) files++;
    else skipped++;
    return written;
  };
  for (const t of tasks) {
    const md = renderTaskMarkdown(t, o.tasks.notes(t.id, TASK_MAX_NOTES), t.projectRoot ? o.projectName(t.projectRoot) : null);
    write(tasksDir, taskFileName(t), md, (n) => TASK_FILE.test(n), hasMarkdownMarker);
  }
  write(root, MEMORY_FILE, renderMemories(o.memories.active()), (n) => n === MEMORY_FILE, hasMarkdownMarker);
  const manifest = readManifest(path.join(root, MANIFEST_FILE));
  const canvas = renderCanvas({ tasks, session: o.session, windows: o.windows });
  const canvasWritten = write(root, CANVAS_FILE, canvas, (n) => n === CANVAS_FILE, () => manifest?.has(CANVAS_FILE) === true);
  // Recorded after the canvas is in place: a crash in between leaves the canvas unclaimed, never a foreign file claimed.
  if (canvasWritten && manifest !== null) {
    const body = `${JSON.stringify({ jarbas: true, files: [CANVAS_FILE] }, null, 2)}\n`;
    try {
      writeConfined(root, MANIFEST_FILE, body, (n) => n === MANIFEST_FILE, () => true);
    } catch (err) {
      if (!(err instanceof ExportError)) throw err;
      // the canvas stays unclaimed (the next export leaves it untouched): reported as a failure
      failed++;
    }
  }
  return { dir: root, files, skipped, failed };
}
