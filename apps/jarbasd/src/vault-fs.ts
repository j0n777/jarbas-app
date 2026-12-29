import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { foldText, isInside, redact, stripControl } from '@jarbas/core';
import {
  VAULT_FOLDER_NOTES_MAX,
  VAULT_NOTE_READ_MAX,
  VAULT_NOTE_WRITE_MAX,
  VAULT_WRITE_FOLDERS,
  type VaultScope,
  type VaultWriteFolder,
} from '@jarbas/protocol';
import { assertPlainDir, checkExportFolder, EXPORT_DIR, ownDir } from './obsidian-write';
import { EXPORT_MARKER } from './obsidian-render';

/*
 * The only door to the user's vault (Front 3). Reads may reach any note of the vault (after the user picked it), never
 * through a link, a junction, `..`, a drive, a UNC path or an NTFS stream; writes only ever CREATE new files inside
 * `<vault>/Jarbas/<raw|wiki|outputs|reflexoes>/` and never replace or delete anything.
 */

export type VaultRefusalCode =
  | 'bad_path'
  | 'out_of_scope'
  | 'excluded'
  | 'not_found'
  | 'link'
  | 'not_regular_file'
  | 'read_failed'
  | 'too_many'
  | 'too_big'
  | 'empty'
  | 'write_failed';

/** A refusal with a PT-BR message that never echoes the path (the code is what the audit keeps). */
export class VaultFsError extends Error {
  readonly code: VaultRefusalCode;
  constructor(code: VaultRefusalCode, message: string) {
    super(message);
    this.name = 'VaultFsError';
    this.code = code;
  }
}

/** The vault the user picked and its own `Jarbas/` directory (both checked: real directories, no links). */
export interface Vault {
  root: string;
  jarbasDir: string;
}

const errCode = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code;

/**
 * `checkExportFolder` (local, absolute, existing, not a disk root, clear of the data dir) plus `Jarbas/` and its four
 * folders as real directories (`ownDir`: never a link or junction). Refusals are ExportError (fixed code) from those.
 */
export function openVault(folder: string, protectedPaths: readonly string[]): Vault {
  const root = checkExportFolder(folder, protectedPaths);
  const jarbasDir = ownDir(root, EXPORT_DIR);
  for (const f of VAULT_WRITE_FOLDERS) ownDir(jarbasDir, f);
  return { root, jarbasDir };
}

const WIN_RESERVED = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
const REL_MAX = 300;

/** Every segment a relative note path is made of, after all the textual checks; throws VaultFsError otherwise. */
export function checkRelPath(rel: string, scope: VaultScope, exclude: readonly string[] = []): string[] {
  const bad = () => new VaultFsError('bad_path', 'caminho de nota inválido: use o caminho relativo ao vault, com /, terminando em .md');
  if (typeof rel !== 'string' || rel.length === 0 || rel.length > REL_MAX) throw bad();
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f-\x9f\\:*?"<>|]/.test(rel) || /[\p{Cf}\p{Zl}\p{Zp}]/u.test(rel)) throw bad();
  if (rel.startsWith('/') || rel.endsWith('/')) throw bad();
  const segs = rel.split('/');
  for (const s of segs) {
    if (s === '' || s === '.' || s === '..') throw bad();
    if (s.startsWith('.')) throw new VaultFsError('out_of_scope', 'pastas e arquivos que começam com ponto não são lidos');
    if (/[. ]$/.test(s)) throw bad();
    if (WIN_RESERVED.test(s.split('.')[0]!)) throw bad();
  }
  const last = segs[segs.length - 1]!;
  if (!/\.md$/i.test(last) || last.length <= 3) throw bad();
  const excluded = new Set(exclude.map((e) => e.toLowerCase()));
  if (segs.some((s) => excluded.has(s.toLowerCase()))) throw new VaultFsError('excluded', 'essa pasta está na lista de exclusão do vault');
  if (scope === 'jarbas' && segs[0]!.toLowerCase() !== EXPORT_DIR.toLowerCase()) {
    throw new VaultFsError('out_of_scope', 'a leitura fora da pasta Jarbas está desligada');
  }
  return segs;
}

export interface NoteRead {
  text: string;
  truncated: boolean;
  mtime: number;
  size: number;
  /** Written by the brain in a turn that had read untrusted data (frontmatter `origem: cerebro-contaminado`). */
  tainted: boolean;
}

export interface ReadOptions {
  exclude?: readonly string[];
  maxBytes?: number;
  /** Tests only: runs between the last `lstat` and the `open` (the file may be swapped there). */
  beforeOpen?: (file: string) => void;
}

/** The segments of `real` below `realRoot` (long names as the OS reports them: 8.3 short names are expanded). */
function realSegments(realRoot: string, real: string): string[] {
  return path.relative(realRoot, real).split(path.sep === '/' ? '/' : /[\\/]/).filter((x) => x !== '');
}

/**
 * One note: `lstat` on every segment (no link or junction anywhere), the real path inside the real vault (and clear of
 * the exclusion list and the scope as the OS spells it, so an 8.3 short name cannot dodge a folder), a plain file with a
 * single hard link (a second name may point outside the vault), the very file the `lstat` saw once it is open (same
 * device and inode: no swap in between), at most `maxBytes` (256 KB) read as UTF-8 (controls and invisibles stripped).
 */
export function readNote(vault: Vault, scope: VaultScope, rel: string, opts: ReadOptions = {}): NoteRead {
  const segs = checkRelPath(rel, scope, opts.exclude);
  const max = opts.maxBytes ?? VAULT_NOTE_READ_MAX;
  let cur = vault.root;
  let seen: fs.BigIntStats | undefined;
  for (let i = 0; i < segs.length; i++) {
    cur = path.join(cur, segs[i]!);
    let st: fs.BigIntStats;
    try {
      st = fs.lstatSync(cur, { bigint: true });
    } catch (err) {
      throw new VaultFsError(errCode(err) === 'ENOENT' ? 'not_found' : 'read_failed', errCode(err) === 'ENOENT' ? 'nota não encontrada' : 'não foi possível ler a nota');
    }
    if (st.isSymbolicLink()) throw new VaultFsError('link', 'o caminho passa por um link ou junção: leitura recusada');
    const isLast = i === segs.length - 1;
    if (isLast ? !st.isFile() : !st.isDirectory()) throw new VaultFsError('not_regular_file', 'o caminho não é uma nota comum');
    if (isLast) seen = st;
  }
  if (seen!.nlink > 1n) throw new VaultFsError('link', 'a nota tem mais de um nome (link físico): leitura recusada');
  const excluded = new Set((opts.exclude ?? []).map((e) => e.toLowerCase()));
  const verifyReal = (): void => {
    const realRoot = fs.realpathSync.native(vault.root);
    const real = fs.realpathSync.native(cur);
    if (!isInside(realRoot, real)) throw new VaultFsError('link', 'o caminho aponta para fora do vault: leitura recusada');
    const rs = realSegments(realRoot, real);
    if (rs.some((x) => excluded.has(x.toLowerCase()))) throw new VaultFsError('excluded', 'essa pasta está na lista de exclusão do vault');
    if (scope === 'jarbas' && rs[0]?.toLowerCase() !== EXPORT_DIR.toLowerCase()) throw new VaultFsError('out_of_scope', 'a leitura fora da pasta Jarbas está desligada');
  };
  try {
    verifyReal();
  } catch (err) {
    if (err instanceof VaultFsError) throw err;
    throw new VaultFsError('read_failed', 'não foi possível ler a nota');
  }
  opts.beforeOpen?.(cur);
  let fd: number | undefined;
  try {
    fd = fs.openSync(cur, 'r');
    const bst = fs.fstatSync(fd, { bigint: true });
    if (!bst.isFile()) throw new VaultFsError('not_regular_file', 'o caminho não é uma nota comum');
    if (bst.dev !== seen!.dev || bst.ino !== seen!.ino) throw new VaultFsError('link', 'a nota mudou durante a leitura: leitura recusada');
    if (bst.nlink > 1n) throw new VaultFsError('link', 'a nota tem mais de um nome (link físico): leitura recusada');
    verifyReal();
    if (process.platform === 'linux') {
      // the opened descriptor's own path, when the platform exposes it
      let opened: string | undefined;
      try {
        opened = fs.readlinkSync(`/proc/self/fd/${fd}`);
      } catch {
        opened = undefined;
      }
      if (opened !== undefined && !isInside(fs.realpathSync.native(vault.root), opened)) throw new VaultFsError('link', 'o caminho aponta para fora do vault: leitura recusada');
    }
    const size = Number(bst.size);
    const buf = Buffer.alloc(Math.min(size, max));
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const truncated = size > max;
    let text = buf.subarray(0, n).toString('utf8');
    if (truncated) text = text.replace(/�+$/, '');
    text = stripControl(text);
    return { text, truncated, mtime: Math.floor(Number(bst.mtimeMs)), size, tainted: parseFrontmatter(text).origem === 'cerebro-contaminado' };
  } catch (err) {
    if (err instanceof VaultFsError) throw err;
    throw new VaultFsError('read_failed', 'não foi possível ler a nota');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const SLUG_MAX = 60;

/** ASCII slug of a title: lowercase, accents dropped, `-` between words, at most 60, never a Windows reserved name. */
export function slug(text: string): string {
  let s = foldText(text)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/, '');
  if (s === '' || WIN_RESERVED.test(s)) s = 'nota';
  return s;
}

const pad = (n: number) => String(n).padStart(2, '0');
const localDay = (ts: number): string => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

export interface CreateOptions {
  now?: () => number;
  /** Tests only: runs right before the exclusive link of the first candidate (a file may appear there). */
  beforeLink?: (target: string) => void;
}

/** `<vault>/Jarbas/<folder>` is still a plain directory (no link, junction or swap) right inside its parent. */
function assertParents(vault: Vault, folder: VaultWriteFolder): void {
  try {
    ownDir(ownDir(vault.root, EXPORT_DIR), folder);
  } catch {
    throw new VaultFsError('write_failed', 'a pasta de destino mudou: nota não gravada');
  }
}

/** After the create: the new file really sits inside `<vault>/Jarbas/<folder>`; otherwise it is removed and refused. */
function verifyCreated(vault: Vault, folder: VaultWriteFolder, target: string): void {
  let ok = false;
  try {
    ok = isInside(path.join(fs.realpathSync.native(vault.root), EXPORT_DIR, folder), fs.realpathSync.native(target));
  } catch {
    ok = false;
  }
  if (!ok) {
    fs.rmSync(target, { force: true });
    throw new VaultFsError('write_failed', 'a pasta de destino mudou: nota não gravada');
  }
}

/**
 * A NEW note in `<vault>/Jarbas/<folder>/`, named `AAAA-MM-DD slug.md` (` (2)`, ` (3)`… on collision, up to 50). The
 * content is redacted first. The file is created exclusively (a temporary file hard-linked to the destination, which
 * fails if it exists; `wx` when links are unavailable): an existing note is never replaced. Returns the path relative to
 * the vault (with `/`).
 */
export function createNote(vault: Vault, folder: VaultWriteFolder, baseName: string, content: string, opts: CreateOptions = {}): { rel: string } {
  if (!(VAULT_WRITE_FOLDERS as readonly string[]).includes(folder)) throw new VaultFsError('bad_path', 'pasta de destino inválida');
  const body = redact(content);
  if (body.trim() === '') throw new VaultFsError('empty', 'a nota está vazia');
  if (Buffer.byteLength(body, 'utf8') > VAULT_NOTE_WRITE_MAX) throw new VaultFsError('too_big', 'a nota passa do tamanho máximo (50 KB)');
  assertPlainDir(vault.jarbasDir, EXPORT_DIR);
  const dir = ownDir(vault.jarbasDir, folder);
  let existing: number;
  try {
    existing = fs.readdirSync(dir).filter((n) => /\.md$/i.test(n)).length;
  } catch {
    throw new VaultFsError('write_failed', 'não foi possível gravar a nota');
  }
  if (existing >= VAULT_FOLDER_NOTES_MAX) throw new VaultFsError('too_many', 'a pasta já tem notas demais; organize antes de salvar mais');
  const stem = `${localDay((opts.now ?? Date.now)())} ${slug(baseName)}`;
  const tmp = path.join(dir, `.${randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, body, { flag: 'wx' });
    for (let n = 1; n <= 50; n++) {
      const name = n === 1 ? `${stem}.md` : `${stem} (${n}).md`;
      const target = path.join(dir, name);
      if (n === 1) opts.beforeLink?.(target);
      // right before the exclusive create: the parents are still plain directories right inside the vault's Jarbas/
      assertParents(vault, folder);
      try {
        fs.linkSync(tmp, target);
        verifyCreated(vault, folder, target);
        return { rel: `${EXPORT_DIR}/${folder}/${name}` };
      } catch (err) {
        if (errCode(err) === 'EEXIST') continue;
        // no hard links here (EPERM, ENOSYS, cloud folders…): create the file itself, still exclusively
        try {
          fs.writeFileSync(target, body, { flag: 'wx' });
          verifyCreated(vault, folder, target);
          return { rel: `${EXPORT_DIR}/${folder}/${name}` };
        } catch (err2) {
          if (errCode(err2) === 'EEXIST') continue;
          throw err2;
        }
      }
    }
    throw new VaultFsError('too_many', 'já existem notas demais com esse nome');
  } catch (err) {
    if (err instanceof VaultFsError) throw err;
    throw new VaultFsError('write_failed', 'não foi possível gravar a nota');
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Zero-width word joiner: breaks an inline `=`/`$=` Dataview query without a visible change (added after the strip). */
const WJ = '⁠';

/**
 * Fence info strings that stay as written (plain languages). Any other label (dataview, dataviewjs, js-engine, tasks,
 * query, button, meta-bind… every plugin that runs code from a fence) is relabelled `text`, the original kept after it.
 */
const FENCE_LABELS: ReadonlySet<string> = new Set([
  'text', 'txt', 'md', 'markdown', 'json', 'yaml', 'yml', 'toml', 'csv', 'js', 'javascript', 'ts', 'typescript', 'python', 'py',
  'bash', 'sh', 'powershell', 'ps1', 'sql', 'html', 'css', 'diff',
]);
const FENCE_INFO = /(?:(?<!`)(`{3,})|(?<!~)(~{3,}))[ \t]*([^\s`~]+)/g;

/**
 * Free text for the body of a note: controls and invisibles removed, HTML tags and Templater `<% %>` opened with `<`
 * escaped (`&lt;`), entities kept literal (`&` before an entity-like run), image and embed syntax `![` disarmed
 * (`![[x]]`, `![](http…)` fetch or pull other notes), every fence whose info string is not a plain language
 * (see `FENCE_LABELS`) relabelled `text`, and inline code opening with `=` / `$=` (Dataview inline queries) broken. Ordinary backticks and
 * fences are kept: reports carry code. Single-class and bounded regexes only (linear time).
 */
export function vaultMd(text: string): string {
  return stripControl(text)
    .replace(/&(?=#?[a-z0-9]{1,32};)/gi, '&amp;')
    .replace(/<(?=[a-z/!?%])/gi, '&lt;')
    .replace(/!\[/g, '!\\[')
    .replace(FENCE_INFO, (m, a: string | undefined, b: string | undefined, label: string) => (FENCE_LABELS.has(label.toLowerCase()) ? m : `${a ?? b}text ${label}`))
    .replace(/(?<!`)`(?!`)(?=[ \t]*\$?=)/g, `\`${WJ}`);
}

/**
 * One line of Markdown text that can never form a link or embed: no square or angle brackets (see `vaultTitle`), then
 * `vaultMd` for fences and inline code, and every run of whitespace is a space. For lists of titles, like the map.
 */
export function vaultLine(text: string): string {
  return vaultMd(vaultTitle(text)).replace(/\s+/g, ' ').trim();
}

/**
 * A note's title as plain readable text: one line, no angle brackets (HTML, Templater) and no square brackets (links,
 * embeds), so it is harmless in a heading and in a frontmatter property alike.
 */
export function vaultTitle(text: string): string {
  return stripControl(text)
    .replace(/\s+/g, ' ')
    .replace(/!(?=[([])/g, '')
    .replace(/\[/g, '(')
    .replace(/\]/g, ')')
    .replace(/</g, '‹')
    .replace(/>/g, '›')
    .trim();
}

/** A YAML scalar: one line, JSON-quoted (valid YAML), so a value can never open another key or close the block. */
const yamlScalar = (v: string): string => JSON.stringify(stripControl(v).replace(/\s+/g, ' ').trim());

/**
 * The frontmatter of a Jarbas note: the marker line first, then the fields (strings JSON-quoted, booleans, and string
 * lists as JSON flow lists). Keys are checked (`^[a-z_]+$`).
 */
export function frontmatter(fields: Record<string, string | boolean | readonly string[] | undefined>): string {
  const lines = ['---', EXPORT_MARKER];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    if (!/^[a-z_]{1,30}$/.test(k) || k === 'jarbas') throw new VaultFsError('bad_path', 'campo de frontmatter inválido');
    if (typeof v === 'boolean') lines.push(`${k}: ${v}`);
    else if (typeof v === 'string') lines.push(`${k}: ${yamlScalar(v)}`);
    else lines.push(`${k}: [${v.map(yamlScalar).join(', ')}]`);
  }
  lines.push('---');
  return `${lines.join('\n')}\n`;
}

export interface ParsedFrontmatter {
  titulo?: string;
  resumo?: string;
  origem?: string;
  jarbas?: boolean;
}

const FRONT_SCAN = 4096;

/** Tolerant reader of the few keys the Jarbas uses (`titulo`, `resumo`, `jarbas`, `origem`); anything odd reads as absent. */
export function parseFrontmatter(text: string): ParsedFrontmatter {
  const lines = text.slice(0, FRONT_SCAN).replace(/^﻿/, '').split(/\r?\n/);
  const out: ParsedFrontmatter = {};
  if (lines[0]?.trimEnd() !== '---') return out;
  for (const line of lines.slice(1)) {
    if (line.trimEnd() === '---') break;
    const m = /^([a-z_]+):[ \t]*(.*)$/.exec(line.trimEnd());
    if (!m) continue;
    const key = m[1]!;
    let val = m[2]!.trim();
    if (val.startsWith('"')) {
      try {
        val = String(JSON.parse(val));
      } catch {
        val = val.replace(/^"|"$/g, '');
      }
    } else if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) val = val.slice(1, -1);
    if (key === 'titulo') out.titulo = val;
    else if (key === 'resumo') out.resumo = val;
    else if (key === 'origem') out.origem = val;
    else if (key === 'jarbas') out.jarbas = val === 'true';
  }
  return out;
}
