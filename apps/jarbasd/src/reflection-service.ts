import { createHash } from 'node:crypto';
import { type Reflector, parseReflection } from '@jarbas/brain';
import {
  type AuditActor,
  type ConversationRepo,
  localDay,
  redact,
  type ReflectionRepo,
  type ReflectionRow,
  reflectionWire,
  safeCut,
  type SkillProposalRepo,
  SkillProposalError,
  stripControl,
} from '@jarbas/core';
import {
  REFLECTION_EXCERPT_MAX,
  type ReflectionKind,
  type ReflectionSource,
  type Reflexao,
  type ServerMessage,
  type SessionInfo,
  type SkillProposal,
  TASK_CARD_FIELD_MAX,
  TASK_STATUS_LABEL,
  TASK_TITLE_MAX,
  type Task,
  type TaskDetail,
  type TaskNote,
} from '@jarbas/protocol';
import type { MemoryService } from './memory-service';
import type { SkillAutoPort, SkillCatalogPort } from './skill-service';
import type { VaultService } from './vault-service';
import { frontmatter, VaultFsError, vaultLine, vaultTitle } from './vault-fs';

/** D5: below this many useful characters there is nothing to reflect on. */
export const REFLECTION_MIN_CHARS = 600;
/** D5: at least this long between two calls, and one at a time. */
export const REFLECTION_SPACING_MS = 5 * 60_000;
/** D5: input characters sent per local day. */
export const REFLECTION_DAILY_CHARS = 120_000;
/** D5: a session needs this many tool uses to be worth a reflection. */
export const SESSION_MIN_TOOL_USES = 3;
/** D5: the recent output of the linked sessions, in total. */
export const REFLECTION_SESSION_OUTPUT_MAX = 8 * 1024;
const TASK_NOTES_IN_EXCERPT = 20;

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
/** One clean line of plain text (the form shown in the interface and stored): no controls, no secrets. */
const plain = (text: string): string => redact(stripControl(text)).replace(/\s+/g, ' ').trim();
/** Several lines of plain text, secrets redacted, length-bounded (an excerpt line). */
const block = (text: string, max: number): string => safeCut(redact(stripControl(text)).trim(), max);

// ----------------------------------------------------------------- excerpts

export interface Excerpt {
  text: string;
  /** True only when every character came from the user's own messages. Today never: tasks, sessions and routines read session text. */
  onlyUserInput: boolean;
  /** The lines the user wrote himself in the reflected work (his task notes, a routine's request): evidence for the grounding check, nothing else. */
  userText: string[];
}

const minutes = (ms: number): number => Math.max(0, Math.round(ms / 60_000));

/**
 * A task's excerpt (D5, in this priority order): name, status and duration; the card; the last 20 notes; the recent output
 * of the linked sessions (already redacted by `readSession`), 8 KB in all. Pure and bounded to REFLECTION_EXCERPT_MAX.
 */
export function buildTaskExcerpt(input: { task: Task; notes: readonly TaskNote[]; sessions: readonly { title: string; preset: string; status: string; output: string }[] }): Excerpt {
  const { task } = input;
  const head = [`Tarefa: ${plain(task.title)}`, `Situação: ${TASK_STATUS_LABEL[task.status]}`];
  if (task.startedAt !== null && task.doneAt !== null) head.push(`Duração: ${minutes(task.doneAt - task.startedAt)} min`);
  const parts = [head.join('\n')];
  if (task.card) {
    const lines = Object.entries(task.card)
      .filter(([, v]) => v.trim() !== '')
      .map(([k, v]) => `${k}: ${block(v, 400)}`);
    if (lines.length > 0) parts.push(`Cartão:\n${lines.join('\n')}`);
  }
  const notes = input.notes.slice(-TASK_NOTES_IN_EXCERPT).map((n) => `- [${n.author}] ${block(n.text, 600)}`);
  if (notes.length > 0) parts.push(`Notas:\n${safeCut(notes.join('\n'), 6 * 1024)}`);
  if (input.sessions.length > 0) {
    const each = Math.floor(REFLECTION_SESSION_OUTPUT_MAX / input.sessions.length);
    for (const s of input.sessions) {
      const out = block(s.output, each);
      if (out !== '') parts.push(`Sessão "${plain(s.title)}" (${plain(s.preset)}, ${plain(s.status)}), saída recente:\n${out}`);
    }
  }
  return { text: safeCut(parts.join('\n\n'), REFLECTION_EXCERPT_MAX), onlyUserInput: false, userText: input.notes.filter((n) => n.author === 'user').map((n) => block(n.text, 600)) };
}

/** A session's excerpt: its name, how long it worked and its recent output (8 KB). */
export function buildSessionExcerpt(input: { title: string; preset: string; minutes: number; output: string }): Excerpt {
  const head = `Sessão "${plain(input.title)}" (${plain(input.preset)}), ${input.minutes} min de trabalho. Saída recente:`;
  return { text: safeCut(`${head}\n${block(input.output, REFLECTION_SESSION_OUTPUT_MAX)}`, REFLECTION_EXCERPT_MAX), onlyUserInput: false, userText: [] };
}

/** A routine turn's excerpt: what the routine asked and what the brain answered. */
export function buildRoutineExcerpt(input: { messages: readonly { role: 'user' | 'jarbas'; text: string }[] }): Excerpt {
  const lines = input.messages.map((m) => `${m.role === 'user' ? 'Pedido da rotina' : 'Resposta do Jarbas'}:\n${block(m.text, 6 * 1024)}`);
  return { text: safeCut(lines.join('\n\n'), REFLECTION_EXCERPT_MAX), onlyUserInput: false, userText: input.messages.filter((m) => m.role === 'user').map((m) => block(m.text, 600)) };
}

// -------------------------------------------------------------------- notes

/** The `Plano - …` note (a checklist in Markdown): every text through vaultTitle / vaultLine. */
export function renderPlanNote(plan: { titulo: string; passos: readonly string[] }, day: string): string {
  const title = vaultTitle(`Plano - ${plan.titulo}`);
  return `${frontmatter({ titulo: title, criada: day, origem: 'reflexao' })}\n# ${title}\n\n${plan.passos.map((p) => `- [ ] ${vaultLine(p)}`).join('\n')}\n`;
}

export interface NoteRouting {
  /** `[[Jarbas/outputs/…]]` target of the plan note the daemon just made, or undefined. */
  planLink?: string;
  /** Per memory: how it went (fixed wording made by the daemon). */
  memories: string[];
  skillName?: string;
  /** What became of the skill: installed by the Jarbas itself, an existing one improved, or a pending draft (rate limit, a skill that is not the Jarbas's own). */
  skillState?: 'instalada' | 'melhorada' | 'pendente';
}

/**
 * The reflection note (template of the daemon): the model's text only ever enters through `vaultLine` (one line, no
 * brackets, no HTML; `vaultMd` alone would let a `[[link]]` through), never raw. Links point only at notes the daemon itself just made.
 */
export function renderReflectionNote(r: Reflexao, routing: NoteRouting, day: string, kind: ReflectionKind): string {
  const list = (items: readonly string[]) => (items.length > 0 ? items.map((i) => `- ${vaultLine(i)}`).join('\n') : '- nada registrado');
  const sections = [
    `${frontmatter({ titulo: vaultTitle(r.titulo), resumo: vaultLine(r.resumo).replace(/`/g, "'").slice(0, 200), criada: day, origem: 'reflexao', gatilho: kind })}\n# ${vaultTitle(r.titulo)}`,
    `## O que foi feito\n${vaultLine(r.resumo)}`,
    `## O que funcionou\n${list(r.funcionou)}`,
    `## O que se repetiu\n${list(r.repetiu)}`,
    `## Aprendizados\n${list(r.aprendizados)}`,
  ];
  if (r.memorias.length > 0) sections.push(`## Memórias sugeridas\n${r.memorias.map((m, i) => `- ${m.categoria}: ${vaultLine(m.texto)} (${routing.memories[i] ?? 'não proposta'})`).join('\n')}`);
  if (r.plano) sections.push(`## Plano\n${routing.planLink ? `[[${routing.planLink}]]` : `${vaultLine(r.plano.titulo)} (sem nota)`}`);
  if (r.skill) {
    const name = routing.skillName;
    const line = !name
      ? 'Não foi possível guardar o rascunho.'
      : routing.skillState === 'instalada'
        ? `Skill criada e instalada automaticamente: ${name} (o usuário pode desfazer por 24 h; só o corpo veio do modelo, sem comandos).`
        : routing.skillState === 'melhorada'
          ? `Skill melhorada automaticamente: ${name} (a versão anterior fica no histórico; o usuário pode desfazer por 24 h).`
          : `Rascunho guardado como pendente: ${name}. Nada foi instalado.`;
    sections.push(`## Skill sugerida\n${line}`);
  }
  return `${sections.join('\n\n')}\n`;
}

// ------------------------------------------------------------------ service

/** What the service needs from the session manager. */
export interface ReflectionSessionPort {
  get(id: string): SessionInfo | undefined;
  readSession(id: string, maxChars: number): { output: string; title: string; preset: string; status: string };
  toolUseCount(id: string): number;
  onSessionUpdate(listener: (s: SessionInfo) => void): () => void;
}

/** What it needs from the tasks (TaskService satisfies it). */
export interface ReflectionTaskPort {
  get(id: number): TaskDetail;
  create(by: 'user' | 'jarbas', input: { title: string }, opts?: { taintedWrite?: boolean }): Task;
  update(by: 'user' | 'jarbas', id: number, patch: { card?: { proximos_passos?: string } }, opts?: { taintedWrite?: boolean }): Task;
  taskOfSession(sessionId: string): number | undefined;
}

export interface ReflectionServiceOptions {
  reflections: ReflectionRepo;
  skills: SkillProposalRepo;
  vault: VaultService;
  /** Absent (no memory store): memories stay in the note only. */
  memory?: MemoryService;
  conversations?: ConversationRepo;
  sessions: ReflectionSessionPort;
  tasks?: ReflectionTaskPort;
  /** The reflector, resolved at call time (the brain setup may come late); undefined: `indisponivel`. */
  reflector: () => Reflector | undefined;
  /** Front 4: the installed skills' names and descriptions, so a proposal can improve one by name. Absent: the reflection is exactly as before. */
  skillCatalog?: SkillCatalogPort;
  /** The Jarbas's own skills go in without a click (a skill made from this reflection, or an improvement of one it made); absent: they stay pending drafts. */
  skillAuto?: SkillAutoPort;
  /** An empty folder for the one-shot process. */
  workDir: () => string;
  broadcast(msg: ServerMessage): void;
  audit(actor: AuditActor, action: string, detail: Record<string, unknown>): void;
  log(msg: string, extra?: Record<string, unknown>): void;
  now?: () => number;
}

interface Job {
  kind: ReflectionKind;
  key: string;
  excerpt: Excerpt;
  manual: boolean;
}

/**
 * Reflection after finished work (Front 3, D5). The triggers are all here, on the daemon (a closed interface changes
 * nothing): a task done, a session stopped, a routine turn ended, or the user's button. Cost control, in this order:
 * switch on; one record per `source_key`; at least 600 useful characters; at most one call at a time and 5 minutes
 * apart (not for the button); at most `maxPorDia` calls and 120 000 input characters per local day. A skipped event is
 * recorded with a code, never silent and never retried; a failed call is recorded and not repeated. The model's answer is
 * validated whole and routed by this service: a note (always), memory proposals through the existing approval flow
 * (never saved here), a plan note and a pending skill draft (never installed). Audit: codes and counts only.
 */
export class ReflectionService {
  readonly #o: ReflectionServiceOptions;
  readonly #now: () => number;
  #off: (() => void) | undefined;
  #busy = false;
  readonly #jobs = new Set<Promise<unknown>>();

  constructor(o: ReflectionServiceOptions) {
    this.#o = o;
    this.#now = o.now ?? Date.now;
  }

  /** Subscribes to the sessions (a stopped session is a trigger). Calls left `pendente` by a stopped daemon are failed first. */
  start(): void {
    try {
      this.#o.reflections.failStale();
      this.#o.skills.expireDue();
    } catch (err) {
      this.#o.log('reflection start housekeeping failed', { error: errText(err) });
    }
    this.#off ??= this.#o.sessions.onSessionUpdate((s) => this.#onSession(s));
  }

  stop(): void {
    this.#off?.();
    this.#off = undefined;
  }

  /** Resolves when every job in flight has finished (tests, shutdown). */
  async settle(): Promise<void> {
    while (this.#jobs.size > 0) await Promise.allSettled([...this.#jobs]);
  }

  // ------------------------------------------------------------- triggers

  /** TaskService.onTaskDone: a task became `concluida`. */
  onTaskDone(taskId: number): void {
    if (!this.#on()) return;
    this.#spawn(() => {
      const base = `tarefa:${taskId}:concluida`;
      const n = this.#o.reflections.countByPrefix(base);
      const key = n === 0 ? base : `${base}:${n + 1}`;
      const excerpt = this.#taskExcerpt(taskId);
      return excerpt ? { kind: 'tarefa_concluida', key, excerpt, manual: false } : undefined;
    });
  }

  /** The brain host's turn end (`info.origin === 'routine'`): a routine ran. */
  onTurn(info: { origin: string; ok: boolean } | undefined): void {
    if (info?.origin !== 'routine' || !info.ok || !this.#on() || !this.#o.conversations) return;
    this.#spawn(() => {
      const conv = this.#o.conversations!.current();
      if (!conv) return undefined;
      const recent = this.#o.conversations!.lastMessages(conv.id, 8);
      const lastUser = recent.map((m) => m.role).lastIndexOf('user');
      if (lastUser < 0) return undefined;
      const turn = recent.slice(lastUser).map((m) => ({ role: m.role === 'user' ? ('user' as const) : ('jarbas' as const), text: m.text }));
      // the routine's name never reaches the daemon (only its text does): the key is the text's hash and the day
      const sig = createHash('sha256').update(turn[0]!.text).digest('hex').slice(0, 8);
      return { kind: 'rotina_rodada', key: `rotina:${sig}:${localDay(this.#now())}`, excerpt: buildRoutineExcerpt({ messages: turn }), manual: false };
    });
  }

  #onSession(s: SessionInfo): void {
    if (s.status !== 'stopped' || s.role === 'brain' || !this.#on()) return;
    const key = `sessao:${s.id}:fim`;
    if (this.#o.reflections.byKey(key)) return;
    this.#spawn(() => {
      const cfg = this.#o.vault.settings().reflexao;
      if (s.updatedAt - s.createdAt < cfg.minMinutos * 60_000) return undefined;
      if (this.#o.sessions.toolUseCount(s.id) < SESSION_MIN_TOOL_USES) return undefined;
      // a session of a task that was already reflected is covered by that reflection
      const taskId = this.#o.tasks?.taskOfSession(s.id);
      if (taskId !== undefined && this.#o.reflections.countByPrefix(`tarefa:${taskId}:concluida`) > 0) return undefined;
      const read = this.#o.sessions.readSession(s.id, REFLECTION_SESSION_OUTPUT_MAX);
      return { kind: 'sessao_encerrada', key, excerpt: buildSessionExcerpt({ title: read.title, preset: read.preset, minutes: minutes(s.updatedAt - s.createdAt), output: read.output }), manual: false };
    });
  }

  /**
   * "Refletir agora" (the user's click): ignores the 5-minute spacing only, never the daily ceiling, one at a time. Returns
   * the record. Throws a PT-BR error when the reflection is switched off or the source does not exist.
   */
  async reflectNow(source: ReflectionSource): Promise<ReflectionRow> {
    if (!this.#on()) throw new Error('a reflexão está desligada nas configurações do vault');
    let excerpt: Excerpt | undefined;
    let key: string;
    if (source.kind === 'task') {
      excerpt = this.#taskExcerpt(source.id);
      key = `manual:tarefa:${source.id}`;
    } else {
      const s = this.#o.sessions.get(source.id);
      if (!s) throw new Error('a sessão não existe');
      const read = this.#o.sessions.readSession(s.id, REFLECTION_SESSION_OUTPUT_MAX);
      excerpt = buildSessionExcerpt({ title: read.title, preset: read.preset, minutes: minutes(s.updatedAt - s.createdAt), output: read.output });
      key = `manual:sessao:${s.id}`;
    }
    if (!excerpt) throw new Error('a tarefa não existe');
    key = `${key}:${this.#o.reflections.countByPrefix(key) + 1}`;
    const rec = await this.#run({ kind: 'manual', key, excerpt, manual: true });
    if (!rec) throw new Error('a reflexão está desligada nas configurações do vault');
    return rec;
  }

  // --------------------------------------------------------------- lists

  list(limit?: number): ReflectionRow[] {
    return this.#o.reflections.list(limit);
  }

  skillProposals(): SkillProposal[] {
    return this.#o.skills.pending();
  }

  dismissSkillProposal(id: number): null {
    try {
      this.#o.skills.dismiss(id);
    } catch (err) {
      if (err instanceof SkillProposalError) throw new Error(err.message);
      throw err;
    }
    this.#o.audit('user', 'skill_proposal_dismissed', { id });
    return null;
  }

  /**
   * The user's click on "Criar tarefa a partir do plano": a new task with the plan's title and its steps in the card. It is
   * marked as written from untrusted content (a model read session text to make it). Once per reflection.
   */
  createTaskFromReflection(id: number): Task {
    const row = this.#o.reflections.get(id);
    if (!row?.plan) throw new Error('essa reflexão não tem plano');
    if (row.plan.taskId !== undefined) throw new Error(`o plano já virou a tarefa T${row.plan.taskId}`);
    if (!this.#o.tasks) throw new Error('tarefas indisponíveis');
    const task = this.#o.tasks.create('user', { title: safeCut(plain(row.plan.titulo), TASK_TITLE_MAX) }, { taintedWrite: true });
    const steps = safeCut(row.plan.passos.map((p, i) => `${i + 1}. ${plain(p)}`).join(' '), TASK_CARD_FIELD_MAX);
    const updated = this.#o.tasks.update('user', task.id, { card: { proximos_passos: steps } }, { taintedWrite: true });
    this.#o.reflections.setPlan(id, { ...row.plan, taskId: task.id });
    this.#o.audit('user', 'reflection_task_created', { reflectionId: id, taskId: task.id });
    return updated;
  }

  // ------------------------------------------------------------ internals

  #on(): boolean {
    return this.#o.vault.settings().reflexao.ligada;
  }

  #taskExcerpt(taskId: number): Excerpt | undefined {
    if (!this.#o.tasks) return undefined;
    let detail: TaskDetail;
    try {
      detail = this.#o.tasks.get(taskId);
    } catch {
      return undefined;
    }
    const sessions = detail.task.sessionIds.flatMap((sid) => {
      try {
        const r = this.#o.sessions.readSession(sid, REFLECTION_SESSION_OUTPUT_MAX);
        return [{ title: r.title, preset: r.preset, status: r.status, output: r.output }];
      } catch {
        return [];
      }
    });
    return buildTaskExcerpt({ task: detail.task, notes: detail.notes, sessions });
  }

  /** Runs a job off the caller's stack (an update, a session event, a turn end): never throws into it. */
  #spawn(make: () => Job | undefined): void {
    const p = Promise.resolve()
      .then(async () => {
        const job = make();
        if (job) await this.#run(job);
      })
      .catch((err: unknown) => this.#o.log('reflection job failed', { error: errText(err) }))
      .finally(() => this.#jobs.delete(p));
    this.#jobs.add(p);
  }

  #push(row: ReflectionRow): void {
    try {
      this.#o.broadcast({ type: 'reflection_update', record: reflectionWire(row) });
    } catch {
      // a push never breaks the flow
    }
  }

  #skip(row: ReflectionRow, status: 'ignorada' | 'indisponivel' | 'adiada_por_limite', code: string): ReflectionRow {
    const done = this.#o.reflections.finish(row.id, status, { code });
    this.#o.audit('system', 'reflection_skipped', { kind: row.kind, status, code });
    this.#push(done);
    return done;
  }

  async #run(job: Job): Promise<ReflectionRow | undefined> {
    const cfg = this.#o.vault.settings().reflexao;
    if (!cfg.ligada) return undefined;
    const repo = this.#o.reflections;
    const existing = repo.byKey(job.key);
    if (existing) return existing;
    // the counters as they were before this record exists (a `pendente` record would count itself)
    const busy = this.#busy || repo.running();
    const last = repo.lastCallAt();
    const callsToday = repo.countToday();
    const charsToday = repo.charsToday();
    const text = safeCut(redact(stripControl(job.excerpt.text)), REFLECTION_EXCERPT_MAX);
    const { record } = repo.begin(job.key, job.kind, text.length, job.excerpt.onlyUserInput);
    if (text.replace(/\s+/g, ' ').trim().length < REFLECTION_MIN_CHARS) return this.#skip(record, 'ignorada', 'entrada_curta');
    const reflect = this.#o.reflector();
    if (!reflect) return this.#skip(record, 'indisponivel', 'sem_claude');
    if (busy) return this.#skip(record, 'adiada_por_limite', 'em_andamento');
    if (!job.manual && last !== undefined && this.#now() - last < REFLECTION_SPACING_MS) return this.#skip(record, 'adiada_por_limite', 'intervalo');
    if (callsToday >= cfg.maxPorDia) return this.#skip(record, 'adiada_por_limite', 'limite_diario');
    if (charsToday + text.length > REFLECTION_DAILY_CHARS) return this.#skip(record, 'adiada_por_limite', 'limite_caracteres');

    this.#busy = true;
    const started = this.#now();
    let out: string;
    try {
      const installed = this.#o.skillCatalog?.names() ?? [];
      out = await reflect(text, { workDir: this.#o.workDir(), ...(cfg.modelo !== 'default' ? { model: cfg.modelo } : {}), ...(installed.length > 0 ? { skills: installed } : {}) });
    } catch (err) {
      // no second attempt: the failure is recorded with a code
      const done = repo.finish(record.id, 'falhou', { code: 'chamada', durationMs: this.#now() - started });
      this.#o.audit('system', 'reflection_failed', { kind: record.kind, code: 'chamada' });
      this.#o.log('reflection call failed', { error: err instanceof Error ? err.name : 'unknown' });
      this.#push(done);
      return done;
    } finally {
      this.#busy = false;
    }
    const durationMs = this.#now() - started;
    const parsed = parseReflection(out);
    if (!parsed.ok) {
      const done = repo.finish(record.id, 'invalida', { code: 'invalida', outChars: out.length, durationMs });
      this.#o.audit('system', 'reflection_failed', { kind: record.kind, code: 'invalida' });
      this.#push(done);
      return done;
    }
    return this.#route(record, parsed.value, out.length, durationMs, job.excerpt.userText);
  }

  /** The routing is the daemon's (D5). A failure in one destination never cancels the others; each leaves its own code. */
  async #route(record: ReflectionRow, r: Reflexao, outChars: number, durationMs: number, userText: readonly string[]): Promise<ReflectionRow> {
    const day = localDay(this.#now());
    const codes: string[] = [];
    const title = safeCut(vaultTitle(plain(r.titulo)), 100);
    const summary = safeCut(plain(r.resumo), 600);
    const routing: NoteRouting = { memories: [] };
    let plan: ReflectionRow['plan'] = null;

    // (c) the plan: a note in outputs/ (when there is a vault) and the plan kept on the record for the button
    if (r.plano) {
      plan = { titulo: safeCut(plain(r.plano.titulo), 100), passos: r.plano.passos.map((p) => safeCut(plain(p), 200)) };
      try {
        const made = this.#o.vault.writeNote('outputs', `Plano - ${plan.titulo}`, renderPlanNote(plan, day));
        if (made) routing.planLink = made.rel.replace(/\.md$/i, '');
        else codes.push('sem_vault');
      } catch (err) {
        codes.push(err instanceof VaultFsError ? 'plano_falhou' : 'plano_erro');
      }
    }

    // (d) the skill draft: a pending row, never installed
    let madeSkill = false;
    if (r.skill) {
      try {
        const draft = this.#o.skills.create({
          name: r.skill.nome,
          description: plain(r.skill.descricao),
          body: stripControl(redact(r.skill.corpo)).trim(),
          reason: plain(r.skill.motivo),
          reflectionId: record.id,
        });
        madeSkill = true;
        routing.skillName = r.skill.nome;
        routing.skillState = 'pendente';
        // the Jarbas's own skill goes in by itself (the same normalization as a preview; a skill that is not its own, the rate limit and any
        // refusal leave the draft pending for the user's preview)
        if (this.#o.skillAuto) {
          const auto = await this.#o.skillAuto.autoInstallProposal(draft.id, { userText });
          if (auto.ok) routing.skillState = auto.kind === 'nova' ? 'instalada' : 'melhorada';
        }
      } catch (err) {
        codes.push(err instanceof SkillProposalError ? `skill_${err.code}` : 'skill_erro');
      }
    }

    // (b) the memories: checked against what the user said (ONE grounding call for all of them) and saved on their own when supported;
    // a refused one (limits, scan, duplicate) or a discarded one does not stop the others
    let madeMemories = 0;
    const svc = this.#o.memory;
    if (r.memorias.length > 0 && !svc) routing.memories = r.memorias.map(() => 'sem memória');
    else if (r.memorias.length > 0 && svc) {
      const results = await svc.proposeFromReflection(
        r.memorias.map((m) => ({ operations: [{ tipo: 'adicionar' as const, categoria: m.categoria, texto: m.texto }], motivo: safeCut(plain(m.motivo), 200) })),
        { userText },
      );
      for (const res of results) {
        if (!res.ok) routing.memories.push(res.code === 'too_many_pending' ? 'sem vaga para propor' : `recusada (${res.code})`);
        else if (res.settled === 'saved') {
          madeMemories++;
          routing.memories.push(`guardada automaticamente (proposta #${res.id})`);
        } else if (res.settled === 'discarded') routing.memories.push(`não guardada: sem apoio nas falas do usuário (${res.code ?? 'descartada'}); fica em Descartadas`);
        else {
          madeMemories++;
          routing.memories.push(`proposta #${res.id}`);
        }
      }
    }

    // (a) the reflection note, always (when there is a vault)
    let notePath: string | null = null;
    try {
      const made = this.#o.vault.writeNote('reflexoes', title, renderReflectionNote(r, routing, day, record.kind));
      if (made) notePath = made.rel;
      else if (!codes.includes('sem_vault')) codes.push('sem_vault');
    } catch (err) {
      codes.push(err instanceof VaultFsError ? 'nota_falhou' : 'nota_erro');
    }

    const done = this.#o.reflections.finish(record.id, 'ok', {
      code: codes[0] ?? null,
      title,
      summary,
      notePath,
      plan,
      madeMemories,
      madePlan: plan !== null,
      madeSkill,
      outChars,
      durationMs,
    });
    this.#o.audit('system', 'reflection_done', {
      kind: record.kind,
      memories: madeMemories,
      plan: plan !== null,
      skill: madeSkill,
      note: notePath !== null,
      codes,
      inChars: record.inChars,
      outChars,
      ms: durationMs,
    });
    this.#push(done);
    return done;
  }
}
