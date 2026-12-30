import { randomBytes } from 'node:crypto';
import {
  type AuditActor,
  classifyLearnable,
  classifyTool,
  describeRisk,
  spokenRisk,
  inspectCommand,
  type Learnable,
  type LearnedRule,
  normalizeRoot,
  type PathScope,
  type PermissionCountsRepo,
  type RulesRepo,
} from '@jarbas/core';
import { looksReadOnly } from '@jarbas/protocol';
import type { AnswerDecision, ConfirmRisk, LearnOffer, PermissionCard, PermissionStyle, ServerMessage } from '@jarbas/protocol';
import { DESTRUCTIVE_CLICK_ONLY } from './brain-requests';
import { isReadOnlyTool } from './mcp-external';

/** How long a card waits for the click; below the hook's own wait (HOOK_TIMEOUT_S), so the card ends first. */
export const PERMISSION_CARD_TTL_MS = 90_000;
/** Approvals by click that raise the "leave it always allowed?" offer, per style (plan D4). */
const SUGGEST_AFTER: Readonly<Record<PermissionStyle, number>> = { decide: 3, balanced: 3, auto: 2 };
/** Declining an offer silences that command for this many more approvals. */
const SNOOZE_APPROVALS = 10;
const MAX_SUGGESTIONS = 50;
const SUMMARY_MAX = 1000;

/**
 * How a card ended, as the hook route sees it. `allow_*` are the only outcomes that let the tool run; timeout, a cancelled
 * card and an unavailable UI all fall back to Claude's own terminal prompt (they are never an allow).
 */
export type CardOutcome = 'allow_once' | 'allow_learned' | 'deny' | 'timeout' | 'cancelled' | 'unavailable';

/** The fixed answer to a bare "sim"/"permite" on anything that is not known to be harmless: the number is required (or the click). */
export const NEEDS_NUMBER = 'diga confirmo e o número';

/** Session tools that only look: the whole "sem risco" list besides a Bash command the classifier calls safe and a read-only-named MCP tool. */
const READ_ONLY_SESSION_TOOLS: ReadonlySet<string> = new Set(['Read', 'Glob', 'Grep', 'LS', 'WebSearch']);

/** What a spoken answer gets back. Jarbas says it, so none of them ends with the words that would release a card. */
export const VOICE_ALLOWED = 'Autorizado.';
export const VOICE_REFUSED = 'Recusado.';
export const VOICE_CARD_GONE = 'esse pedido já terminou';
export const VOICE_WHICH = 'diga o pedido e o número';
export const voiceNeedsPhrase = (n: number): string => `pedido destrutivo: diga autorizo o pedido ${n}, com o número, para liberar`;

export const voiceCardNeedsClick = (n: number): string => `o pedido #${n} precisa do clique no botão do cartão`;

export interface PermissionCardsOptions {
  broadcast(msg: ServerMessage): void;
  hasControlClient(): boolean;
  /** Codes and counts only: never the command, a path or any text of the request. */
  audit(actor: AuditActor, action: string, detail: Record<string, unknown>): void;
  rules: RulesRepo;
  counts: PermissionCountsRepo;
  nextNumber(): number;
  style(): PermissionStyle;
  /** After a rule is learned: the daemon re-runs the gate over the project's other open cards (see closeByRule). */
  reevaluate(projectRoot: string): void;
  /** "Aceitar minha voz também em pedido destrutivo"; absent: off. */
  voiceRisk?: () => boolean;
  /** Whose session asks, for the spoken line; absent: Claude. */
  agentOf?: (sessionId: string) => 'claude' | 'codex';
  /** The Jarbas' own paths, so a command that touches them is never learnable. */
  protectedPaths?: () => readonly string[];
  ttlMs?: number;
  now?: () => number;
}

export interface CardRequest {
  sessionId: string;
  projectRoot: string;
  title?: string;
  tool: string;
  input: Record<string, unknown>;
  /** Ignored when the daemon finds risk itself; it can only add risk, never remove it. */
  risk?: ConfirmRisk;
}

interface Pending {
  card: PermissionCard;
  projectRoot: string;
  tool: string;
  input: Record<string, unknown>;
  /** Classification the daemon made itself, used for every learning decision. */
  learnable: Learnable;
  /** A destructive/unreadable request, or one a spoken answer must not approve. */
  clickOnly: boolean;
  timer: NodeJS.Timeout;
  settle(outcome: CardOutcome): void;
}

interface Suggestion {
  id: string;
  projectRoot: string;
  kind: LearnedRule['kind'];
  value: string;
}

/** `Bash` input's command as the gate sees it. */
const commandOf = (input: Record<string, unknown>): string => (typeof input.command === 'string' ? input.command.trim() : '');

/** C0 (but not \n), DEL and C1 controls. */
const CONTROLS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g;

function summaryOf(tool: string, input: Record<string, unknown>): string {
  let text: string;
  if (tool === 'Bash') text = commandOf(input);
  else if (tool === 'WebFetch' && typeof input.url === 'string') text = input.url;
  else {
    try {
      text = JSON.stringify(input) ?? '';
    } catch {
      text = '';
    }
  }
  // The session's text is data for the user to read: a raw control character (a carriage return that rewrites the line,
  // an ESC that starts a terminal sequence) never travels; each one becomes the visible mark ⟨U+XXXX⟩, newlines stay.
  return text.replace(CONTROLS, (c) => `⟨U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}⟩`).slice(0, SUMMARY_MAX);
}

function riskOf(tool: string, input: Record<string, unknown>, given: ConfirmRisk | undefined): ConfirmRisk | undefined {
  if (tool !== 'Bash') return given;
  const command = commandOf(input);
  if (command === '') return given;
  const verdict = inspectCommand(command).verdict;
  if (verdict.kind === 'safe') return given;
  const text = describeRisk(command);
  const reasons = verdict.kind === 'destructive' ? [...verdict.reasons] : [verdict.reason];
  return {
    kind: verdict.kind,
    reasons: reasons.slice(0, 8).map((r) => r.slice(0, 200) || 'comando que o Jarbas não consegue ler'),
    ...(text ? { does: text.does.slice(0, 200), may: text.may.slice(0, 200) } : {}),
  };
}

/**
 * Explicit allowlist of "sem risco" (a card nobody needs to arm for): a read-only session tool, a Bash command with a safe verdict,
 * an MCP tool whose name reads as a read. Unknown means NOT safe: WebFetch, Write/Edit, other MCP tools, anything new.
 */
function lowRisk(tool: string, input: Record<string, unknown>, risk: ConfirmRisk | undefined): boolean {
  if (risk !== undefined) return false;
  if (READ_ONLY_SESSION_TOOLS.has(tool)) return true;
  if (tool === 'Bash') return commandOf(input) !== '';
  if (tool.startsWith('mcp__')) {
    const name = tool.split('__').slice(2).join('__');
    return name !== '' && isReadOnlyTool(name);
  }
  return false;
}

/** What is asked, to be said after "quer": fixed words by tool and classification, nothing the session wrote. */
function asksOf(tool: string, input: Record<string, unknown>, risk: ConfirmRisk | undefined, l: Learnable): string {
  if (tool === 'Bash') {
    const risky = spokenRisk(commandOf(input));
    if (risky !== undefined) return risky;
    if (risk !== undefined) return 'rodar um comando destrutivo';
    return l.kind === 'never' && (l.code === 'paths' || l.code === 'cwd') ? 'rodar um comando que mexe fora da pasta do projeto' : 'rodar um comando';
  }
  if (risk !== undefined) return 'fazer uma ação destrutiva';
  if (tool === 'Edit' || tool === 'Write' || tool === 'MultiEdit' || tool === 'NotebookEdit') return 'editar arquivos';
  if (tool === 'WebFetch') return 'abrir uma página na internet';
  if (tool === 'WebSearch') return 'buscar na internet';
  if (READ_ONLY_SESSION_TOOLS.has(tool)) return 'ler arquivos';
  if (tool.startsWith('mcp__')) return 'usar uma ferramenta externa';
  return 'usar uma ferramenta';
}

function offerOf(kind: LearnedRule['kind'], value: string, prefix = false): LearnOffer {
  if (kind === 'tool_domain') return { kind, label: `buscar em ${value}`.slice(0, 200) };
  if (kind === 'mcp_tool') return { kind, label: value.slice(0, 200) };
  return { kind, label: prefix ? `${value} (com argumentos simples)`.slice(0, 200) : value.slice(0, 200) };
}

/**
 * The Claude permission requests waiting for a click (plan "Decisões" D2). One card per request, never merged: a click
 * on one card must not release calls the user did not see. Independent of the brain's confirmations, which allow one
 * at a time. A card is answered only by `answer` (a control client's click); `answerSpoken` can only approve once,
 * and never a request with risk.
 */
export class PermissionCards {
  private readonly byId = new Map<string, Pending>();
  private readonly suggestions = new Map<string, Suggestion>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(private readonly opts: PermissionCardsOptions) {
    this.ttlMs = opts.ttlMs ?? PERMISSION_CARD_TTL_MS;
    this.now = opts.now ?? Date.now;
  }

  list(): PermissionCard[] {
    return [...this.byId.values()].map((p) => p.card);
  }

  /** The open cards of a project, for the daemon's re-evaluation after a rule is learned. */
  pendingForProject(projectRoot: string): { id: string; sessionId: string; tool: string; input: Record<string, unknown> }[] {
    const key = normalizeRoot(projectRoot);
    return [...this.byId.values()]
      .filter((p) => normalizeRoot(p.projectRoot) === key)
      .map((p) => ({ id: p.card.id, sessionId: p.card.sessionId, tool: p.tool, input: p.input }));
  }

  /** Holds until a click. `unavailable` when no control client is connected (nothing is shown). */
  ask(req: CardRequest, signal: AbortSignal): Promise<CardOutcome> {
    if (signal.aborted) return Promise.resolve('cancelled');
    if (!this.opts.hasControlClient()) {
      this.opts.audit('system', 'permission_card_unavailable', { sessionId: req.sessionId, tool: req.tool });
      return Promise.resolve('unavailable');
    }
    const risk = riskOf(req.tool, req.input, req.risk);
    const learnable = this.classify(req.tool, req.input, req.projectRoot);
    const style = this.opts.style();
    const learn = risk === undefined && style !== 'decide' ? this.learnOf(req.tool, learnable) : undefined;
    const createdAt = this.now();
    const voice = risk === undefined ? 'yes' : risk.kind === 'destructive' && this.opts.voiceRisk?.() === true ? 'phrase' : 'click';
    const card: PermissionCard = {
      id: randomBytes(16).toString('hex'),
      number: this.opts.nextNumber(),
      sessionId: req.sessionId,
      tool: req.tool.slice(0, 128),
      summary: summaryOf(req.tool, req.input),
      ...(req.title !== undefined ? { title: req.title.slice(0, 200) } : {}),
      ...(risk !== undefined ? { risk } : {}),
      ...(risk === undefined && !lowRisk(req.tool, req.input, risk) ? { careful: true as const } : {}),
      spoken: { agent: this.opts.agentOf?.(req.sessionId) ?? 'claude', asks: asksOf(req.tool, req.input, risk, learnable), voice },
      ...(learn !== undefined ? { learn } : {}),
      style,
      createdAt,
      expiresAt: createdAt + this.ttlMs,
    };
    const clickOnly = risk !== undefined || !this.voiceMay(req.tool, learnable);
    return new Promise<CardOutcome>((resolve) => {
      const onAbort = () => this.finish(card.id, 'cancelled');
      const timer = setTimeout(() => this.finish(card.id, 'timeout'), this.ttlMs);
      timer.unref();
      this.byId.set(card.id, {
        card,
        projectRoot: req.projectRoot,
        tool: req.tool,
        input: req.input,
        learnable,
        clickOnly,
        timer,
        settle: (outcome) => {
          signal.removeEventListener('abort', onAbort);
          resolve(outcome);
        },
      });
      signal.addEventListener('abort', onAbort, { once: true });
      this.opts.audit('system', 'permission_card_opened', {
        requestId: card.id,
        number: card.number,
        sessionId: req.sessionId,
        tool: card.tool,
        ...(risk !== undefined ? { risk: risk.kind } : {}),
      });
      this.opts.broadcast({ type: 'permission_card', card });
    });
  }

  /**
   * A control client's click. `always_*` is decided here, never by what the client says: a card with risk, a style that
   * does not offer it, and anything the classifier will not learn all refuse (and nothing is written).
   */
  answer(requestId: string, decision: AnswerDecision, via: 'click'): void {
    const p = this.byId.get(requestId);
    if (!p) throw new Error('unknown or expired permission card');
    if (decision === 'once') {
      this.audit('permission_answered', { requestId, by: 'user', via, decision });
      this.finish(requestId, 'allow_once');
      this.countApproval(p);
      return;
    }
    if (decision === 'deny') {
      this.audit('permission_answered', { requestId, by: 'user', via, decision });
      this.finish(requestId, 'deny');
      return;
    }
    const rule = this.ruleFor(p, decision);
    this.opts.rules.addLearned(p.projectRoot, { kind: rule.kind, value: rule.value, origin: 'card' });
    this.audit('permission_answered', { requestId, by: 'user', via, decision });
    this.audit('rule_learned', { kind: rule.kind });
    this.opts.counts.reset(p.projectRoot, rule.exactKind, rule.exactValue);
    this.finish(requestId, 'allow_learned');
    this.opts.reevaluate(p.projectRoot);
  }

  /**
   * A rule the gate now covers closes an open card of the same project. Never a card with risk or one that only a click
   * may answer: the gate refuses those anyway, this is the second lock.
   */
  closeByRule(requestId: string): void {
    const p = this.byId.get(requestId);
    if (!p || p.card.risk !== undefined) return;
    this.audit('permission_answered', { requestId, by: 'rule', via: 'rule', decision: 'once' });
    this.finish(requestId, 'allow_learned');
  }

  /**
   * "permite" / "confirmo N" by voice: approves once, and only a card without risk. Without a number it applies only when
   * exactly one card is open. Refusing is always safe and works. Never teaches a rule, never feeds the offer count.
   */
  answerSpoken(number: number | undefined, approve: boolean, via: 'voice' | 'typed' = 'voice'): { notice: string; applied: boolean } {
    const open = [...this.byId.values()];
    if (open.length === 0) return { notice: 'não há pedido de permissão aberto', applied: false };
    let target: Pending | undefined;
    if (number === undefined) {
      if (open.length > 1) return { notice: `tem ${open.length} pedidos: diga confirmo N`, applied: false };
      target = open[0];
    } else {
      target = open.find((p) => p.card.number === number);
      if (!target) return { notice: `não há pedido de permissão #${number}`, applied: false };
    }
    if (!target) return { notice: 'não há pedido de permissão aberto', applied: false };
    const n = target.card.number;
    // a typed "confirmo N" on a destructive card gets the same fixed answer as on a brain request, at once
    // a bare "permite" (no number) never answers a request that is not known to be harmless
    if (approve && number === undefined && target.card.careful === true && target.card.risk === undefined) return { notice: NEEDS_NUMBER, applied: false };
    if (approve && target.clickOnly) return { notice: via === 'typed' && target.card.risk !== undefined ? DESTRUCTIVE_CLICK_ONLY : voiceCardNeedsClick(n), applied: false };
    this.audit('permission_answered', { requestId: target.card.id, by: 'user', via, decision: approve ? 'once' : 'deny' });
    this.finish(target.card.id, approve ? 'allow_once' : 'deny');
    return { notice: approve ? `pedido #${n} liberado` : `pedido #${n} recusado`, applied: true };
  }

  /**
   * The user's spoken answer (voice_card_answer). A no always refuses. A yes allows once and never teaches a rule: any
   * card without risk; a destructive one only with the switch on and the full phrase ("autorizo o pedido N"); an
   * unreadable one never. `only` (a bare word after a wake) needs exactly one open card. Anything else changes nothing.
   */
  answerVoice(number: number, yes: boolean, form: 'bound' | 'only' | 'numbered' | 'phrase'): { notice: string; applied: boolean } {
    const target = [...this.byId.values()].find((p) => p.card.number === number);
    const riskSwitch = this.opts.voiceRisk?.() === true;
    const refused = (notice: string, code: string): { notice: string; applied: boolean } => {
      this.audit('permission_voice_refused', { ...(target ? { requestId: target.card.id } : {}), code, riskSwitch });
      return { notice, applied: false };
    };
    if (!target) return refused(VOICE_CARD_GONE, 'gone');
    if (form === 'only' && this.byId.size !== 1) return refused(VOICE_WHICH, 'ambiguous');
    const risk = target.card.risk;
    if (yes && risk !== undefined) {
      if (!riskSwitch || risk.kind !== 'destructive') return refused(voiceCardNeedsClick(number), 'click_only');
      if (form !== 'phrase') return refused(voiceNeedsPhrase(number), 'phrase_required');
    }
    this.audit('permission_answered', { requestId: target.card.id, by: 'user', via: 'voice', decision: yes ? 'once' : 'deny', riskSwitch });
    this.finish(target.card.id, yes ? 'allow_once' : 'deny');
    return { notice: yes ? VOICE_ALLOWED : VOICE_REFUSED, applied: true };
  }

  /** Is a card with this visible number open? (the daemon routes `confirmo N` / `recuso N` by it) */
  hasNumber(number: number): boolean {
    return [...this.byId.values()].some((p) => p.card.number === number);
  }

  cancelSession(sessionId: string): void {
    for (const p of [...this.byId.values()]) if (p.card.sessionId === sessionId) this.finish(p.card.id, 'cancelled');
  }

  cancelAll(): void {
    for (const id of [...this.byId.keys()]) this.finish(id, 'cancelled');
  }

  /** The answer to a "leave it always allowed?" offer. An offer is used once; the rule is classified again before it is stored. */
  answerSuggestion(id: string, accept: boolean): void {
    const s = this.suggestions.get(id);
    if (!s) throw new Error('unknown or expired rule suggestion');
    this.suggestions.delete(id);
    if (!accept) {
      this.opts.counts.snooze(s.projectRoot, s.kind, s.value, SNOOZE_APPROVALS);
      this.audit('rule_suggestion_declined', { kind: s.kind });
      return;
    }
    const again = this.revalidate(s.kind, s.value, s.projectRoot);
    if (!again) {
      this.audit('permission_learn_refused', { code: 'revalidate' });
      throw new Error('this rule can no longer be learned');
    }
    this.opts.rules.addLearned(s.projectRoot, { kind: s.kind, value: s.value, origin: 'suggestion' });
    this.audit('rule_learned', { kind: s.kind });
    this.opts.counts.reset(s.projectRoot, s.kind, s.value);
    this.opts.reevaluate(s.projectRoot);
  }

  // ---- internals ----

  private audit(action: string, detail: Record<string, unknown>): void {
    this.opts.audit(detail.by === 'rule' ? 'rule' : 'user', action, detail);
  }

  private scope(projectRoot: string): PathScope {
    return { projectRoot, protectedPaths: this.opts.protectedPaths?.() ?? [] };
  }

  private classify(tool: string, input: Record<string, unknown>, projectRoot: string): Learnable {
    if (tool === 'Bash') return classifyLearnable(commandOf(input), this.scope(projectRoot));
    return classifyTool(tool, input);
  }

  private learnOf(tool: string, l: Learnable): { exact: LearnOffer; prefix?: LearnOffer } | undefined {
    if (l.kind === 'never') return undefined;
    const kind = tool === 'Bash' ? 'command_exact' : tool === 'WebFetch' ? 'tool_domain' : 'mcp_tool';
    return {
      exact: offerOf(kind, l.value),
      ...(tool === 'Bash' && l.prefix !== undefined ? { prefix: offerOf('command_prefix', l.prefix, true) } : {}),
    };
  }

  /** A spoken "permite" is for ordinary requests: not file edits (they asked because of the place), not paths outside the project. */
  private voiceMay(tool: string, l: Learnable): boolean {
    if (tool === 'Bash') return !(l.kind === 'never' && (l.code === 'paths' || l.code === 'cwd'));
    return tool === 'WebFetch' || tool === 'WebSearch' || tool.startsWith('mcp__');
  }

  /** What "always" would store, recomputed from the stored request (the client's message carries only the decision). */
  private ruleFor(p: Pending, decision: 'always_exact' | 'always_prefix'): { kind: LearnedRule['kind']; value: string; exactKind: LearnedRule['kind']; exactValue: string } {
    const refuse = (code: string): never => {
      this.audit('permission_learn_refused', { requestId: p.card.id, code });
      throw new Error('this request cannot become a rule');
    };
    if (p.card.risk !== undefined) return refuse('risk');
    if (p.card.style === 'decide' || this.opts.style() === 'decide') return refuse('style');
    const l = p.learnable;
    if (l.kind === 'never') return refuse(l.code);
    const exactKind: LearnedRule['kind'] = p.tool === 'Bash' ? 'command_exact' : p.tool === 'WebFetch' ? 'tool_domain' : 'mcp_tool';
    if (decision === 'always_exact') return { kind: exactKind, value: l.value, exactKind, exactValue: l.value };
    if (p.tool !== 'Bash' || l.prefix === undefined) return refuse('no_prefix');
    return { kind: 'command_prefix', value: l.prefix, exactKind, exactValue: l.value };
  }

  private revalidate(kind: LearnedRule['kind'], value: string, projectRoot: string): boolean {
    let l: Learnable;
    if (kind === 'command_exact') l = classifyLearnable(value, this.scope(projectRoot));
    else if (kind === 'tool_domain') l = classifyTool('WebFetch', { url: `https://${value}/` });
    else if (kind === 'mcp_tool') l = classifyTool(value, {});
    else return false;
    return l.kind === 'exact' && l.value === value;
  }

  /** A click on "once" for a learnable request counts toward the offer; the offer needs the style's threshold. */
  private countApproval(p: Pending): void {
    const l = p.learnable;
    if (l.kind === 'never' || p.card.risk !== undefined) return;
    const kind: LearnedRule['kind'] = p.tool === 'Bash' ? 'command_exact' : p.tool === 'WebFetch' ? 'tool_domain' : 'mcp_tool';
    const total = this.opts.counts.bump(p.projectRoot, kind, l.value);
    if (total < SUGGEST_AFTER[this.opts.style()]) return;
    if ([...this.suggestions.values()].some((s) => s.projectRoot === p.projectRoot && s.kind === kind && s.value === l.value)) return;
    if (this.suggestions.size >= MAX_SUGGESTIONS) {
      const oldest = this.suggestions.keys().next().value;
      if (oldest !== undefined) this.suggestions.delete(oldest);
    }
    const id = randomBytes(16).toString('hex');
    this.suggestions.set(id, { id, projectRoot: p.projectRoot, kind, value: l.value });
    const offer = offerOf(kind, l.value);
    this.audit('rule_suggested', { kind });
    this.opts.broadcast({
      type: 'rule_suggestion',
      id,
      projectRoot: p.projectRoot,
      count: total,
      learn: offer,
      text: `Você já liberou "${offer.label.slice(0, 120)}" ${total} vezes. Deixar sempre liberado neste projeto?`.slice(0, 200),
    });
  }

  private finish(requestId: string, outcome: CardOutcome): void {
    const p = this.byId.get(requestId);
    if (!p) return;
    this.byId.delete(requestId);
    clearTimeout(p.timer);
    if (outcome === 'timeout') this.opts.audit('system', 'permission_card_timeout', { requestId });
    if (outcome === 'cancelled') this.opts.audit('system', 'permission_card_cancelled', { requestId });
    const wire = outcome === 'allow_once' || outcome === 'allow_learned' ? 'allow' : outcome === 'deny' ? 'deny' : outcome === 'timeout' ? 'timeout' : 'cancelled';
    this.opts.broadcast({ type: 'permission_card_resolved', requestId, outcome: wire });
    p.settle(outcome);
  }
}
