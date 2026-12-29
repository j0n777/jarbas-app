import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type AuditActor, type SkillBundleInput, type SkillRepo, type SkillSourceRepo, SkillSourceError, parseSkillMd } from '@jarbas/core';
import {
  SKILL_FILES_MAX,
  SKILL_MD_MAX,
  SKILL_NAME_RE,
  SKILL_PACKAGE_MAX,
  SKILL_PATH_DEPTH_MAX,
  isOpenClawSource,
  type SkillBrowseResult,
  type SkillNoUpdate,
  type SkillPreview,
  type SkillSource,
  type SkillSourceRecord,
} from '@jarbas/protocol';
import { SkillError, type SkillService } from './skill-service';

/*
 * Front 4, Task 9: where a skill may come from besides the Jarbas itself. Only ever by the user's click in the interface (no
 * timer, no start-up fetch, nothing from the brain); the list of sources is the user's and starts empty.
 *  - GitHub: no token, no cookie; only api.github.com and raw.githubusercontent.com, https, every redirect refused, size caps
 *    while downloading, the ref resolved to a commit SHA and everything read by that SHA. One request per click, never a loop.
 *  - Hermes: the skills folder of the local Hermes, read-only, confined, no symlinks, the `hermes` program is never run.
 * What is fetched is data: it goes through the same preview (the whole normalized text, the diff) and click as any skill.
 * Audit: `skill_fetch {source, files, bytes, ok | codigo}`; never a name, an owner/repo or a text.
 */

export const GITHUB_HOSTS: ReadonlySet<string> = new Set(['api.github.com', 'raw.githubusercontent.com']);
const TIMEOUT_MS = 15_000;
const COMMIT_MAX = 1024 * 1024;
const TREE_MAX = 8 * 1024 * 1024;
const CANDIDATES_MAX = 200;
const BROWSE_FETCH_MAX = 50;
/** A truncated repository's search opens at most this many owner directories (one request each). */
const OWNERS_MAX = 5;
const TREE_CACHE_MAX = 40;
/** How many resolved commits of a source stay acceptable for a preview (the newest ones). */
const RESOLVED_KEEP = 5;
const SHA40 = /^[0-9a-f]{40}$/;
/** v1 carries text only: SKILL.md plus .md / .txt references. Anything else is "uses scripts". */
const TEXT_FILE = /\.(md|txt)$/i;
const NO_SCRIPTS = 'esta skill usa arquivos que não são texto (scripts, binários): não suportado nesta versão';

export type FetchLike = (url: string, init: { redirect: 'manual'; signal: AbortSignal; headers: Record<string, string> }) => Promise<Response>;

export interface SkillSourcesOptions {
  sources: SkillSourceRepo;
  skills: SkillRepo;
  service: SkillService;
  audit(actor: AuditActor, action: string, detail: Record<string, unknown>): void;
  /** Tests: a fake. Default: the global fetch (looked up at each call). */
  fetch?: FetchLike;
  /** Tests: the Hermes home (default: `HERMES_HOME` of the daemon's own environment, else `~/.hermes`). */
  hermesHome?: () => string;
}

interface TreeEntry {
  path: string;
  mode: string;
  type: string;
  size: number;
  /** The object's SHA (a tree entry's, for walking one directory at a time). */
  sha?: string;
}

/** True for a path the tree must not carry into a skill folder (`..`, backslash, drive, absolute, empty segment). */
const unsafePath = (p: string): boolean => p === '' || p.startsWith('/') || p.includes('\\') || p.includes(':') || p.split('/').some((s) => s === '' || s === '.' || s === '..') || [...p].some((c) => c.charCodeAt(0) < 32);
const encPath = (p: string): string => p.split('/').map(encodeURIComponent).join('/');
const sha1 = (s: string): string => createHash('sha1').update(s).digest('hex');
const label = (owner: string, repo: string, sha: string): string => `${owner}/${repo}@${sha.slice(0, 12)}`;

function descriptionOf(text: string): string {
  try {
    const d = parseSkillMd(text).frontmatter.description;
    return typeof d === 'string' ? d.replace(/\s+/g, ' ').trim().slice(0, 1000) : '';
  } catch {
    return '';
  }
}

export class SkillSources {
  readonly #o: SkillSourcesOptions;
  readonly #fetch: FetchLike;
  /** Trees by `owner/repo@sha`: a commit never changes, so this saves the 60-an-hour quota while the dialog is open. */
  readonly #trees = new Map<string, TreeEntry[]>();
  /** Keys of #trees whose listing GitHub cut short. */
  readonly #truncated = new Set<string>();
  /** The commit SHAs this daemon itself resolved from each source's ref (source id → newest last): the only ones a preview accepts. */
  readonly #resolved = new Map<number, string[]>();

  constructor(o: SkillSourcesOptions) {
    this.#o = o;
    this.#fetch = o.fetch ?? ((url, init) => globalThis.fetch(url, init));
  }

  // ------------------------------------------------------------------ the user's list

  list(): SkillSourceRecord[] {
    return this.#o.sources.list();
  }

  add(source: SkillSource): SkillSourceRecord {
    try {
      const rec = this.#o.sources.add(source);
      this.#o.audit('user', 'skill_source_add', { kind: rec.kind });
      return rec;
    } catch (err) {
      if (err instanceof SkillSourceError) throw new SkillError(`source_${err.code}`, err.message);
      throw err;
    }
  }

  remove(id: number): null {
    if (!this.#o.sources.remove(id)) throw new SkillError('source_unknown', 'fonte desconhecida');
    this.#o.audit('user', 'skill_source_remove', {});
    return null;
  }

  #source(id: number): SkillSourceRecord {
    const s = this.#o.sources.get(id);
    if (!s) throw new SkillError('source_unknown', 'fonte desconhecida');
    return s;
  }

  // ------------------------------------------------------------------ browse and preview

  async browse(sourceId: number, query?: string): Promise<SkillBrowseResult> {
    const s = this.#source(sourceId);
    return this.#audited(s.kind, async () => (s.kind === 'github' ? this.#browseGithub(s, query) : this.#browseHermes(query)), (r) => ({ files: r.items.length, bytes: 0 }));
  }

  async previewFromSource(q: { sourceId: number; path: string; commitSha: string }): Promise<SkillPreview> {
    const s = this.#source(q.sourceId);
    return this.#audited(
      s.kind,
      async () => {
        if (s.kind === 'github') {
          // a commit the client names is trusted only when this daemon resolved it from the source's ref (a browse or update check
          // before, or the ref as it is right now): a SHA from anywhere else in the repository (or a fork's network) is never previewed
          if (!SHA40.test(q.commitSha)) throw new SkillError('bad_sha', 'commit inválido');
          if (!(this.#resolved.get(s.id) ?? []).includes(q.commitSha) && (await this.#resolveRef(s)) !== q.commitSha) throw new SkillError('sha_unknown', 'esse commit não veio da fonte: abra a busca de novo');
          const { bundle, sha } = await this.#githubBundle(s, q.path, q.commitSha);
          return { preview: this.#o.service.previewFromBundle({ bundle, origin: 'github', source: { kind: 'github', id: s.id, refSha: sha, label: label(s.owner!, s.repo!, sha) } }), bundle };
        }
        const bundle = this.#hermesBundle(q.path);
        return { preview: this.#o.service.previewFromBundle({ bundle, origin: 'hermes', source: { kind: 'hermes', id: s.id, refSha: null, label: 'Hermes' } }), bundle };
      },
      (r) => ({ files: r.bundle.files.length, bytes: r.bundle.files.reduce((n, f) => n + Buffer.byteLength(f.content), 0) }),
    ).then((r) => r.preview);
  }

  /**
   * "Verificar atualização" (the skill's button, GitHub only): the ref is resolved again; the same commit, or a package that
   * normalizes to the installed bytes, is "sem novidade"; otherwise the preview with the diff (the same click flow as any install).
   */
  async checkUpdate(name: string): Promise<SkillPreview | SkillNoUpdate> {
    const rec = this.#o.service.record(name);
    if (!rec) throw new SkillError('skill_unknown', 'skill desconhecida');
    if (rec.sourceKind !== 'github' || rec.sourceId === null) throw new SkillError('not_github', 'só skills baixadas do GitHub têm atualização');
    const s = this.#o.sources.get(rec.sourceId);
    if (!s || s.kind !== 'github') throw new SkillError('source_unknown', 'a fonte desta skill não está mais na lista: adicione-a de novo');
    return this.#audited(
      'github',
      async () => {
        const sha = await this.#resolveRef(s);
        if (sha === rec.sourceRefSha) return { out: { semNovidade: true } as SkillNoUpdate, files: 0, bytes: 0 };
        const entries = await this.#tree(s, sha);
        const dirs = this.#candidates(entries).filter((c) => c.dir.split('/').pop() === name);
        if (dirs.length === 0) throw new SkillError('skill_gone', 'a skill não existe mais nesse repositório');
        if (dirs.length > 1) throw new SkillError('skill_ambiguous', 'há mais de uma skill com esse nome no repositório: instale pela busca');
        const { bundle } = await this.#githubBundle(s, `${dirs[0]!.dir}/SKILL.md`, sha);
        const preview = this.#o.service.previewFromBundle({ bundle, origin: 'github', source: { kind: 'github', id: s.id, refSha: sha, label: label(s.owner!, s.repo!, sha) } });
        const bytes = bundle.files.reduce((n, f) => n + Buffer.byteLength(f.content), 0);
        if (preview.contentSha256 === rec.contentSha) return { out: { semNovidade: true } as SkillNoUpdate, files: bundle.files.length, bytes };
        return { out: preview, files: bundle.files.length, bytes };
      },
      (r) => ({ files: r.files, bytes: r.bytes }),
    ).then((r) => r.out);
  }

  /** One audit line per fetch click: counts and codes only. Refusals keep their message (they hold nothing from the source). */
  async #audited<T>(source: 'github' | 'hermes', fn: () => Promise<T>, counts: (r: T) => { files: number; bytes: number }): Promise<T> {
    try {
      const r = await fn();
      const c = counts(r);
      this.#o.audit('user', 'skill_fetch', { source, files: c.files, bytes: c.bytes, ok: true });
      return r;
    } catch (err) {
      this.#o.audit('user', 'skill_fetch', { source, files: 0, bytes: 0, ok: false, codigo: err instanceof SkillError ? err.code : 'erro' });
      throw err;
    }
  }

  // ------------------------------------------------------------------ GitHub

  /** One GET: https, a fixed host, no redirect (any 3xx is an error), a timeout and a byte cap enforced while reading. */
  async #get(url: string, maxBytes: number): Promise<{ bytes: Uint8Array; headers: Headers }> {
    const u = new URL(url);
    if (u.protocol !== 'https:' || !GITHUB_HOSTS.has(u.hostname) || u.port !== '' || u.username !== '' || u.password !== '') throw new SkillError('net_host', 'endereço fora da lista permitida');
    let res: Response;
    try {
      res = await this.#fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { 'User-Agent': 'Jarbas-skills', Accept: 'application/vnd.github+json' } });
    } catch {
      throw new SkillError('net_failed', 'não foi possível falar com o GitHub (rede ou tempo esgotado)');
    }
    if (res.status >= 300 && res.status < 400) throw new SkillError('net_redirect', 'o GitHub respondeu com um redirecionamento: recusado');
    if (res.status === 403 || res.status === 429) {
      const reset = Number(res.headers.get('x-ratelimit-reset'));
      const when = Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : 'mais tarde';
      throw new SkillError('net_rate', `limite de requisições do GitHub; tente depois de ${when}`);
    }
    if (res.status === 404) throw new SkillError('net_not_found', 'não encontrado no GitHub (repositório, ref ou arquivo)');
    if (res.status < 200 || res.status >= 300) throw new SkillError('net_status', 'o GitHub recusou o pedido');
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) throw new SkillError('net_too_big', 'resposta grande demais: interrompida');
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = res.body?.getReader();
    if (!reader) {
      const all = new Uint8Array(await res.arrayBuffer());
      if (all.byteLength > maxBytes) throw new SkillError('net_too_big', 'resposta grande demais: interrompida');
      return { bytes: all, headers: res.headers };
    }
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new SkillError('net_too_big', 'resposta grande demais: interrompida');
      }
      chunks.push(value);
    }
    return { bytes: Buffer.concat(chunks), headers: res.headers };
  }

  async #json(url: string, max: number): Promise<unknown> {
    const { bytes } = await this.#get(url, max);
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      throw new SkillError('net_bad_json', 'resposta inesperada do GitHub');
    }
  }

  async #resolveRef(s: SkillSourceRecord): Promise<string> {
    const sha = await this.#resolveRefUnchecked(s);
    const seen = (this.#resolved.get(s.id) ?? []).filter((x) => x !== sha);
    this.#resolved.set(s.id, [...seen, sha].slice(-RESOLVED_KEEP));
    return sha;
  }

  async #resolveRefUnchecked(s: SkillSourceRecord): Promise<string> {
    const body = (await this.#json(`https://api.github.com/repos/${encodeURIComponent(s.owner!)}/${encodeURIComponent(s.repo!)}/commits/${encPath(s.ref!)}`, COMMIT_MAX)) as { sha?: unknown };
    if (typeof body?.sha !== 'string' || !SHA40.test(body.sha)) throw new SkillError('net_bad_json', 'resposta inesperada do GitHub');
    return body.sha;
  }

  async #tree(s: SkillSourceRecord, sha: string): Promise<TreeEntry[]> {
    const t = await this.#treeAny(s, sha, true);
    if (t.truncated) throw new SkillError('tree_truncated', 'repositório grande demais para listar');
    return t.entries;
  }

  /**
   * One tree object (a commit SHA also works), recursive or one level. Cached by SHA (an object never changes), which is also
   * what keeps a huge repository inside the 60-an-hour quota while the dialog is open.
   */
  async #treeAny(s: SkillSourceRecord, sha: string, recursive: boolean): Promise<{ entries: TreeEntry[]; truncated: boolean }> {
    const key = `${s.owner}/${s.repo}@${sha}${recursive ? '' : ':1'}`;
    const hit = this.#trees.get(key);
    if (hit) return { entries: hit, truncated: this.#truncated.has(key) };
    const body = (await this.#json(`https://api.github.com/repos/${encodeURIComponent(s.owner!)}/${encodeURIComponent(s.repo!)}/git/trees/${sha}${recursive ? '?recursive=1' : ''}`, TREE_MAX)) as { truncated?: unknown; tree?: unknown };
    if (!Array.isArray(body?.tree)) throw new SkillError('net_bad_json', 'resposta inesperada do GitHub');
    const entries: TreeEntry[] = [];
    for (const e of body.tree as Record<string, unknown>[]) {
      if (typeof e?.path !== 'string' || typeof e.mode !== 'string' || typeof e.type !== 'string') continue;
      // symlinks (120000) and submodules (160000) are not skills' content: they are never listed or read
      if (e.mode === '120000' || e.mode === '160000') continue;
      entries.push({ path: e.path, mode: e.mode, type: e.type, size: typeof e.size === 'number' ? e.size : 0, ...(typeof e.sha === 'string' && SHA40.test(e.sha) ? { sha: e.sha } : {}) });
    }
    const truncated = body.truncated === true;
    this.#trees.set(key, entries);
    if (truncated) this.#truncated.add(key);
    while (this.#trees.size > TREE_CACHE_MAX) {
      const old = this.#trees.keys().next().value as string;
      this.#trees.delete(old);
      this.#truncated.delete(old);
    }
    return { entries, truncated };
  }

  /** The entries of one directory (`skills/<owner>/<skill>`) at a commit, walking one level at a time: for a repository whose full tree is truncated. */
  async #dirEntries(s: SkillSourceRecord, commitSha: string, dir: string): Promise<TreeEntry[]> {
    const full = await this.#treeAny(s, commitSha, true);
    if (!full.truncated) return full.entries.filter((e) => e.path.startsWith(`${dir}/`) && e.type === 'blob');
    let at = commitSha;
    for (const seg of dir.split('/')) {
      const level = await this.#treeAny(s, at, false);
      const next = level.entries.find((e) => e.path === seg && e.type === 'tree' && e.sha !== undefined);
      if (!next) throw new SkillError('skill_gone', 'a skill não existe nesse commit');
      at = next.sha!;
    }
    const sub = await this.#treeAny(s, at, true);
    if (sub.truncated) throw new SkillError('tree_truncated', 'a pasta da skill é grande demais para listar');
    return sub.entries.filter((e) => e.type === 'blob').map((e) => ({ ...e, path: `${dir}/${e.path}` }));
  }

  /** The folders with a SKILL.md (a name the Jarbas accepts, at most 4 folders deep, at most 200). */
  #candidates(entries: readonly TreeEntry[]): { dir: string; size: number }[] {
    const out: { dir: string; size: number }[] = [];
    for (const e of entries) {
      if (e.type !== 'blob' || !e.path.endsWith('/SKILL.md') || unsafePath(e.path)) continue;
      const dir = e.path.slice(0, -'/SKILL.md'.length);
      const parts = dir.split('/');
      if (parts.length > SKILL_PATH_DEPTH_MAX || !SKILL_NAME_RE.test(parts[parts.length - 1]!) || e.size > SKILL_MD_MAX) continue;
      out.push({ dir, size: e.size });
      if (out.length >= CANDIDATES_MAX) break;
    }
    return out.sort((a, b) => a.dir.localeCompare(b.dir));
  }

  async #browseGithub(s: SkillSourceRecord, query?: string): Promise<SkillBrowseResult> {
    const sha = await this.#resolveRef(s);
    // the OpenClaw repository is too big for one listing: GitHub cuts the full tree, so it is read one directory at a time
    if (isOpenClawSource(s) && (await this.#treeAny(s, sha, true)).truncated) return this.#browseLarge(s, sha, query);
    const entries = await this.#tree(s, sha);
    const q = query?.trim().toLowerCase();
    let cands = this.#candidates(entries);
    // the ones whose path matches the search go first: the 50 descriptions the quota allows are not wasted on the others
    if (q) cands = [...cands.filter((c) => c.dir.toLowerCase().includes(q)), ...cands.filter((c) => !c.dir.toLowerCase().includes(q))];
    const items: SkillBrowseResult['items'] = [];
    for (const c of cands.slice(0, BROWSE_FETCH_MAX)) {
      const { bytes } = await this.#get(`https://raw.githubusercontent.com/${encodeURIComponent(s.owner!)}/${encodeURIComponent(s.repo!)}/${sha}/${encPath(`${c.dir}/SKILL.md`)}`, SKILL_MD_MAX);
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        continue;
      }
      const description = descriptionOf(text);
      const name = c.dir.split('/').pop()!;
      if (q && !`${c.dir} ${description}`.toLowerCase().includes(q)) continue;
      items.push({ path: `${c.dir}/SKILL.md`, name, description, bytes: bytes.byteLength });
    }
    return { commitSha: sha, items };
  }

  /**
   * A repository laid out as `skills/<owner>/<skill>/SKILL.md` whose full tree GitHub truncates (OpenClaw). The search names the owner
   * (or `owner/skill`): at most OWNERS_MAX owners are opened, one tree object each (cached by SHA), then the descriptions are read.
   */
  async #browseLarge(s: SkillSourceRecord, sha: string, query?: string): Promise<SkillBrowseResult> {
    const q = (query ?? '').trim().toLowerCase();
    if (q === '') throw new SkillError('query_needed', 'este repositório é grande demais para listar tudo: digite parte do nome do dono (ou dono/skill) na busca');
    const slash = q.indexOf('/');
    const ownerPart = slash === -1 ? q : q.slice(0, slash);
    const skillPart = slash === -1 ? '' : q.slice(slash + 1);
    const root = await this.#treeAny(s, sha, false);
    const skillsDir = root.entries.find((e) => e.path === 'skills' && e.type === 'tree' && e.sha !== undefined);
    if (!skillsDir) throw new SkillError('skill_gone', 'a pasta skills não existe nesse commit');
    const owners = (await this.#treeAny(s, skillsDir.sha!, false)).entries.filter((e) => e.type === 'tree' && e.sha !== undefined && !unsafePath(e.path) && e.path.toLowerCase().includes(ownerPart));
    owners.sort((a, b) => Number(b.path.toLowerCase() === ownerPart) - Number(a.path.toLowerCase() === ownerPart) || a.path.localeCompare(b.path));
    const dirs: string[] = [];
    for (const o of owners.slice(0, OWNERS_MAX)) {
      for (const e of (await this.#treeAny(s, o.sha!, false)).entries) {
        if (e.type !== 'tree' || unsafePath(e.path) || !SKILL_NAME_RE.test(e.path) || !e.path.toLowerCase().includes(skillPart)) continue;
        dirs.push(`skills/${o.path}/${e.path}`);
      }
    }
    const items: SkillBrowseResult['items'] = [];
    for (const dir of dirs.slice(0, BROWSE_FETCH_MAX)) {
      let bytes: Uint8Array;
      try {
        bytes = (await this.#get(`https://raw.githubusercontent.com/${encodeURIComponent(s.owner!)}/${encodeURIComponent(s.repo!)}/${sha}/${encPath(`${dir}/SKILL.md`)}`, SKILL_MD_MAX)).bytes;
      } catch (err) {
        // a folder without SKILL.md (or one over the size cap) is simply not a skill; a rate limit or a network failure is not hidden
        if (err instanceof SkillError && (err.code === 'net_not_found' || err.code === 'net_too_big')) continue;
        throw err;
      }
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        continue;
      }
      items.push({ path: `${dir}/SKILL.md`, name: dir.split('/').pop()!, description: descriptionOf(text), bytes: bytes.byteLength });
    }
    return { commitSha: sha, items };
  }

  /** The files of one skill folder at a commit: counts and bytes checked from the tree BEFORE anything is downloaded. */
  async #githubBundle(s: SkillSourceRecord, skillPath: string, commitSha: string): Promise<{ bundle: SkillBundleInput; sha: string }> {
    if (!SHA40.test(commitSha)) throw new SkillError('bad_sha', 'commit inválido');
    if (!skillPath.endsWith('/SKILL.md') || unsafePath(skillPath)) throw new SkillError('bad_path', 'caminho de skill recusado');
    const dir = skillPath.slice(0, -'/SKILL.md'.length);
    const name = dir.split('/').pop()!;
    const inDir = await this.#dirEntries(s, commitSha, dir);
    if (!inDir.some((e) => e.path === skillPath)) throw new SkillError('skill_gone', 'a skill não existe nesse commit');
    if (inDir.some((e) => unsafePath(e.path))) throw new SkillError('bad_path', 'a skill tem um caminho de arquivo recusado');
    if (inDir.length > SKILL_FILES_MAX) throw new SkillError('too_many_files', `arquivos demais (máximo ${SKILL_FILES_MAX})`);
    if (inDir.some((e) => !TEXT_FILE.test(e.path))) throw new SkillError('executable_file', NO_SCRIPTS);
    if (inDir.reduce((n, e) => n + e.size, 0) > SKILL_PACKAGE_MAX) throw new SkillError('too_large', 'a skill passa do tamanho máximo do pacote');
    const files: SkillBundleInput['files'] = [];
    let total = 0;
    for (const e of inDir) {
      const cap = e.path === skillPath ? SKILL_MD_MAX : SKILL_PACKAGE_MAX - total;
      const { bytes } = await this.#get(`https://raw.githubusercontent.com/${encodeURIComponent(s.owner!)}/${encodeURIComponent(s.repo!)}/${commitSha}/${encPath(e.path)}`, Math.max(cap, 0));
      total += bytes.byteLength;
      let content: string;
      try {
        content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        throw new SkillError('not_text', 'a skill tem um arquivo que não é texto UTF-8');
      }
      files.push({ path: e.path.slice(dir.length + 1), content, mode: e.mode });
    }
    return { bundle: { name, files }, sha: commitSha };
  }

  // ------------------------------------------------------------------ Hermes (local only)

  #hermesSkillsRoot(): string {
    const home = this.#o.hermesHome?.() ?? process.env.HERMES_HOME ?? path.join(os.homedir(), '.hermes');
    return path.join(home, 'skills');
  }

  /** Folders with a SKILL.md under `<HERMES_HOME>/skills`: regular files only, no link followed, at most 4 folders deep. */
  #hermesCandidates(): { dir: string; abs: string }[] {
    const root = this.#hermesSkillsRoot();
    const out: { dir: string; abs: string }[] = [];
    const walk = (abs: string, rel: string, depth: number): void => {
      if (out.length >= CANDIDATES_MAX) return;
      let names: fs.Dirent[];
      try {
        names = fs.readdirSync(abs, { withFileTypes: true });
      } catch {
        return;
      }
      if (rel !== '' && names.some((d) => d.name === 'SKILL.md' && d.isFile() && !d.isSymbolicLink())) {
        const last = rel.split('/').pop()!;
        if (SKILL_NAME_RE.test(last)) out.push({ dir: rel, abs });
        return;
      }
      if (depth >= SKILL_PATH_DEPTH_MAX) return;
      for (const d of names) if (d.isDirectory() && !d.isSymbolicLink() && !d.name.startsWith('.')) walk(path.join(abs, d.name), rel === '' ? d.name : `${rel}/${d.name}`, depth + 1);
    };
    walk(root, '', 0);
    return out.sort((a, b) => a.dir.localeCompare(b.dir));
  }

  #browseHermes(query?: string): SkillBrowseResult {
    const q = query?.trim().toLowerCase();
    const items: SkillBrowseResult['items'] = [];
    for (const c of this.#hermesCandidates()) {
      let text: string;
      try {
        const st = fs.lstatSync(path.join(c.abs, 'SKILL.md'));
        if (!st.isFile() || st.size > SKILL_MD_MAX) continue;
        text = fs.readFileSync(path.join(c.abs, 'SKILL.md'), 'utf8');
      } catch {
        continue;
      }
      const description = descriptionOf(text);
      if (q && !`${c.dir} ${description}`.toLowerCase().includes(q)) continue;
      items.push({ path: `${c.dir}/SKILL.md`, name: c.dir.split('/').pop()!, description, bytes: Buffer.byteLength(text) });
    }
    return { commitSha: sha1(items.map((i) => `${i.path}:${i.bytes}`).join('\n')), items };
  }

  #hermesBundle(skillPath: string): SkillBundleInput {
    if (!skillPath.endsWith('/SKILL.md') || unsafePath(skillPath)) throw new SkillError('bad_path', 'caminho de skill recusado');
    const dir = skillPath.slice(0, -'/SKILL.md'.length);
    const found = this.#hermesCandidates().find((c) => c.dir === dir);
    if (!found) throw new SkillError('skill_gone', 'a skill não existe mais na pasta do Hermes');
    let rootReal: string;
    try {
      rootReal = fs.realpathSync(found.abs);
    } catch {
      throw new SkillError('skill_gone', 'a skill não existe mais na pasta do Hermes');
    }
    const files: SkillBundleInput['files'] = [];
    let total = 0;
    const walk = (abs: string, rel: string, depth: number): void => {
      for (const d of fs.readdirSync(abs, { withFileTypes: true })) {
        const childRel = rel === '' ? d.name : `${rel}/${d.name}`;
        const childAbs = path.join(abs, d.name);
        // a link of any kind is refused, never followed
        if (d.isSymbolicLink()) throw new SkillError('symlink', 'a skill do Hermes tem um link: recusada');
        if (d.isDirectory()) {
          if (depth + 1 > SKILL_PATH_DEPTH_MAX) throw new SkillError('bad_path', 'pastas fundas demais');
          walk(childAbs, childRel, depth + 1);
          continue;
        }
        if (!d.isFile()) throw new SkillError('file_type', 'a skill do Hermes tem um arquivo especial: recusada');
        if (!TEXT_FILE.test(d.name)) throw new SkillError('executable_file', NO_SCRIPTS);
        if (files.length >= SKILL_FILES_MAX) throw new SkillError('too_many_files', `arquivos demais (máximo ${SKILL_FILES_MAX})`);
        const real = fs.realpathSync(childAbs);
        if (real !== path.join(rootReal, ...childRel.split('/'))) throw new SkillError('symlink', 'a skill do Hermes tem um caminho com link: recusada');
        const st = fs.statSync(childAbs);
        total += st.size;
        if (total > SKILL_PACKAGE_MAX) throw new SkillError('too_large', 'a skill passa do tamanho máximo do pacote');
        let content: string;
        try {
          content = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(childAbs));
        } catch {
          throw new SkillError('not_text', 'a skill tem um arquivo que não é texto UTF-8');
        }
        files.push({ path: childRel, content });
      }
    };
    walk(found.abs, '', 0);
    return { name: dir.split('/').pop()!, files };
  }
}

