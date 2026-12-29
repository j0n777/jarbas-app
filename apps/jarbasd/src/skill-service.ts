import { createHash, randomUUID } from 'node:crypto';
import type { GroundingInput } from '@jarbas/brain';
import {
  type AuditActor,
  type SkillBundleInput,
  type SkillPackage,
  type SkillProposalRepo,
  SkillProposalError,
  type SkillRecord,
  type SkillRepo,
  SkillRepoError,
  type Store,
  composeSkillMd,
  diffFiles,
  hashPackage,
  localDay,
  normalizeSkill,
  packageBytes,
  parseSkillMd,
  shortSha,
} from '@jarbas/core';
import {
  SKILL_PREVIEW_TTL_MS,
  type ServerMessage,
  type SkillDetail,
  type SkillKind,
  type SkillOrigin,
  type SkillPreview,
  type SkillProposalDraft,
  type SkillUpdateReason,
  type SkillView,
} from '@jarbas/protocol';
import { riskyForAuto, suspiciousInstructions } from './auto-guard';
import { DayCounter } from './day-counter';
import type { GroundingOutcome } from './memory-grounder';
import { type SkillCheck, SkillStore, SkillStoreError } from './skill-store';

/** What the reflection (and later the brain's list) may know of the installed skills: name and description only. */
export interface SkillCatalogPort {
  names(): { name: string; description: string }[];
}
const CATALOG_MAX = 40;
/** The Jarbas may create or improve at most this many of its own skills per local day; the rest wait as pending proposals (a preview and a click). */
export const AUTO_SKILLS_PER_DAY = 3;
/** "Desfazer" on a skill the Jarbas made by itself works for this long. */
export const AUTO_SKILL_UNDO_MS = 24 * 60 * 60_000;

/** What the reflection needs to install a skill it made itself (SkillService satisfies it). */
export interface SkillAutoPort {
  /** `ctx.userText`: what the user himself wrote in the work the reflection read (the only evidence the grounding check accepts). */
  autoInstallProposal(id: number, ctx?: { userText?: readonly string[] }): Promise<{ ok: true; kind: SkillKind } | { ok: false; code: string }>;
}

/** A refusal the interface shows as is (PT-BR). Nothing from a skill's text is echoed in it. */
export class SkillError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SkillError';
  }
}

export interface SkillSourceInfo {
  kind: 'github' | 'hermes';
  id: number | null;
  /** Full commit SHA a GitHub skill was read at. */
  refSha: string | null;
  /** `owner/repo@sha12` or `Hermes`. */
  label: string;
}

export interface SkillServiceOptions {
  store: Store;
  skills: SkillRepo;
  proposals: SkillProposalRepo;
  disk: SkillStore;
  audit(actor: AuditActor, action: string, detail: Record<string, unknown>): void;
  broadcast(msg: ServerMessage): void;
  log?(msg: string, extra?: Record<string, unknown>): void;
  now?: () => number;
  newId?: () => string;
  /**
   * The grounding check for the Jarbas's own skills (is this procedure something the user asked for or did, in his own words?).
   * Absent: nothing goes in on its own (the draft stays pending for a preview and a click).
   */
  grounder?: { check(input: GroundingInput): Promise<GroundingOutcome> };
}

/** A package waiting for the user's click: exactly these bytes, kept in memory under `previewId`. */
interface Pending {
  previewId: string;
  pkg: SkillPackage;
  contentSha: string;
  origin: SkillOrigin;
  kind: SkillKind;
  description: string;
  source: SkillSourceInfo | undefined;
  /** The installed package's full hash when the preview was made (null: not installed). It must still be that at approval. */
  expectBase: string | null;
  proposalId: number | undefined;
  /** Hash of the proposal's draft text the package was composed from. */
  draftSha: string | undefined;
  /** Why approving is refused (shown in `aviso`), when something is already stale. */
  blocked: string | undefined;
  expiresAt: number;
  wire: SkillPreview;
}

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
const draftHash = (description: string, body: string): string => sha256(`${description.length}:${description}${body}`);
/** The wire entry of a file: path, size and, for every file but SKILL.md, its whole text (the user reads everything the agent will read). */
const fileEntry = (f: { path: string; content: string }) => ({ caminho: f.path, bytes: Buffer.byteLength(f.content), ...(f.path === 'SKILL.md' ? {} : { conteudo: f.content }) });
const BASE_PROBLEM = 'a base de skills não pôde ser verificada: nenhuma skill vai para as sessões até isso ser corrigido';
/** The preview's notice for text that carries an injection shape. */
export const SUSPICIOUS_WARNING = 'contém instruções suspeitas: leia o texto inteiro antes de instalar';
const STALE = 'a skill mudou depois desta proposta: peça uma nova reflexão ou descarte esta';

/**
 * The skills' one flow (D5): preview (the whole normalized package as text, the diff against what is installed) then
 * approval (only the exact hash the interface showed; the bytes come from memory, nothing is rebuilt or fetched). Both
 * come from a click of the interface (control-only messages); the brain has no path here. It never touches autonomy,
 * rules, sessions or the network. Installs are serialized, one at a time. Audit: codes and counts, never names or text.
 */
export class SkillService implements SkillCatalogPort, SkillAutoPort {
  readonly #o: SkillServiceOptions;
  readonly #now: () => number;
  readonly #newId: () => string;
  #pending: Pending | undefined;
  /** Why the base cannot be trusted right now (the check or a park failed): no session gets the plugin while it is set. */
  #problem: string | undefined;
  #queue: Promise<unknown> = Promise.resolve();
  /** Installs the Jarbas made by itself, per local day, kept in the database: an improvement, an undo or a restart cannot reset it. */
  readonly #autoDay: DayCounter;

  constructor(o: SkillServiceOptions) {
    this.#o = o;
    this.#autoDay = new DayCounter(o.store, 'skill_auto_installs');
    this.#now = o.now ?? Date.now;
    this.#newId = o.newId ?? randomUUID;
  }

  // ------------------------------------------------------------------ views

  #view(r: SkillRecord): SkillView {
    return {
      nome: r.name,
      descricao: r.description,
      origem: r.origin,
      versao: r.versionSha,
      disponivelParaSessoes: r.available,
      automatica: r.automatic,
      estado: r.state,
      instaladaEm: r.installedAt,
      fonte: r.sourceKind !== null && r.sourceLabel !== null ? { tipo: r.sourceKind, rotulo: r.sourceLabel } : null,
    };
  }

  /**
   * Compares the disk with what the database holds and updates the state of each skill: an altered or missing folder is out of
   * the plugin (quarantined) and shown as `alterada_fora`; a stray folder nobody installed is quarantined too. Called when
   * listing, getting and before each session that uses the base. Pushes `skill_update` only when something changed.
   */
  verifyAll(): SkillRecord[] {
    const records = this.#o.skills.list();
    let checks: SkillCheck[];
    try {
      checks = this.#o.disk.verify(new Map(records.map((r) => [r.name, r.contentSha])), new Set(records.filter((r) => !r.available).map((r) => r.name)));
    } catch (err) {
      this.#o.log?.('skill verify failed', { error: err instanceof Error ? err.name : 'unknown' });
      this.#problem = BASE_PROBLEM;
      return records;
    }
    this.#problem = undefined;
    let changed = false;
    for (const c of checks) {
      const rec = records.find((r) => r.name === c.name);
      if (c.estado === 'desconhecida') {
        this.#o.audit('system', 'skill_stray', {});
        changed = true;
      } else if (rec && c.estado === 'ok' && rec.state !== 'ok') {
        this.#o.skills.setState(rec.name, 'ok');
      } else if (rec && c.estado !== 'ok' && rec.state !== 'alterada_fora') {
        this.#o.skills.setState(rec.name, 'alterada_fora');
        this.#o.audit('system', 'skill_tampered', { estado: c.estado });
        changed = true;
      }
    }
    if (changed) this.#push('tampered');
    return this.#o.skills.list();
  }

  /** Set when the last check of the disk failed: the plugin is withheld from sessions until a check succeeds (fail closed). */
  baseProblem(): string | undefined {
    return this.#problem;
  }

  list(): SkillView[] {
    return this.verifyAll().map((r) => this.#view(r));
  }

  /** Name and description of the skills a session or the reflection may use (available and intact), at most 40. */
  names(): { name: string; description: string }[] {
    return this.verifyAll()
      .filter((r) => r.available && r.state === 'ok')
      .slice(0, CATALOG_MAX)
      .map((r) => ({ name: r.name, description: r.description }));
  }

  /** The installed record, verified: undefined when unknown. */
  record(name: string): SkillRecord | undefined {
    return this.verifyAll().find((r) => r.name === name);
  }

  get(name: string): SkillDetail {
    const rec = this.record(name);
    if (!rec) throw new SkillError('skill_unknown', 'skill desconhecida');
    const quarantined = rec.state === 'ok' ? null : this.#o.disk.readQuarantined(name);
    const pkg = rec.state === 'ok' ? this.#o.disk.read(name) : (quarantined ?? this.#approvedPkg(rec));
    const skillMd = pkg?.files.find((f) => f.path === 'SKILL.md')?.content ?? '';
    return {
      view: this.#view(rec),
      skillMd,
      arquivos: (pkg?.files ?? []).map(fileEntry),
      historico: this.#o.skills.history(name).map((v) => ({ sha12: v.versionSha, em: v.at })),
      ...(quarantined ? { alteradaSha12: shortSha(hashPackage(quarantined)) } : {}),
    };
  }

  /** The approved package of a skill, from the disk or the history, only when its hash is the recorded one. */
  #approvedPkg(rec: SkillRecord): SkillPackage | null {
    for (const p of [this.#o.disk.read(rec.name), this.#o.disk.readVersion(rec.name, rec.versionSha)]) {
      if (p && hashPackage(p) === rec.contentSha) return p;
    }
    return null;
  }

  // ------------------------------------------------------------------ previews

  /** Turns a normalized package into the wire preview, keeps it in memory (10 minutes, one at a time; a new one cancels the old). */
  #register(c: {
    pkg: SkillPackage;
    origin: SkillOrigin;
    removed: string[];
    warnings: string[];
    source?: SkillSourceInfo | undefined;
    proposalId?: number | undefined;
    draftSha?: string | undefined;
    blocked?: string | undefined;
  }): SkillPreview {
    const installed = this.#o.skills.get(c.pkg.name);
    const contentSha = hashPackage(c.pkg);
    // what the diff starts from: the approved version, except when the skill was altered outside the Jarbas and the candidate IS
    // the approved version (restoring it): then the diff shows what the alteration is, against the altered copy in quarantine
    let approved = installed ? this.#approvedPkg(installed) : null;
    if (installed && installed.state === 'alterada_fora' && contentSha === installed.contentSha) approved = this.#o.disk.readQuarantined(c.pkg.name) ?? approved;
    const main = c.pkg.files.find((f) => f.path === 'SKILL.md')!.content;
    const aviso = [...c.warnings];
    if (c.blocked) aviso.push(c.blocked);
    let diff: string | null = null;
    if (installed) {
      if (approved) {
        const d = diffFiles(approved.files, c.pkg.files);
        diff = d === '' ? null : d;
        if (d === '') aviso.push('idêntica à versão instalada');
      } else aviso.push('a versão instalada não pôde ser lida para comparar');
    }
    const previewId = this.#newId();
    const expiresAt = this.#now() + SKILL_PREVIEW_TTL_MS;
    const kind: SkillKind = installed ? 'melhoria' : 'nova';
    const wire: SkillPreview = {
      previewId,
      contentSha256: contentSha,
      origem: c.origin,
      kind,
      nome: c.pkg.name,
      skillMdFinal: main,
      arquivos: c.pkg.files.map(fileEntry),
      bytes: packageBytes(c.pkg),
      removidoNaNormalizacao: c.removed,
      diff,
      aviso,
      fonte: c.source ? { tipo: c.source.kind, rotulo: c.source.label } : null,
      expiraEm: expiresAt,
    };
    const description = String(parseSkillMd(main).frontmatter.description ?? '');
    this.#pending = {
      previewId,
      pkg: c.pkg,
      contentSha,
      origin: c.origin,
      kind,
      description,
      source: c.source,
      expectBase: installed ? installed.contentSha : null,
      proposalId: c.proposalId,
      draftSha: c.draftSha,
      blocked: c.blocked,
      expiresAt,
      wire,
    };
    return wire;
  }

  #normalize(bundle: SkillBundleInput, origin: SkillOrigin, automatic: boolean): { pkg: SkillPackage; removed: string[]; warnings: string[] } {
    const r = normalizeSkill(bundle, { origin, automatic });
    if (!r.ok) throw new SkillError(`format_${r.code}`, `skill recusada: ${r.reason}`);
    return { pkg: r.pkg, removed: r.removed, warnings: r.warnings };
  }

  /**
   * D4: the proposal's body is the only text the model wrote; the frontmatter is the daemon's. A name already installed makes it
   * an improvement (diff against the installed one); an installed version that changed since the proposal blocks approval.
   */
  previewFromProposal(id: number, draft?: SkillProposalDraft): SkillPreview {
    let p = this.#o.proposals.get(id);
    if (!p) throw new SkillError('proposal_unknown', `não há proposta de skill #${id}`);
    try {
      if (draft) p = this.#o.proposals.setDraft(id, draft);
      else if (p.status !== 'pendente') throw new SkillProposalError('not_pending', `a proposta de skill #${id} já não está pendente`);
      else if (p.expiresAt <= this.#now()) throw new SkillProposalError('expired', `a proposta de skill #${id} expirou`);
    } catch (err) {
      if (err instanceof SkillProposalError) throw new SkillError(`proposal_${err.code}`, err.message);
      throw err;
    }
    const installed = this.#o.skills.get(p.name);
    const md = composeSkillMd({ name: p.name, description: p.description, body: p.body, automatic: installed?.automatic ?? false });
    const n = this.#normalize({ name: p.name, files: [{ path: 'SKILL.md', content: md }] }, 'proposta', installed?.automatic ?? false);
    let blocked: string | undefined;
    if (installed) {
      if (p.baseSha !== null && p.baseSha !== installed.contentSha) blocked = STALE;
      else if (p.baseSha === null) this.#o.proposals.setBase(id, installed.contentSha);
    } else if (p.baseSha !== null) blocked = STALE;
    return this.#register({ ...n, origin: 'proposta', proposalId: id, draftSha: draftHash(p.description, p.body), blocked });
  }

  /** A bundle read from a source (GitHub, Hermes) or any other origin: normalized and previewed like the rest. */
  previewFromBundle(input: { bundle: SkillBundleInput; origin: SkillOrigin; source?: SkillSourceInfo }): SkillPreview {
    const installed = this.#o.skills.get(input.bundle.name);
    const n = this.#normalize(input.bundle, input.origin, installed?.automatic ?? false);
    // Lote G: flagged, never blocked (the user still decides after reading everything)
    if (input.origin !== 'embutida' && n.pkg.files.some((f) => suspiciousInstructions(f.content))) n.warnings.push(SUSPICIOUS_WARNING);
    return this.#register({ ...n, origin: input.origin, source: input.source });
  }

  /**
   * "Reverter" (a version of the history) and, for a skill that was altered outside the Jarbas, "Restaurar a aprovada" (the same
   * thing: the approved version is in the history) or "Aceitar esta" (the quarantined copy: its hash is the `sha12`). All go
   * through the same preview and click.
   */
  previewRestore(name: string, sha12: string): SkillPreview {
    const installed = this.#o.skills.get(name);
    const known = this.#o.skills.versions(name).find((v) => v.versionSha === sha12);
    if (known) {
      const pkg = this.#o.disk.readVersion(name, sha12);
      if (!pkg || hashPackage(pkg) !== known.contentSha) throw new SkillError('version_changed', 'essa versão do histórico foi alterada: não dá para restaurar');
      const n = this.#normalize({ name, files: pkg.files }, 'restaurada', installed?.automatic ?? false);
      return this.#register({ ...n, origin: 'restaurada' });
    }
    const quarantined = this.#o.disk.readQuarantined(name);
    if (quarantined && shortSha(hashPackage(quarantined)) === sha12) {
      const n = this.#normalize({ name, files: quarantined.files }, 'propria', installed?.automatic ?? false);
      return this.#register({ ...n, origin: 'propria', warnings: [...n.warnings, 'esta é a cópia alterada fora do Jarbas'] });
    }
    throw new SkillError('version_unknown', 'versão não encontrada');
  }

  /** The preview still waiting (the interface asks again after a reconnect); an error when it expired. */
  preview(previewId: string): SkillPreview {
    const p = this.#live(previewId);
    return p.wire;
  }

  #live(previewId: string): Pending {
    const p = this.#pending;
    if (!p || p.previewId !== previewId || p.expiresAt <= this.#now()) {
      if (p && p.expiresAt <= this.#now()) this.#pending = undefined;
      throw new SkillError('preview_gone', 'a prévia expirou ou não existe: abra de novo');
    }
    return p;
  }

  // ------------------------------------------------------------------ approval

  /** Installs exactly the previewed package. Serialized: two approvals never overlap, the second sees the state the first left. */
  approve(input: { previewId: string; contentSha256: string }): Promise<SkillView> {
    const run = this.#queue.then(() => this.#approve(input));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  #approve(input: { previewId: string; contentSha256: string }): SkillView {
    const p = this.#live(input.previewId);
    if (p.contentSha !== input.contentSha256) throw new SkillError('hash_mismatch', 'o conteúdo aprovado não é o que foi mostrado: nada foi instalado');
    if (p.blocked) throw new SkillError('stale', p.blocked);
    const installed = this.#o.skills.get(p.pkg.name);
    if ((installed?.contentSha ?? null) !== p.expectBase) throw new SkillError('stale', 'a skill mudou desde a prévia: abra a prévia de novo');
    if (p.proposalId !== undefined) {
      const prop = this.#o.proposals.get(p.proposalId);
      if (!prop || prop.status !== 'pendente') throw new SkillError('proposal_not_pending', 'a proposta já não está pendente');
      if (draftHash(prop.description, prop.body) !== p.draftSha) throw new SkillError('draft_changed', 'o rascunho mudou depois da prévia: abra a prévia de novo');
    }
    let record: SkillRecord;
    try {
      // one transaction: the proposal turns `aprovada`, the record is written and, last, the folder is put in place; a failure at
      // any point rolls the rest back, so nothing is half done
      record = this.#o.store.transaction(() => {
        if (p.proposalId !== undefined) this.#o.proposals.approve(p.proposalId, 'user');
        const rec = this.#o.skills.install({
          name: p.pkg.name,
          origin: p.origin,
          ...(p.source ? { source: { kind: p.source.kind, id: p.source.id, refSha: p.source.refSha, label: p.source.label } } : {}),
          description: p.description,
          contentSha: p.contentSha,
        });
        this.#o.disk.unpark(p.pkg.name);
        this.#o.disk.install(p.pkg, p.contentSha);
        return rec;
      });
    } catch (err) {
      if (err instanceof SkillProposalError) throw new SkillError(`proposal_${err.code}`, err.message);
      if (err instanceof SkillStoreError || err instanceof SkillRepoError) throw new SkillError(err.code, 'não foi possível instalar a skill; nada foi alterado');
      throw err;
    }
    this.#pending = undefined;
    this.#syncPark(record);
    this.#o.audit('user', 'skill_install', { origin: p.origin, kind: p.kind, files: p.pkg.files.length, bytes: packageBytes(p.pkg), sha12: shortSha(p.contentSha) });
    this.#push('installed');
    if (p.proposalId !== undefined) this.#push('proposals');
    return this.#view(record);
  }

  // ------------------------------------------------------------------ the Jarbas's own skills

  /**
   * A skill the Jarbas's own reflection made goes in WITHOUT a preview or a click (the user's decision: the Jarbas decides what to
   * learn). What protects it is the format, not a click: the proposal's body is the only model text, the frontmatter is built by the
   * daemon (`disable-model-invocation: true`, no tools), shell, scripts, file references and links are refused by the same
   * normalization the preview uses. It never touches a skill the user wrote or installed, nor one from GitHub or Hermes (those keep the
   * preview, the click and the native confirmation), and at most AUTO_SKILLS_PER_DAY install events a day (counted in the database). A
   * deterministic scan (code, fetches, installs, deletes, credentials, URLs, policy language) and then the grounding check (did the user
   * ask for this procedure?) must both pass. An improvement always comes out with model invocation OFF. `ok: false` leaves the proposal
   * pending (listed in Propostas; the user can still preview it). The user can undo it for 24 h (`undoAuto`); the history is kept.
   */
  autoInstallProposal(id: number, ctx: { userText?: readonly string[] } = {}): Promise<{ ok: true; kind: SkillKind } | { ok: false; code: string }> {
    const run = this.#queue.then(() => this.#autoInstall(id, ctx.userText ?? []));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #autoInstall(id: number, userText: readonly string[]): Promise<{ ok: true; kind: SkillKind } | { ok: false; code: string }> {
    const prop = this.#o.proposals.get(id);
    if (!prop || prop.status !== 'pendente' || prop.expiresAt <= this.#now()) return { ok: false, code: 'proposal_not_pending' };
    if (prop.reflectionId === null) return { ok: false, code: 'not_from_reflection' };
    this.verifyAll();
    if (this.#problem) return { ok: false, code: 'base_problem' };
    const installed = this.#o.skills.get(prop.name);
    if (installed && (installed.origin !== 'proposta' || installed.state !== 'ok' || (prop.baseSha !== null && prop.baseSha !== installed.contentSha))) return { ok: false, code: 'needs_click' };
    const day = localDay(this.#now());
    // the cap counts install EVENTS, kept in the database: improving the same skill again, an undo or a restart cannot reset it
    if (this.#autoDay.count(day) >= AUTO_SKILLS_PER_DAY) return { ok: false, code: 'daily_limit' };
    let n: { pkg: SkillPackage; removed: string[]; warnings: string[] };
    try {
      // an automatic install NEVER leaves model invocation on: the model-written body of an improvement is not something the user
      // vouched for under the "automática" switch he turned on for the old text (he turns it on again after reading the new one)
      const md = composeSkillMd({ name: prop.name, description: prop.description, body: prop.body, automatic: false });
      n = this.#normalize({ name: prop.name, files: [{ path: 'SKILL.md', content: md }] }, 'proposta', false);
    } catch (err) {
      if (err instanceof SkillError) return { ok: false, code: err.code };
      throw err;
    }
    const contentSha = hashPackage(n.pkg);
    if (installed && contentSha === installed.contentSha) return { ok: false, code: 'identical' };
    if (riskyForAuto(`${prop.name}
${prop.description}
${prop.body}`)) return { ok: false, code: 'risky_content' };
    const description = String(parseSkillMd(n.pkg.files.find((f) => f.path === 'SKILL.md')!.content).frontmatter.description ?? prop.description);
    // the grounding check: is this procedure something the user asked for or did, in his own words? Anything but a clean `sim` leaves
    // the draft pending in "Propostas" (listed, no prompt)
    if (!this.#o.grounder) return { ok: false, code: 'sem_verificador' };
    const verdict = await this.#o.grounder.check({
      items: [{ kind: 'skill', categoria: 'skill', texto: `${prop.name}: ${description}
${prop.body}` }],
      userMessages: userText,
      untrustedRead: true,
    });
    if (!verdict.ok) return { ok: false, code: verdict.code };
    if (verdict.verdicts.length !== 1 || verdict.verdicts[0] !== 'sim') return { ok: false, code: 'not_grounded' };
    // the check took a while: what was true before it must still be
    const again = this.#o.skills.get(prop.name);
    const stillPending = this.#o.proposals.get(id);
    if (!stillPending || stillPending.status !== 'pendente' || (again?.contentSha ?? null) !== (installed?.contentSha ?? null) || (again?.state ?? 'ok') !== 'ok') return { ok: false, code: 'stale' };
    let record: SkillRecord;
    try {
      // (setBase opens its own transaction: it goes before the install one)
      if (installed) this.#o.proposals.setBase(id, installed.contentSha);
      record = this.#o.store.transaction(() => {
        this.#o.proposals.approve(id, 'auto');
        const rec = this.#o.skills.install({ name: n.pkg.name, origin: 'proposta', description, contentSha });
        this.#o.disk.unpark(n.pkg.name);
        this.#o.disk.install(n.pkg, contentSha);
        this.#autoDay.add(day);
        return installed?.automatic ? this.#o.skills.setFlags(n.pkg.name, { automatic: false }) : rec;
      });
    } catch (err) {
      if (err instanceof SkillProposalError) return { ok: false, code: `proposal_${err.code}` };
      if (err instanceof SkillStoreError || err instanceof SkillRepoError) return { ok: false, code: err.code };
      throw err;
    }
    this.#syncPark(record);
    const kind: SkillKind = installed ? 'melhoria' : 'nova';
    this.#o.audit('system', 'skill_auto_install', { kind, files: n.pkg.files.length, bytes: packageBytes(n.pkg), sha12: shortSha(contentSha), automaticOff: installed?.automatic === true });
    this.#push('installed');
    this.#push('proposals');
    this.#push('auto');
    try {
      this.#o.broadcast({ type: 'skill_auto_created', name: n.pkg.name, kind });
    } catch (err) {
      this.#o.log?.('skill_auto_created push failed', { error: err instanceof Error ? err.name : 'unknown' });
    }
    return { ok: true, kind };
  }

  /**
   * The user's "Desfazer" on a skill the Jarbas made (or improved) by itself, for 24 h after it: a new one is removed; an improvement
   * goes back to the version before it (from the history, its hash checked). A skill that is not the Jarbas's own, or that was
   * changed outside the Jarbas, is refused.
   */
  undoAuto(name: string): SkillView | null {
    const rec = this.record(name);
    if (!rec) throw new SkillError('skill_unknown', 'skill desconhecida');
    if (rec.origin !== 'proposta') throw new SkillError('not_auto', 'só dá para desfazer o que o Jarbas criou sozinho');
    if (rec.state !== 'ok') throw new SkillError('skill_tampered', 'a skill foi alterada fora do Jarbas: restaure a versão aprovada antes');
    const versions = this.#o.skills.versions(name);
    const latest = versions[0];
    if (!latest || latest.contentSha !== rec.contentSha || this.#now() - latest.at > AUTO_SKILL_UNDO_MS) {
      throw new SkillError('undo_expired', 'o prazo para desfazer passou: remova ou edite em Skills');
    }
    const before = versions[1];
    if (!before) {
      this.remove(name);
      this.#o.audit('user', 'skill_auto_undone', { kind: 'nova' });
      return null;
    }
    const pkg = this.#o.disk.readVersion(name, before.versionSha);
    if (!pkg || hashPackage(pkg) !== before.contentSha) throw new SkillError('version_changed', 'a versão anterior foi alterada: não dá para desfazer');
    const n = this.#normalize({ name, files: pkg.files }, 'proposta', rec.automatic);
    const sha = hashPackage(n.pkg);
    const description = String(parseSkillMd(n.pkg.files.find((f) => f.path === 'SKILL.md')!.content).frontmatter.description ?? rec.description);
    let out: SkillRecord;
    try {
      out = this.#o.store.transaction(() => {
        const r = this.#o.skills.install({ name, origin: 'proposta', description, contentSha: sha });
        this.#o.disk.unpark(name);
        this.#o.disk.install(n.pkg, sha);
        return r;
      });
    } catch (err) {
      if (err instanceof SkillStoreError || err instanceof SkillRepoError) throw new SkillError(err.code, 'não foi possível desfazer; nada foi alterado');
      throw err;
    }
    this.#syncPark(this.#o.skills.setFlags(name, { available: rec.available, automatic: rec.automatic }));
    this.#o.audit('user', 'skill_auto_undone', { kind: 'melhoria' });
    this.#push('installed');
    return this.#view(out);
  }

  // ------------------------------------------------------------------ skills that ship with the app

  /**
   * Lote G: installs (first start) or upgrades (the text shipped with this version changed) the skills bundled with the app, without a
   * click: the text comes from the app's own code, goes through the same normalization and hash as any skill and always has
   * `disable-model-invocation: true`. A skill the user removed is not brought back (the names already offered are kept in the
   * database); a skill of the same name that is not `embutida` (the user's own, GitHub, Hermes) and a copy altered outside the Jarbas are never touched.
   */
  syncBundled(bundles: readonly SkillBundleInput[]): { installed: string[]; upgraded: string[] } {
    const out = { installed: [] as string[], upgraded: [] as string[] };
    this.verifyAll();
    if (this.#problem) return out;
    const offered = this.#bundledOffered();
    for (const bundle of bundles) {
      try {
        const installed = this.#o.skills.get(bundle.name);
        if (installed ? installed.origin !== 'embutida' || installed.state !== 'ok' : offered.has(bundle.name)) continue;
        const n = this.#normalize(bundle, 'embutida', installed?.automatic ?? false);
        const sha = hashPackage(n.pkg);
        if (installed?.contentSha === sha) continue;
        const description = String(parseSkillMd(n.pkg.files.find((f) => f.path === 'SKILL.md')!.content).frontmatter.description ?? '');
        const record = this.#o.store.transaction(() => {
          const rec = this.#o.skills.install({ name: n.pkg.name, origin: 'embutida', description, contentSha: sha });
          this.#o.disk.unpark(n.pkg.name);
          this.#o.disk.install(n.pkg, sha);
          return rec;
        });
        this.#syncPark(record);
        (installed ? out.upgraded : out.installed).push(bundle.name);
        offered.add(bundle.name);
        this.#o.audit('system', 'skill_bundled', { kind: installed ? 'melhoria' : 'nova', files: n.pkg.files.length, bytes: packageBytes(n.pkg), sha12: shortSha(sha) });
      } catch (err) {
        this.#o.log?.('bundled skill not installed', { error: err instanceof Error ? err.name : 'unknown' });
      }
    }
    if (out.installed.length + out.upgraded.length > 0) {
      this.#saveBundledOffered(offered);
      this.#push('installed');
    }
    return out;
  }

  #bundledOffered(): Set<string> {
    try {
      const row = this.#o.store.db.prepare('SELECT value FROM kv WHERE key = ?').get('bundled_skills_offered') as { value: string } | undefined;
      const list: unknown = row ? JSON.parse(row.value) : [];
      return new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : []);
    } catch {
      return new Set();
    }
  }

  #saveBundledOffered(names: Set<string>): void {
    this.#o.store.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('bundled_skills_offered', JSON.stringify([...names]));
  }

  // ------------------------------------------------------------------ remove, flags

  remove(name: string): null {
    const rec = this.#o.skills.get(name);
    if (!rec) throw new SkillError('skill_unknown', 'skill desconhecida');
    this.#o.store.transaction(() => {
      this.#o.skills.remove(name);
      this.#o.disk.remove(name);
    });
    // a quarantined copy of that name is left alone (evidence); nothing else refers to the skill now
    this.#o.audit('user', 'skill_remove', { origin: rec.origin });
    this.#push('removed');
    return null;
  }

  /**
   * `disponivelParaSessoes` is a database flag. `automatica` changes one line of the file (`disable-model-invocation`): the daemon
   * rebuilds the frontmatter from the allowlist and installs that version (the body is unchanged, and only the user's click gets here).
   */
  setFlags(name: string, flags: { disponivelParaSessoes?: boolean; automatica?: boolean }): SkillView {
    if (flags.disponivelParaSessoes === undefined && flags.automatica === undefined) throw new SkillError('empty_change', 'nada para mudar');
    const rec = this.record(name);
    if (!rec) throw new SkillError('skill_unknown', 'skill desconhecida');
    let out = rec;
    if (flags.automatica !== undefined && flags.automatica !== rec.automatic) {
      if (rec.state !== 'ok') throw new SkillError('skill_tampered', 'a skill foi alterada fora do Jarbas: restaure a versão aprovada antes');
      const pkg = this.#o.disk.read(name);
      if (!pkg || hashPackage(pkg) !== rec.contentSha) throw new SkillError('skill_tampered', 'a skill foi alterada fora do Jarbas: restaure a versão aprovada antes');
      const n = this.#normalize({ name, files: pkg.files }, rec.origin, flags.automatica);
      const sha = hashPackage(n.pkg);
      out = this.#o.store.transaction(() => {
        this.#o.skills.install({
          name,
          origin: rec.origin,
          ...(rec.sourceKind !== null && rec.sourceLabel !== null ? { source: { kind: rec.sourceKind, id: rec.sourceId, refSha: rec.sourceRefSha, label: rec.sourceLabel } } : {}),
          description: rec.description,
          contentSha: sha,
        });
        this.#o.disk.unpark(name);
        this.#o.disk.install(n.pkg, sha);
        return this.#o.skills.setFlags(name, { automatic: flags.automatica! });
      });
    }
    if (flags.disponivelParaSessoes !== undefined && flags.disponivelParaSessoes !== out.available) out = this.#o.skills.setFlags(name, { available: flags.disponivelParaSessoes });
    this.#syncPark(out);
    this.#o.audit('user', 'skill_flags', { available: out.available, automatic: out.automatic });
    this.#push('flags');
    return this.#view(out);
  }

  /** A skill off for sessions lives outside the plugin; one that is on lives inside it. Called after every change of the record or the folder. */
  #syncPark(rec: SkillRecord): void {
    try {
      if (rec.available) this.#o.disk.unpark(rec.name);
      else this.#o.disk.park(rec.name);
    } catch (err) {
      this.#o.log?.('skill park failed', { error: err instanceof Error ? err.name : 'unknown' });
      this.#problem = BASE_PROBLEM;
    }
  }

  #push(reason: SkillUpdateReason): void {
    try {
      this.#o.broadcast({ type: 'skill_update', reason });
    } catch (err) {
      this.#o.log?.('skill_update push failed', { error: err instanceof Error ? err.name : 'unknown' });
    }
  }
}
