import { createHash } from 'node:crypto';
import {
  SKILL_DESCRIPTION_MAX,
  SKILL_DESCRIPTION_MAX_DOWNLOADED,
  SKILL_FILES_MAX,
  SKILL_MD_LINES_MAX,
  SKILL_MD_MAX,
  SKILL_NAME_RE,
  SKILL_PACKAGE_MAX,
  SKILL_PATH_DEPTH_MAX,
  type SkillOrigin,
} from '@jarbas/protocol';

/*
 * Front 4, the center of the skills' security (pure, no I/O, no dependency beyond node:crypto). For EVERY origin the
 * daemon does not copy a skill's frontmatter: it REWRITES it from an allowlist (D6). What cannot be normalized (hooks,
 * allowed-tools, a shell escape, hidden characters, executables, odd paths) is refused as a whole, with a PT-BR reason
 * and a fixed code. The YAML read here is a small subset on purpose: better to refuse a legitimate skill than to misread.
 */

export type SkillFormatCode =
  | 'forbidden_field'
  | 'shell_injection'
  | 'file_reference'
  | 'nested_skill'
  | 'plugin_variable'
  | 'invisible_chars'
  | 'too_large'
  | 'too_many_files'
  | 'bad_path'
  | 'executable_file'
  | 'file_type'
  | 'symlink'
  | 'submodule'
  | 'bad_yaml'
  | 'bad_name'
  | 'bad_field'
  | 'no_skill_md'
  | 'empty_body';

export class SkillFormatError extends Error {
  constructor(
    readonly code: SkillFormatCode,
    message: string,
  ) {
    super(message);
    this.name = 'SkillFormatError';
  }
}

export interface SkillFileInput {
  /** Relative to the skill folder, `/` separators. */
  path: string;
  content: string;
  /** Git tree mode when known: `120000` symlink and `160000` submodule are refused. */
  mode?: string;
}
export interface SkillBundleInput {
  /** The folder name: it becomes the skill's name, whatever the frontmatter says. */
  name: string;
  files: SkillFileInput[];
}
export interface SkillPackageFile {
  path: string;
  content: string;
}
/** The normalized package: what the preview shows, what the hash covers, what lands on disk. */
export interface SkillPackage {
  name: string;
  /** All files (SKILL.md included), LF line endings, sorted by path. */
  files: SkillPackageFile[];
}
export type NormalizeResult =
  | { ok: true; pkg: SkillPackage; removed: string[]; warnings: string[] }
  | { ok: false; code: SkillFormatCode; reason: string };

export type FrontmatterValue = string | boolean | string[] | null;
export interface ParsedSkillMd {
  /** Top-level keys in file order; a nested block (Hermes `metadata`) is kept as `null` (it is never read). */
  frontmatter: Record<string, FrontmatterValue>;
  body: string;
}

const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;
const ARG_ID = /^[a-z][a-z0-9_]{0,19}$/;
const WHEN_MAX = 300;
const HINT_MAX = 80;
const ARGS_MAX = 5;
/** Fields whose presence refuses the whole skill (they widen what a skill may do). Compared with `_` read as `-`, case-folded. */
const FORBIDDEN_FIELDS = new Set(['hooks', 'allowed-tools', 'disallowed-tools', 'shell', 'context', 'agent', 'model', 'effort', 'paths', 'background']);
const RESERVED_WIN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
/** A relative path inside a skill folder (the protocol's SkillFileEntry takes 200). */
const PATH_MAX = 200;
/** True for a name Windows reserves (CON, NUL, COM1…): never a skill name nor a file name. */
export const isReservedWindowsName = (name: string): boolean => RESERVED_WIN.test(name.split('.')[0]!);
const EXEC_EXT = new Set(['py', 'sh', 'ps1', 'bat', 'cmd', 'js', 'mjs', 'cjs', 'ts', 'exe', 'dll', 'com', 'msi', 'vbs', 'wsf', 'jar', 'zip', 'gz', 'tar', 'tgz', '7z', 'rar', 'bin', 'so', 'dylib', 'lnk', 'scr', 'rb', 'pl', 'php']);
const EXEC_DIRS = new Set(['scripts', 'bin']);
/** Controls (except \n and \t), bidi/format/zero-width, line and paragraph separators, private use, lone surrogates. */
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]|[\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}]/u;

const fail = (code: SkillFormatCode, reason: string): never => {
  throw new SkillFormatError(code, reason);
};
/** A field or file name echoed in a message: only safe characters, short. */
const safe = (s: string): string => s.replace(/[^A-Za-z0-9._/-]/g, '?').slice(0, 40);
const lf = (s: string): string => s.replace(/\r\n/g, '\n');

/** True when the text carries something a person cannot see or a control character (CRLF already folded to LF). */
export function hasHiddenChars(text: string): boolean {
  return HIDDEN.test(text) || text.includes('\r');
}

/** `!` immediately followed by a backtick ANYWHERE (Claude Code runs it as a shell command; where it starts is not ours to guess), or a ```! block. */
export function hasShellEscape(text: string): boolean {
  return text.includes('!`') || text.includes('```!');
}

/** An `@` file reference (`@~/x`, `@./x`, `@/x`, `@dir/x`, `@x.md`): Claude Code may inline the file, so a skill never carries one. */
export function hasFileReference(text: string): boolean {
  return /(?:^|\s)@[~./\\A-Za-z]/m.test(text);
}

/* ------------------------------------------------------------------ frontmatter (YAML subset) */

function parseQuoted(v: string, line: number): { value: string; rest: string } {
  const q = v[0]!;
  let out = '';
  for (let i = 1; i < v.length; i++) {
    const c = v[i]!;
    if (q === '"' && c === '\\') {
      const n = v[i + 1];
      if (n === '"' || n === '\\') {
        out += n;
        i++;
        continue;
      }
      return fail('bad_yaml', `YAML não suportado na linha ${line}: sequência de escape`);
    }
    if (c === q) {
      if (q === "'" && v[i + 1] === "'") {
        out += "'";
        i++;
        continue;
      }
      return { value: out, rest: v.slice(i + 1) };
    }
    out += c;
  }
  return fail('bad_yaml', `YAML inválido na linha ${line}: aspas sem fechamento`);
}

const onlyComment = (rest: string): boolean => rest.trim() === '' || /^\s+#/.test(rest);

function parsePlain(v: string, line: number): string | boolean | null {
  const t = v.replace(/\s+#.*$/, '').trim();
  if (/:(?:\s|$)/.test(t)) return fail('bad_yaml', `YAML inválido na linha ${line}: dois-pontos dentro do valor (use aspas)`);
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t === 'null' || t === '~' || t === '') return null;
  return t;
}

function parseScalar(raw: string, line: number): string | boolean | null {
  const v = raw.trim();
  if (v === '') return null;
  if (/^[|>{%@`&*!]/.test(v)) return fail('bad_yaml', `YAML não suportado na linha ${line}: bloco, mapa em linha, âncora, alias ou tag`);
  if (v[0] === '"' || v[0] === "'") {
    const { value, rest } = parseQuoted(v, line);
    if (!onlyComment(rest)) return fail('bad_yaml', `YAML inválido na linha ${line}: texto depois das aspas`);
    return value;
  }
  if (v[0] === '[') return fail('bad_yaml', `YAML inválido na linha ${line}: lista inesperada`);
  return parsePlain(v, line);
}

function parseFlowList(raw: string, line: number): string[] {
  const v = raw.trim();
  const items: string[] = [];
  let i = 1;
  for (;;) {
    while (v[i] === ' ') i++;
    if (v[i] === ']') {
      i++;
      break;
    }
    if (i >= v.length) return fail('bad_yaml', `YAML inválido na linha ${line}: lista sem fechamento`);
    if (v[i] === '"' || v[i] === "'") {
      const { value, rest } = parseQuoted(v.slice(i), line);
      items.push(value);
      i = v.length - rest.length;
    } else {
      let j = i;
      while (j < v.length && v[j] !== ',' && v[j] !== ']') j++;
      const item = v.slice(i, j).trim();
      if (item === '' || /[[{}]/.test(item) || /^[&*!|>]/.test(item) || /:(?:\s|$)/.test(item)) return fail('bad_yaml', `YAML não suportado na linha ${line}: item de lista`);
      items.push(item);
      i = j;
    }
    while (v[i] === ' ') i++;
    if (v[i] === ',') {
      i++;
      continue;
    }
    if (v[i] === ']') {
      i++;
      break;
    }
    return fail('bad_yaml', `YAML inválido na linha ${line}: lista`);
  }
  if (!onlyComment(v.slice(i))) return fail('bad_yaml', `YAML inválido na linha ${line}: texto depois da lista`);
  return items;
}

interface Entry {
  key: string;
  line: number;
  inline: string;
  block: { line: number; text: string }[];
}

/**
 * Splits `---`-delimited frontmatter from the body and reads it. Only the first line may open it; one nested block is
 * tolerated for a key the allowlist drops (it is never interpreted), everything else outside the subset is an error.
 */
export function parseSkillMd(raw: string): ParsedSkillMd {
  const text = lf(raw);
  const lines = text.split('\n');
  if (lines[0] === undefined || !/^---[ \t]*$/.test(lines[0])) return fail('bad_yaml', 'o SKILL.md precisa começar com `---` na primeira linha');
  let close = -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^---[ \t]*$/.test(lines[i]!)) {
      close = i;
      break;
    }
  }
  if (close < 0) return fail('bad_yaml', 'o frontmatter do SKILL.md não tem a linha `---` de fechamento');

  const entries: Entry[] = [];
  for (let i = 1; i < close; i++) {
    const line = lines[i]!;
    const n = i + 1;
    if (line.trim() === '' || /^\s*#/.test(line)) continue;
    if (/^[ ]*\t/.test(line)) return fail('bad_yaml', `YAML inválido na linha ${n}: tabulação na indentação`);
    if (/^\s/.test(line)) {
      const cur = entries[entries.length - 1];
      if (!cur) return fail('bad_yaml', `YAML inválido na linha ${n}: indentação sem chave`);
      cur.block.push({ line: n, text: line });
      continue;
    }
    const m = /^([^:\s][^:]*?):(?:[ ]+(.*))?$/.exec(line);
    if (!m || !FIELD_NAME.test(m[1]!)) return fail('bad_yaml', `YAML não suportado na linha ${n}: esperava \`chave: valor\``);
    entries.push({ key: m[1]!, line: n, inline: m[2] ?? '', block: [] });
  }

  const frontmatter: Record<string, FrontmatterValue> = {};
  const seen = new Set<string>();
  for (const e of entries) {
    const canon = canonicalKey(e.key);
    if (seen.has(canon)) return fail('bad_yaml', `chave repetida na linha ${e.line}: ${safe(e.key)}`);
    seen.add(canon);
    frontmatter[e.key] = entryValue(e);
  }
  return { frontmatter, body: lines.slice(close + 1).join('\n') };
}

function entryValue(e: Entry): FrontmatterValue {
  const inline = e.inline.trim();
  if (e.block.length === 0) {
    if (inline.startsWith('[')) return parseFlowList(inline, e.line);
    const v = parseScalar(inline, e.line);
    return v;
  }
  if (inline !== '' && !inline.startsWith('#')) return fail('bad_yaml', `YAML não suportado na linha ${e.line}: valor e bloco juntos`);
  // a block list of plain items (`  - item`); any other block is opaque (read as null: it can only belong to a dropped field)
  if (e.block.every((b) => /^[ ]+-[ ]+\S/.test(b.text))) {
    return e.block.map((b) => {
      const v = parseScalar(b.text.replace(/^[ ]+-[ ]+/, ''), b.line);
      return v === null ? '' : String(v);
    });
  }
  return null;
}

function canonicalKey(key: string): string {
  return key.toLowerCase().replace(/_/g, '-');
}

/* ------------------------------------------------------------------ compose */

export interface ComposeInput {
  name: string;
  description: string;
  body: string;
  /** "Pode ser usada sozinha pelo agente": true omits `disable-model-invocation: true`. */
  automatic: boolean;
  whenToUse?: string | undefined;
  argumentHint?: string | undefined;
  arguments?: readonly string[] | undefined;
}

const dq = (s: string): string => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/**
 * The Jarbas' own SKILL.md: the frontmatter is built here from the allowlist (a proposal's model only ever supplied the
 * body), the body follows as plain text with one trailing newline.
 */
export function composeSkillMd(i: ComposeInput): string {
  const head = ['---', `name: ${i.name}`, `description: ${dq(i.description)}`];
  if (i.whenToUse !== undefined) head.push(`when_to_use: ${dq(i.whenToUse)}`);
  if (i.argumentHint !== undefined) head.push(`argument-hint: ${dq(i.argumentHint)}`);
  if (i.arguments !== undefined && i.arguments.length > 0) head.push(`arguments: [${i.arguments.join(', ')}]`);
  if (!i.automatic) head.push('disable-model-invocation: true');
  head.push('---');
  return `${head.join('\n')}\n${lf(i.body).replace(/\s+$/, '')}\n`;
}

/* ------------------------------------------------------------------ hash */

/**
 * SHA-256 of the package: name and, per file sorted by path, a length-prefixed path and content (so no two different
 * packages share a byte stream); CRLF and LF hash the same.
 */
export function hashPackage(pkg: SkillPackage): string {
  const h = createHash('sha256');
  h.update('jarbas-skill-v1\n');
  h.update(`${Buffer.byteLength(pkg.name)}:${pkg.name}\n`);
  const files = [...pkg.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const f of files) {
    const content = lf(f.content);
    h.update(`F ${Buffer.byteLength(f.path)} ${Buffer.byteLength(content)}\n`);
    h.update(f.path);
    h.update(content);
    h.update('\n');
  }
  return h.digest('hex');
}
export const shortSha = (sha256: string): string => sha256.slice(0, 12);
export const packageBytes = (pkg: SkillPackage): number => pkg.files.reduce((n, f) => n + Buffer.byteLength(f.content), 0);

/* ------------------------------------------------------------------ normalize */

function checkPath(path: string): void {
  if (path === '' || path.startsWith('/') || /[\\:]/.test(path) || /[\u0000-\u001f]/.test(path)) return fail('bad_path', `caminho recusado: ${safe(path)}`);
  if (path.length > PATH_MAX) return fail('bad_path', `caminho longo demais (máximo ${PATH_MAX}): ${safe(path)}`);
  const segs = path.split('/');
  if (segs.length - 1 > SKILL_PATH_DEPTH_MAX) return fail('bad_path', `caminho com pastas demais (máximo ${SKILL_PATH_DEPTH_MAX}): ${safe(path)}`);
  for (const s of segs) {
    if (s === '' || s === '.' || s === '..') return fail('bad_path', `caminho recusado: ${safe(path)}`);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s) || /[. ]$/.test(s)) return fail('bad_path', `nome de arquivo recusado: ${safe(path)}`);
    if (RESERVED_WIN.test(s.split('.')[0]!)) return fail('bad_path', `nome reservado do Windows: ${safe(path)}`);
  }
}

function checkFileKind(path: string, mode: string | undefined): void {
  if (mode === '120000') return fail('symlink', `link simbólico recusado: ${safe(path)}`);
  if (mode === '160000') return fail('submodule', `submódulo recusado: ${safe(path)}`);
  const segs = path.split('/');
  const base = segs[segs.length - 1]!;
  const ext = base.includes('.') ? base.slice(base.lastIndexOf('.') + 1).toLowerCase() : '';
  if (segs.slice(0, -1).some((s) => EXEC_DIRS.has(s.toLowerCase())) || EXEC_EXT.has(ext)) {
    return fail('executable_file', `a skill usa scripts ou arquivos executáveis (${safe(path)}); não suportado nesta versão`);
  }
  if (path !== 'SKILL.md' && ext !== 'md' && ext !== 'txt') return fail('file_type', `só arquivos .md e .txt são aceitos além do SKILL.md: ${safe(path)}`);
}

const strVal = (v: FrontmatterValue | undefined, max: number, what: string): string | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || v.trim() === '') return fail('bad_field', `${what} inválido`);
  if (v.length > max) return fail('bad_field', `${what} acima do limite de ${max} caracteres`);
  return v.trim();
};

/**
 * D6 + D7 in full: validates a bundle (any origin) and returns the package the daemon would install, or the first
 * reason it cannot. Deterministic and idempotent: normalizing the result again gives the same package.
 */
export function normalizeSkill(input: SkillBundleInput, opts: { origin: SkillOrigin; automatic?: boolean }): NormalizeResult {
  try {
    return normalize(input, opts);
  } catch (err) {
    if (err instanceof SkillFormatError) return { ok: false, code: err.code, reason: err.message };
    throw err;
  }
}

function normalize(input: SkillBundleInput, opts: { origin: SkillOrigin; automatic?: boolean }): NormalizeResult {
  if (!SKILL_NAME_RE.test(input.name) || RESERVED_WIN.test(input.name)) return fail('bad_name', 'nome de skill inválido: minúsculas, números e hífen (2 a 40), sem nome reservado do Windows');
  if (input.files.length > SKILL_FILES_MAX) return fail('too_many_files', `arquivos demais (máximo ${SKILL_FILES_MAX})`);
  const seenPaths = new Set<string>();
  let total = 0;
  for (const f of input.files) {
    checkPath(f.path);
    const lower = f.path.toLowerCase();
    if (seenPaths.has(lower)) return fail('bad_path', `arquivo repetido: ${safe(f.path)}`);
    seenPaths.add(lower);
    checkFileKind(f.path, f.mode);
    if (f.path !== 'SKILL.md' && f.path.split('/').pop()!.toLowerCase() === 'skill.md') return fail('nested_skill', `a skill tem outra skill dentro (${safe(f.path)}): não suportado`);
    total += Buffer.byteLength(f.content);
  }
  if (total > SKILL_PACKAGE_MAX) return fail('too_large', `pacote acima de ${SKILL_PACKAGE_MAX / 1024} KB`);

  const files: SkillPackageFile[] = [];
  for (const f of input.files) {
    const content = lf(f.content);
    if (hasHiddenChars(content)) return fail('invisible_chars', `caracteres invisíveis, de controle ou bidirecionais em ${safe(f.path)}`);
    if (hasShellEscape(content)) return fail('shell_injection', `comando de shell embutido (\`!\` + crase) em ${safe(f.path)}`);
    if (hasFileReference(content)) return fail('file_reference', `referência a arquivo (@caminho) em ${safe(f.path)}: o agente poderia incluir um arquivo do computador; tire o @`);
    if (content.includes('CLAUDE_PLUGIN_')) return fail('plugin_variable', `variável de plugin (CLAUDE_PLUGIN_…) em ${safe(f.path)}`);
    files.push({ path: f.path, content });
  }
  const main = files.find((f) => f.path === 'SKILL.md');
  if (!main) return fail('no_skill_md', 'a skill não tem SKILL.md na raiz');
  if (Buffer.byteLength(main.content) > SKILL_MD_MAX) return fail('too_large', `SKILL.md acima de ${SKILL_MD_MAX / 1024} KB`);
  if (main.content.replace(/\n$/, '').split('\n').length > SKILL_MD_LINES_MAX) return fail('too_large', `SKILL.md com mais de ${SKILL_MD_LINES_MAX} linhas`);

  const { frontmatter: fm, body } = parseSkillMd(main.content);
  const removed: string[] = [];
  const warnings: string[] = [];
  const known: Record<string, string> = {};
  for (const [key, value] of Object.entries(fm)) {
    const canon = canonicalKey(key);
    if (FORBIDDEN_FIELDS.has(canon)) return fail('forbidden_field', `campo não permitido no frontmatter: ${safe(key)}`);
    if (canon === 'user-invocable') {
      if (value === false) return fail('forbidden_field', 'campo não permitido no frontmatter: user-invocable: false');
      removed.push(`campo removido: ${safe(key)}`);
      continue;
    }
    const target = KNOWN[canon];
    if (target === undefined) {
      removed.push(`campo removido: ${safe(key)}`);
      continue;
    }
    known[target] = key;
  }
  const get = (t: string): FrontmatterValue | undefined => (known[t] !== undefined ? fm[known[t]!] : undefined);

  const nameField = get('name');
  if (typeof nameField === 'string' && nameField !== input.name) warnings.push(`o nome do original foi trocado pelo nome da pasta: ${input.name}`);
  const dmax = opts.origin === 'propria' || opts.origin === 'proposta' ? SKILL_DESCRIPTION_MAX : SKILL_DESCRIPTION_MAX_DOWNLOADED;
  const description = strVal(get('description'), dmax, 'description');
  if (description === undefined) return fail('bad_field', 'a skill não tem `description`');
  const whenToUse = strVal(get('when_to_use'), WHEN_MAX, 'when_to_use');
  const argumentHint = strVal(get('argument-hint'), HINT_MAX, 'argument-hint');
  let args: string[] | undefined;
  const argsRaw = get('arguments');
  if (argsRaw !== undefined && argsRaw !== null) {
    const list = Array.isArray(argsRaw) ? argsRaw : typeof argsRaw === 'string' ? argsRaw.split(/\s+/).filter((x) => x !== '') : null;
    if (list === null || list.length > ARGS_MAX || list.some((a) => !ARG_ID.test(a)) || new Set(list).size !== list.length) {
      return fail('bad_field', `arguments inválido (até ${ARGS_MAX} identificadores minúsculos, ex.: issue, branch)`);
    }
    if (list.length > 0) args = list;
  }
  const dmi = get('disable-model-invocation');
  const automatic = opts.automatic === true;
  if (dmi !== undefined && dmi !== null && dmi !== !automatic) {
    // the original's choice is not trusted: the Jarbas decides (D2)
    removed.push('disable-model-invocation: decidido pelo Jarbas (padrão: o agente não usa a skill sozinho)');
  }
  if (body.trim() === '') return fail('empty_body', 'a skill não tem texto de instruções depois do frontmatter');

  const skillMd = composeSkillMd({ name: input.name, description, body, automatic, whenToUse, argumentHint, arguments: args });
  // compose may add a closing newline or tighten spacing: the limits hold for what is actually installed
  if (Buffer.byteLength(skillMd) > SKILL_MD_MAX || skillMd.replace(/\n$/, '').split('\n').length > SKILL_MD_LINES_MAX) return fail('too_large', 'SKILL.md acima do limite depois de normalizado');
  const out = files.map((f) => (f.path === 'SKILL.md' ? { path: 'SKILL.md', content: skillMd } : f)).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { ok: true, pkg: { name: input.name, files: out }, removed, warnings };
}

const KNOWN: Record<string, string> = {
  name: 'name',
  description: 'description',
  'when-to-use': 'when_to_use',
  'argument-hint': 'argument-hint',
  arguments: 'arguments',
  'disable-model-invocation': 'disable-model-invocation',
};
