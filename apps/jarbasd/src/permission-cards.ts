import { randomBytes } from 'node:crypto';
import path from 'node:path';
import {
  type AuditActor,
  classifyLearnable,
  classifyTool,
  describeRisk,
  spokenCommand,
  spokenRisk,
  inspectCommand,
  isGuardedPath,
  isInside,
  isUnderAny,
  realResolve,
  type Inspection,
  type Learnable,
  type LearnedRule,
  normalizeRoot,
  type PathScope,
  type PermissionCountsRepo,
  type RulesRepo,
} from '@jarbas/core';
import { looksReadOnly, REMOTE_PC_ONLY } from '@jarbas/protocol';
import type { AnswerDecision, ConfirmRisk, LearnOffer, PermissionCard, PermissionStyle, PhoneView, ServerMessage } from '@jarbas/protocol';
import { DESTRUCTIVE_CLICK_ONLY } from './brain-requests';
import { isReadOnlyTool } from './mcp-external';
import { phoneBody } from './remote-access';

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
export const voiceNeedsPhrase = (n: number): string => `para esse pedido, diga autorizo o pedido ${n}, com o número, para liberar`;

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
  agentOf?: (sessionId: string) => 'claude' | 'codex' | 'antigravity' | 'opencode';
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

/** The request's text, whole: the card shows its start, the phone all of it. */
function textOf(tool: string, input: Record<string, unknown>): string {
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
  return text.replace(CONTROLS, (c) => `⟨U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}⟩`);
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

/** What the voice rules need to know about a request. */
export interface VoiceRequest {
  tool: string;
  input: Record<string, unknown>;
  risk: ConfirmRisk | undefined;
  projectRoot: string;
  protectedPaths: readonly string[];
}

/**
 * What a spoken yes may release: `yes` any form of yes; `phrase` only "autorizo o pedido N"; `click` none.
 * `unknown`: a tool nobody can say what it does.
 */
export interface VoiceGate {
  voice: 'yes' | 'phrase' | 'click';
  unknown?: true;
}

const EDIT_TOOLS: ReadonlySet<string> = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const EDIT_PATH_KEYS = ['file_path', 'path', 'notebook_path'] as const;
const WEB_TOOLS: ReadonlySet<string> = new Set(['WebFetch', 'WebSearch']);

/** The paths an edit writes; undefined when there is none or one is not a text. */
function editPaths(input: Record<string, unknown>): string[] | undefined {
  const given = EDIT_PATH_KEYS.map((k) => input[k]).filter((v) => v !== undefined);
  return given.length > 0 && given.every((v) => typeof v === 'string' && v !== '') ? (given as string[]) : undefined;
}

/**
 * Agent or automation configuration, or the Jarbas's own files, by name or through a link. Inside the project only the
 * part below its root is judged, so a project that itself lives under such a folder is not all of it guarded.
 */
function guarded(raw: string, r: VoiceRequest): boolean {
  const abs = path.resolve(r.projectRoot, raw);
  const below = (root: string, target: string): string => (isInside(root, target) ? path.relative(root, target) : target);
  return isGuardedPath(below(r.projectRoot, abs)) || isGuardedPath(below(realResolve(r.projectRoot), realResolve(abs))) || isUnderAny(abs, r.protectedPaths);
}

/** Inside the project, by name and after following links. */
function inProject(raw: string, r: VoiceRequest): boolean {
  const abs = path.resolve(r.projectRoot, raw);
  return isInside(r.projectRoot, abs) && isInside(realResolve(r.projectRoot), realResolve(abs));
}

/** The words and redirect targets of a line, cut where a path can be glued to something else (`--x=.env`, a script text). */
function commandTokens(inspection: Inspection): string[] {
  return inspection.commands.flatMap((c) =>
    [...c.words.flatMap((w) => [w.text, w.bare]), ...c.redirects.map((x) => x.target)].flatMap((t) => [t, ...t.split(/[\s'"`(),;=<>|&{}[\]]+/)]),
  );
}

/**
 * The one rule for what the voice may release, used for the card's spoken line and again when the answer arrives (with
 * the switch as it is then). A no is not judged here: it always refuses.
 */
export function voiceGate(r: VoiceRequest, riskSwitch: boolean): VoiceGate {
  const phrase = riskSwitch ? 'phrase' : 'click';
  if (r.risk !== undefined) return { voice: r.risk.kind === 'destructive' ? phrase : 'click' };
  if (r.tool === 'Bash') {
    const line = commandOf(r.input);
    if (line === '') return { voice: 'click' };
    const inspection = inspectCommand(line);
    // outside the project nobody hears where: a startup folder or a shell profile runs later
    return { voice: reachesOutside(inspection, r.projectRoot) || commandTokens(inspection).some((t) => t !== '' && guarded(t, r)) ? 'click' : 'yes' };
  }
  if (EDIT_TOOLS.has(r.tool)) {
    const paths = editPaths(r.input);
    return { voice: paths === undefined || paths.some((p) => guarded(p, r) || !inProject(p, r)) ? 'click' : 'yes' };
  }
  if (READ_ONLY_SESSION_TOOLS.has(r.tool) || WEB_TOOLS.has(r.tool)) return { voice: 'yes' };
  const mcpName = r.tool.startsWith('mcp__') ? r.tool.split('__').slice(2).join('__') : '';
  if (mcpName !== '' && isReadOnlyTool(mcpName)) return { voice: 'yes' };
  return { voice: phrase, unknown: true };
}

/** The fields of a Bash request that change nothing about what the command may reach. */
const BASH_PLAIN_KEYS: ReadonlySet<string> = new Set(['command', 'description', 'timeout', 'run_in_background']);
/**
 * Whether the phone may release a request once. Outside the project, the agent's own configuration and what nobody can read
 * stay on the PC whatever the switch says; a destructive one (or a tool nobody can say what it does) needs the switch.
 */
export function remoteMay(r: VoiceRequest, riskSwitch: boolean): boolean {
  if (r.risk?.kind === 'unparseable') return false;
  if (r.tool === 'Bash') {
    // the phone shows the command only: an option it does not show (no sandbox, a remote host…) is decided on the PC
    if (Object.keys(r.input).some((k) => !BASH_PLAIN_KEYS.has(k))) return false;
    const line = commandOf(r.input);
    if (line === '') return false;
    const inspection = inspectCommand(line);
    if (reachesOutside(inspection, r.projectRoot) || commandTokens(inspection).some((t) => t !== '' && guarded(t, r))) return false;
  } else if (EDIT_TOOLS.has(r.tool)) {
    const paths = editPaths(r.input);
    if (paths === undefined || paths.some((p) => guarded(p, r) || !inProject(p, r))) return false;
  } else if (READ_ONLY_SESSION_TOOLS.has(r.tool)) {
    const paths = EDIT_PATH_KEYS.map((k) => r.input[k]).filter((v): v is string => typeof v === 'string' && v !== '');
    if (paths.some((p) => guarded(p, r) || !inProject(p, r))) return false;
    if (r.tool === 'Glob' && typeof r.input.pattern === 'string' && /^([~\\/]|[A-Za-z]:)|\.\./.test(r.input.pattern)) return false;
  }
  if (r.risk !== undefined) return riskSwitch;
  return voiceGate(r, true).unknown === true ? riskSwitch : true;
}

/** Does any word of the line point outside the project? */
function reachesOutside(inspection: Inspection, projectRoot: string): boolean {
  return commandTokens(inspection).some(
    (t) => (/^(~|[A-Za-z]:|[\\/].{2,})/.test(t) || t.split(/[\\/]/).includes('..')) && (t.startsWith('~') || !isInside(projectRoot, path.resolve(projectRoot, t))),
  );
}

/** What is asked, to be said after "quer": fixed words by tool and classification, nothing the session wrote. */
function asksOf(r: VoiceRequest): string {
  if (r.tool === 'Bash') {
    const line = commandOf(r.input);
    const risky = spokenRisk(line);
    if (risky !== undefined) return risky;
    if (r.risk !== undefined) return 'rodar um comando destrutivo';
    const inspection = inspectCommand(line);
    return reachesOutside(inspection, r.projectRoot) ? `${spokenCommand(line)}, fora da pasta do projeto` : spokenCommand(line);
  }
  if (r.risk !== undefined) return 'fazer uma ação destrutiva';
  if (EDIT_TOOLS.has(r.tool)) {
    const paths = editPaths(r.input);
    if (paths === undefined) return 'editar arquivos';
    if (paths.some((p) => guarded(p, r))) return 'mudar a configuração do agente';
    return paths.every((p) => inProject(p, r)) ? 'editar um arquivo do projeto' : 'editar um arquivo fora do projeto';
  }
  if (r.tool === 'WebFetch') return 'abrir uma página na internet';
  if (r.tool === 'WebSearch') return 'buscar na internet';
  if (READ_ONLY_SESSION_TOOLS.has(r.tool)) return 'ler arquivos';
  if (r.tool.startsWith('mcp__')) return 'usar uma ferramenta externa';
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
    const request = this.voiceRequest(req.tool, req.input, risk, req.projectRoot);
    const agent = this.opts.agentOf?.(req.sessionId) ?? 'claude';
    const card: PermissionCard = {
      id: randomBytes(16).toString('hex'),
      number: this.opts.nextNumber(),
      sessionId: req.sessionId,
      tool: req.tool.slice(0, 128),
      summary: textOf(req.tool, req.input).slice(0, SUMMARY_MAX),
      ...(req.title !== undefined ? { title: req.title.slice(0, 200) } : {}),
      ...(risk !== undefined ? { risk } : {}),
      ...(risk === undefined && !lowRisk(req.tool, req.input, risk) ? { careful: true as const } : {}),
      spoken: { agent, asks: asksOf(request), ...voiceGate(request, this.opts.voiceRisk?.() === true) },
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

  /** The open cards as the phone gets them, with the verdict `answerRemote` will give (the switch as it is now). */
  listForPhone(riskSwitch: boolean): PermissionCard[] {
    return [...this.byId.values()].map((p) => ({ ...p.card, phone: this.phoneView(p, riskSwitch) }));
  }

  private phoneView(p: Pending, riskSwitch: boolean): PhoneView {
    const { body, truncated } = phoneBody(textOf(p.tool, p.input));
    return { body, truncated, mayApprove: !truncated && remoteMay(this.voiceRequest(p.tool, p.input, p.card.risk, p.projectRoot), riskSwitch) };
  }

  /**
   * The phone's answer: once or no, never a rule, and never counted towards the "leave it always allowed?" offer (nothing
   * learned changes from the phone).
   */
  answerRemote(requestId: string, decision: 'once' | 'deny', riskSwitch: boolean): void {
    const p = this.byId.get(requestId);
    if (!p) throw new Error('unknown or expired permission card');
    if (decision === 'once' && !this.phoneView(p, riskSwitch).mayApprove) {
      this.audit('permission_remote_refused', { requestId, riskSwitch });
      throw new Error(REMOTE_PC_ONLY);
    }
    this.audit('permission_answered', { requestId, by: 'user', via: 'remote', decision });
    this.finish(requestId, decision === 'once' ? 'allow_once' : 'deny');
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
    // a spoken "sim" releases no more here than through voice_card_answer
    if (approve && (target.clickOnly || (via === 'voice' && this.gateOf(target, false).voice !== 'yes'))) return { notice: via === 'typed' && target.card.risk !== undefined ? DESTRUCTIVE_CLICK_ONLY : voiceCardNeedsClick(n), applied: false };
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
    if (yes) {
      const gate = this.gateOf(target, riskSwitch);
      if (gate.voice === 'click') return refused(voiceCardNeedsClick(number), 'click_only');
      if (gate.voice === 'phrase' && form !== 'phrase') return refused(voiceNeedsPhrase(number), 'phrase_required');
    }
    this.audit('permission_answered', { requestId: target.card.id, by: 'user', via: 'voice', decision: yes ? 'once' : 'deny', riskSwitch });
    this.finish(target.card.id, yes ? 'allow_once' : 'deny');
    return { notice: yes ? VOICE_ALLOWED : VOICE_REFUSED, applied: true };
  }

  private voiceRequest(tool: string, input: Record<string, unknown>, risk: ConfirmRisk | undefined, projectRoot: string): VoiceRequest {
    return { tool, input, risk, projectRoot, protectedPaths: this.opts.protectedPaths?.() ?? [] };
  }

  private gateOf(p: Pending, riskSwitch: boolean): VoiceGate {
    return voiceGate(this.voiceRequest(p.tool, p.input, p.card.risk, p.projectRoot), riskSwitch);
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
