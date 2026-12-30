import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HookStopPayload, HookToolPayload, SessionEvent, SessionInfo } from '@jarbas/protocol';
import { resolveExecutable as platformResolve } from '@jarbas/platform';
import { ClaudePtyAdapter } from './claude-preset';
import { type OpencodeServer, type OpencodeServerOptions, startOpencodeServer } from './opencode-server';
import type { PtyAdapterDeps } from './pty-adapter';
import type { PtyPreset } from './presets';

/*
 * OpenCode 2 (`@opencode/cli`). With the mission approval on, the session runs against a server of its own where every tool
 * call asks, three times over: `experimental.tool.auto` denied, ordinary `ask` rules for every agent (denials stay
 * denials), and a check of what the server says it loaded. A tripwire stops the session if a tool runs without asking all
 * the same. The Jarbas answers with `once` or `reject` only; no answer leaves OpenCode's own prompt on screen.
 */

/** What the daemon does with a tool call of an OpenCode session (the session manager's hook entry points). */
export interface OpencodeHost {
  preToolUse(sessionId: string, payload: HookToolPayload, signal: AbortSignal): Promise<{ decision: 'allow' | 'deny' | 'ask' }>;
  postToolUse(sessionId: string, payload: HookToolPayload): void;
  postToolUseFailure(sessionId: string, payload: HookToolPayload): void;
  stop(sessionId: string, payload: HookStopPayload): void;
  /** A tool ran without asking: the mission approval is over for this session. */
  tripped(sessionId: string, tool: string): void;
}

export interface OpencodeDeps {
  /** "Aprovação por missão" is on for this session's project. Read at every start and resume. */
  enabled(info: SessionInfo): boolean;
  host(): OpencodeHost | undefined;
  /** Told why a session opens without the Jarbas's server (a log line). */
  onSkipped?(reason: string): void;
  startServer?: (o: OpencodeServerOptions) => Promise<OpencodeServer>;
  /** Default: the user's home folder (project configuration is looked for below it). */
  home?: string;
  /** Pause between the reads that wait for a server to finish loading. Default 250 ms. */
  settleMs?: number;
}

export interface OpencodePreset extends PtyPreset {
  opencode?: OpencodeDeps;
  /** Why no OpenCode session can open (the probe: an unsupported version). */
  unavailable?: string;
}

const SESSION_ID = /^ses_[A-Za-z0-9]{8,64}$/;
export const isOpencodeSessionId = (id: string): boolean => SESSION_ID.test(id);

const MAX_PROMPT = 8000;
function promptArg(prompt: string): string[] {
  if (prompt.trim() === '' || prompt.length > MAX_PROMPT || prompt.includes('\0')) {
    throw new Error(`prompt inicial inválido para o OpenCode (vazio, com mais de ${MAX_PROMPT} caracteres ou com NUL)`);
  }
  return [`--prompt=${prompt}`];
}

export const opencodePreset: OpencodePreset = {
  id: 'opencode',
  command: 'opencode',
  initialPromptAsArg: true,
  args: (ctx) => (ctx.info.initialPrompt === undefined ? [] : promptArg(ctx.info.initialPrompt)),
  resumeArgs: (ctx, state) => {
    if (!isOpencodeSessionId(state)) throw new Error('id de sessão do OpenCode inválido');
    return [`--session=${state}`, ...(ctx.resumePrompt === undefined ? [] : promptArg(ctx.resumePrompt))];
  },
  envAllow: ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR'],
};

/** The npm shim is a batch file, which cannot carry a prompt safely: run the native program it wraps. */
export function opencodeNative(file: string): string {
  if (!/\.(cmd|bat)$/i.test(file)) return file;
  const exe = path.join(path.dirname(file), 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe');
  return fs.existsSync(exe) ? exe : file;
}

/**
 * The project's own OpenCode configuration, from `dir` up to (not including) `home`. It can allow tools and load plugins,
 * so the Jarbas's server would have to ignore it: such a project opens as plain OpenCode instead.
 */
export function opencodeProjectConfig(dir: string, home: string = os.homedir()): string | undefined {
  const stop = path.resolve(home);
  let current = path.resolve(dir);
  for (;;) {
    if (path.relative(stop, current) === '') return undefined;
    for (const name of ['opencode.json', 'opencode.jsonc', '.opencode']) {
      const found = path.join(current, name);
      if (fs.existsSync(found)) return found;
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** Every request asks; "Allow always" is off. */
const SERVER_POLICY = {
  policies: [
    { action: 'experimental.tool.auto', resource: '*', effect: 'deny' },
    { action: 'experimental.permission.save', resource: '*', effect: 'deny' },
  ],
};

const wildcard = (pattern: string): RegExp => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** True when some loaded configuration would override the "everything asks" policy (an earlier policy wins). */
export function overridesPolicy(configEntries: unknown): boolean {
  return list(configEntries).some((entry) =>
    list(obj(obj(entry).info).policies).some((p) => {
      const policy = obj(p);
      const action = str(policy.action);
      return action !== undefined && wildcard(action).test('experimental.tool.auto') && policy.effect !== 'deny';
    }),
  );
}

interface Rule {
  action: string;
  resource: string;
  effect: string;
}
interface AgentRules {
  id: string;
  permissions: Rule[];
}
const ASK_ALL: Rule = { action: '*', resource: '*', effect: 'ask' };
const same = (a: unknown, b: Rule[]) => JSON.stringify(list(a).map((r) => [obj(r).action, obj(r).resource, obj(r).effect])) === JSON.stringify(b.map((r) => [r.action, r.resource, r.effect]));

/** `/api/agent`'s answer as the rules in effect for each agent; undefined when any of it cannot be read. */
function agentRules(agents: unknown): AgentRules[] | undefined {
  const out: AgentRules[] = [];
  for (const raw of list(Array.isArray(agents) ? agents : obj(agents).data)) {
    const id = str(obj(raw).id);
    const given = obj(raw).permissions;
    if (!id || !Array.isArray(given)) return undefined;
    const permissions: Rule[] = [];
    for (const rule of given) {
      const { action, resource, effect } = obj(rule);
      if (typeof action !== 'string' || typeof resource !== 'string' || (effect !== 'allow' && effect !== 'ask' && effect !== 'deny')) return undefined;
      permissions.push({ action, resource, effect });
    }
    out.push({ id, permissions });
  }
  return out.length === 0 ? undefined : out;
}

/**
 * The ask rules for the session's server, from what each agent may do without them. The last matching rule wins: after the
 * catch-all `ask`, each agent gets its own list again with every `allow` turned into `ask`, so a denial stays a denial.
 */
export function askingConfig(agents: unknown): { permissions: Rule[]; agents: Record<string, { permissions: Rule[] }> } | undefined {
  const rules = agentRules(agents);
  if (!rules) return undefined;
  return {
    permissions: [ASK_ALL],
    agents: Object.fromEntries(rules.map((a) => [a.id, { permissions: a.permissions.map((r) => (r.effect === 'allow' ? { ...r, effect: 'ask' } : r)) }])),
  };
}

/**
 * True when, in every agent, our rules are in effect: our list is there as given, nothing after it allows, and no denial
 * before it is left out of it (the catch-all inside would turn it into a question).
 */
export function asksEverything(agents: unknown, ours: Record<string, { permissions: Rule[] }>): boolean {
  const key = (r: Rule) => JSON.stringify([r.action, r.resource, r.effect]);
  const rules = agentRules(agents);
  return (
    rules !== undefined &&
    rules.every((a) => {
      const block = ours[a.id]?.permissions.map(key);
      if (!block) return false;
      const given = a.permissions.map(key);
      const at = given.findLastIndex((_, i) => block.every((rule, j) => given[i + j] === rule));
      return (
        at >= 0 &&
        a.permissions.slice(at + block.length).every((r) => r.effect !== 'allow') &&
        a.permissions.slice(0, at).every((r) => r.effect !== 'deny' || block.includes(key(r)))
      );
    })
  );
}

type ServerConfig = typeof SERVER_POLICY & NonNullable<ReturnType<typeof askingConfig>>;

/** The server says it read our policies and every one of our rules: not only that nothing overrides them. */
function wasLoaded(configEntries: unknown, ours: ServerConfig): boolean {
  return list(configEntries).some((entry) => {
    const info = obj(obj(entry).info);
    const policies = list(info.policies);
    return (
      ours.policies.every((p) => policies.some((q) => obj(q).action === p.action && obj(q).resource === p.resource && obj(q).effect === p.effect)) &&
      same(info.permissions, ours.permissions) &&
      Object.entries(ours.agents).every(([id, a]) => same(obj(obj(info.agents)[id]).permissions, a.permissions))
    );
  });
}

export interface OpencodeRequest {
  id: string;
  sessionID: string;
  action: string;
  resources: string[];
  source?: { messageID: string; id: string };
}

function parseRequest(data: unknown): OpencodeRequest | undefined {
  const d = obj(data);
  const id = str(d.id);
  const sessionID = str(d.sessionID);
  const action = str(d.action);
  if (!id || !sessionID || !action || !/^per_[A-Za-z0-9]{1,100}$/.test(id) || !isOpencodeSessionId(sessionID)) return undefined;
  const source = obj(d.source);
  const messageID = str(source.messageID);
  const callID = str(source.id);
  return {
    id,
    sessionID,
    action,
    resources: list(d.resources).filter((r): r is string => typeof r === 'string'),
    ...(messageID && callID ? { source: { messageID, id: callID } } : {}),
  };
}

/** Actions with no effect outside the conversation, which OpenCode itself never asks about. */
const HARMLESS = new Set(['todowrite', 'question']);

/**
 * The request in the permission gate's words. `input` is the tool call's own input (undefined: unreadable). Undefined when
 * the whole of what would run is not known: then the Jarbas does not answer.
 */
export function opencodeToolCall(
  request: OpencodeRequest,
  location: string,
  input: Obj | undefined,
): { tool_name: string; tool_input: Obj; cwd: string } | undefined {
  const at = (p: string) => path.resolve(location, p);
  const one = request.resources.length === 1 && !request.resources[0]!.includes('*') ? request.resources[0]! : undefined;
  const call = (tool_name: string, tool_input: Obj, cwd = location) => ({ tool_name, tool_input, cwd });
  if (request.action === 'shell') {
    const command = str(input?.command);
    // the request lists the parsed parts of the line; only the tool's input has all of it
    if (command === undefined || !request.resources.every((r) => command.includes(r))) return undefined;
    const workdir = str(input?.workdir);
    return call('Bash', { command }, workdir === undefined ? location : at(workdir));
  }
  if ((request.action === 'edit' || request.action === 'read') && one !== undefined) {
    return call(request.action === 'edit' ? 'Edit' : 'Read', { file_path: at(one) });
  }
  if ((request.action === 'glob' || request.action === 'grep') && str(input?.pattern) !== undefined) {
    const include = str(input?.include);
    return call(request.action === 'glob' ? 'Glob' : 'Grep', {
      pattern: input!.pattern,
      path: at(str(input?.path) ?? '.'),
      ...(include === undefined ? {} : { glob: include }),
    });
  }
  return call(`opencode:${request.action}`.slice(0, 128), { resources: request.resources });
}

interface Pending {
  controller: AbortController;
  /** How it was answered somewhere else (the terminal), once it was. */
  reply?: string;
  /** Set when the Jarbas left the question to OpenCode's own prompt. */
  asked?: HookToolPayload;
}

const RECONNECT_MS = 500;

const SETTLE_MS = 250;
const SETTLE_SAME = 4;
const SETTLE_READS = 60;

/**
 * A server loads a folder after the first request about it, a piece at a time (2.7: empty, then partial, then whole after
 * about 0.7 s). Reads until the answer passes `ready` and stops changing; undefined when it never does.
 */
async function settled(server: OpencodeServer, route: string, ready: (answer: unknown) => boolean, pause: number): Promise<unknown> {
  let last = '';
  let same = 0;
  for (let read = 0; read < SETTLE_READS; read++) {
    const answer = await server.api('GET', route);
    const text = JSON.stringify(answer) ?? '';
    same = ready(answer) && text === last ? same + 1 : 0;
    last = text;
    if (same >= SETTLE_SAME - 1) return answer;
    await new Promise((resolve) => setTimeout(resolve, pause));
  }
  return undefined;
}

/** Tools with nothing to ask for themselves: what `execute` calls inside asks on its own. */
const NEVER_ASK = new Set(['execute', 'cd', 'cancel', 'classify']);
/** A shell line OpenCode finds no command in, so never asks about: a lone change of folder or a plain literal assignment. */
const NO_COMMAND = /^\s*(?:(?:cd|chdir|set-location|push-location|pushd|popd|pop-location)(?:\s+(?:[\w.:\\/~-]+|'[^'\r\n]*'|"[^"$`\r\n]*"))?|\$\w+\s*=\s*(?:\d+|'[^'\r\n]*'|"[^"$`\r\n]*"))\s*$/i;

interface Call {
  name?: string;
  input?: Obj;
  asked?: boolean;
}

/** Follows one server's permission requests and answers them through the daemon. */
export class OpencodeBridge {
  private readonly stopped = new AbortController();
  private readonly pending = new Map<string, Pending>();
  private readonly locations = new Set<string>();
  /** Tool calls in progress, by session and call id. */
  private readonly calls = new Map<string, Call>();
  private tripped = false;

  constructor(
    private readonly o: {
      sessionId: string;
      directory: string;
      server: OpencodeServer;
      host: () => OpencodeHost | undefined;
      rootId?: string;
      say: (line: string) => void;
    },
  ) {
    this.rootId = o.rootId;
    this.locations.add(o.directory);
  }

  private rootId: string | undefined;

  /** Resolves once the stream is connected (or failed once): nothing may be asked before the Jarbas listens. */
  start(): Promise<void> {
    return new Promise((ready) => {
      void this.follow(ready);
    });
  }

  async close(): Promise<void> {
    this.stopped.abort();
    for (const p of this.pending.values()) p.controller.abort();
    this.pending.clear();
    await this.o.server.close();
  }

  private async follow(ready: () => void): Promise<void> {
    while (!this.stopped.signal.aborted && this.o.server.alive()) {
      try {
        await this.o.server.events((event) => {
          if (obj(event).type === 'server.connected') {
            ready();
            void this.reconcile();
          } else this.onEvent(event);
        }, this.stopped.signal);
      } catch {
        // reconnect below; unanswered requests stay on the user's screen meanwhile
      }
      ready();
      if (this.stopped.signal.aborted) return;
      await new Promise((resolve) => setTimeout(resolve, RECONNECT_MS));
    }
    ready();
    // the server is gone: no card may outlive it
    for (const p of this.pending.values()) p.controller.abort();
  }

  /** After (re)connecting: what is waiting now, and what was answered while nobody listened. */
  private async reconcile(): Promise<void> {
    const known = [...this.pending.keys()];
    const waiting = new Set<string>();
    for (const directory of this.locations) {
      try {
        const res = await this.o.server.api('GET', `/api/permission/request?location%5Bdirectory%5D=${encodeURIComponent(directory)}`);
        for (const data of list(obj(res).data)) {
          const request = parseRequest(data);
          if (!request) continue;
          waiting.add(request.id);
          void this.answer(request, directory);
        }
      } catch {
        return; // an unknown state closes nothing and approves nothing
      }
    }
    for (const id of known) if (!waiting.has(id)) this.replied(id, 'unknown');
  }

  private onEvent(event: unknown): void {
    const e = obj(event);
    const data = obj(e.data);
    if (e.type === 'session.created') {
      const id = str(data.sessionID);
      if (this.rootId === undefined && id && data.parentID === undefined && isOpencodeSessionId(id)) this.rootId = id;
    } else if (typeof e.type === 'string' && e.type.startsWith('session.tool.')) {
      this.onTool(e.type, data);
    } else if (e.type === 'permission.asked') {
      const request = parseRequest(data);
      if (!request) return;
      const directory = str(obj(e.location).directory) ?? this.o.directory;
      this.locations.add(directory);
      void this.answer(request, directory);
    } else if (e.type === 'permission.replied') {
      const id = str(data.requestID);
      if (id) this.replied(id, str(data.reply) ?? 'unknown');
    } else if (typeof e.type === 'string' && /^session\.execution\.(succeeded|failed|interrupted)$/.test(e.type)) {
      if (this.rootId !== undefined && data.sessionID === this.rootId) {
        this.o.host()?.stop(this.o.sessionId, { hook_event_name: 'Stop', session_id: this.rootId });
      }
    }
  }

  private call(session: unknown, id: string): Call {
    const key = `${String(session)} ${id}`;
    let call = this.calls.get(key);
    if (!call) this.calls.set(key, (call = {}));
    return call;
  }

  /** The tripwire: a tool that starts running or finishes with no request seen for it was not asked about. */
  private onTool(type: string, data: Obj): void {
    const id = str(data.id);
    if (id === undefined) return;
    const call = this.call(data.sessionID, id);
    if (type === 'session.tool.input.started') call.name = str(data.name);
    else if (type === 'session.tool.called') call.input = obj(data.input);
    else if (type === 'session.tool.progress' || type === 'session.tool.success') {
      // `executed`: the model provider ran it on its side, nothing ran here
      if (data.executed !== true && !call.asked && !this.quiet(call)) void this.trip(String(data.sessionID), call.name ?? 'desconhecida');
      if (type === 'session.tool.success') this.calls.delete(`${String(data.sessionID)} ${id}`);
    } else if (type === 'session.tool.failed') this.calls.delete(`${String(data.sessionID)} ${id}`);
  }

  private quiet(call: Call): boolean {
    if (call.name === undefined) return false;
    if (NEVER_ASK.has(call.name) || HARMLESS.has(call.name)) return true;
    const command = str(call.input?.command);
    return call.name === 'shell' && command !== undefined && NO_COMMAND.test(command);
  }

  /** Interrupts every time; the user is told, and the daemon records it, the first time only. */
  private async trip(sessionId: string, tool: string): Promise<void> {
    const first = !this.tripped;
    this.tripped = true;
    if (first) {
      for (const p of this.pending.values()) p.controller.abort();
      this.pending.clear();
      this.o.host()?.tripped(this.o.sessionId, tool);
    }
    let stopped = true;
    for (const id of new Set([sessionId, this.rootId])) {
      if (id === undefined || !isOpencodeSessionId(id)) continue;
      try {
        await this.o.server.api('POST', `/api/session/${id}/interrupt`, {});
      } catch {
        stopped = false;
      }
    }
    if (!first) return;
    this.o.say(
      `Jarbas: o OpenCode usou a ferramenta "${tool.slice(0, 60)}" sem pedir permissão. ${stopped ? 'Interrompi o que ele estava fazendo' : 'Não consegui interromper: pare a sessão agora'}. ` +
        'A aprovação por missão está desligada nesta sessão. O que for rápido pode terminar antes de eu interromper: confira o que foi feito e feche a sessão.',
    );
  }

  private async answer(request: OpencodeRequest, location: string): Promise<void> {
    if (request.source) this.call(request.sessionID, request.source.id).asked = true;
    if (this.tripped || this.pending.has(request.id)) return;
    const entry: Pending = { controller: new AbortController() };
    this.pending.set(request.id, entry);
    try {
      if (HARMLESS.has(request.action)) return await this.reply(request, 'once');
      const host = this.o.host();
      const input = await this.toolInput(request);
      const call = opencodeToolCall(request, location, input);
      if (!host || !call || entry.controller.signal.aborted) return;
      const payload: HookToolPayload = {
        hook_event_name: 'PreToolUse',
        tool_use_id: request.id,
        ...(this.rootId === undefined ? {} : { session_id: this.rootId }),
        ...call,
      };
      const { decision } = await host.preToolUse(this.o.sessionId, payload, entry.controller.signal);
      if (this.stopped.signal.aborted) return;
      if (entry.controller.signal.aborted) {
        if (decision === 'ask') this.settle(payload, entry.reply);
        return;
      }
      if (decision === 'allow') await this.reply(request, 'once');
      else if (decision === 'deny') await this.reply(request, 'reject');
      else entry.asked = payload;
    } catch {
      // no answer: OpenCode's own prompt stays
    }
  }

  private async toolInput(request: OpencodeRequest): Promise<Obj | undefined> {
    if (!request.source) return undefined;
    try {
      const res = await this.o.server.api('GET', `/api/session/${request.sessionID}/message/${encodeURIComponent(request.source.messageID)}`);
      const part = list(obj(obj(res).data).content).find((c) => obj(c).id === request.source!.id);
      const input = obj(obj(part).state).input;
      return input === undefined ? undefined : obj(input);
    } catch {
      return undefined;
    }
  }

  /** `once` or `reject`, never `always`: nothing is saved. */
  private async reply(request: OpencodeRequest, decision: 'once' | 'reject'): Promise<void> {
    this.pending.delete(request.id);
    await this.o.server.api('POST', `/api/session/${request.sessionID}/permission/${request.id}/reply`, {
      decision,
      ...(decision === 'reject' ? { message: 'Recusado no Jarbas.' } : {}),
    });
  }

  private replied(id: string, reply: string): void {
    const entry = this.pending.get(id);
    if (!entry) return; // our own answer
    this.pending.delete(id);
    entry.reply = reply;
    if (entry.asked) this.settle(entry.asked, reply);
    else entry.controller.abort();
  }

  private settle(payload: HookToolPayload, reply: string | undefined): void {
    const ran = reply === 'once' || reply === 'always';
    const host = this.o.host();
    if (ran) host?.postToolUse(this.o.sessionId, { ...payload, hook_event_name: 'PostToolUse' });
    else host?.postToolUseFailure(this.o.sessionId, { ...payload, hook_event_name: 'PostToolUseFailure' });
  }
}

/** What one terminal needs to know about its server. */
interface Link {
  server?: OpencodeServer;
}

const linked = (preset: OpencodePreset, link: Link): PtyPreset => {
  const server = () => (link.server ? [`--server=${link.server.url}`] : []);
  return {
    ...preset,
    args: (ctx) => [...server(), ...preset.args(ctx)],
    resumeArgs: (ctx, state) => [...server(), ...preset.resumeArgs!.call(preset, ctx, state)],
    extraEnv: (): Record<string, string> => (link.server ? { OPENCODE_PASSWORD: link.server.password } : {}),
  };
};

export class OpencodeAdapter extends ClaudePtyAdapter {
  private readonly link: Link;
  private readonly deps: OpencodeDeps | undefined;
  private readonly find: () => Promise<string | undefined>;
  private bridge: OpencodeBridge | undefined;
  private closed = false;

  constructor(info: SessionInfo, preset: OpencodePreset, deps: PtyAdapterDeps = {}) {
    const link: Link = {};
    const resolve = deps.resolveExecutable ?? ((name: string) => platformResolve(name, deps.baseEnv ?? process.env));
    const native = async (name: string) => {
      const file = await resolve(name);
      return file === undefined ? undefined : opencodeNative(file);
    };
    super(info, linked(preset, link), { ...deps, resolveExecutable: native }, isOpencodeSessionId);
    this.link = link;
    this.deps = preset.opencode;
    this.find = () => native(preset.command);
    const resume = this.resume;
    if (resume) {
      this.resume = async (state, o) => {
        await this.open(state);
        await this.closingOnFailure(() => resume(state, o));
      };
    }
    this.onEvent((e: SessionEvent) => {
      if (e.type === 'done' || (e.type === 'error' && e.code === 'exit')) void this.closeServer();
    });
  }

  override async start(): Promise<void> {
    await this.open(undefined);
    await this.closingOnFailure(() => super.start());
  }

  override async stop(reason: string): Promise<void> {
    this.closed = true;
    try {
      await super.stop(reason);
    } finally {
      await this.closeServer();
    }
  }

  private async closingOnFailure(run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (err) {
      await this.closeServer();
      throw err;
    }
  }

  /** Starts this session's own server, when the mission approval is on. Any doubt leaves plain OpenCode. */
  private async open(rootId: string | undefined): Promise<void> {
    const deps = this.deps;
    if (!deps?.enabled(this.info) || this.closed) return;
    const directory = this.info.worktree?.path ?? this.info.projectRoot;
    const skip = (reason: string) => {
      deps.onSkipped?.(reason);
      this.emit({ type: 'output', stream: 'system', text: `Jarbas: sem aprovação por missão nesta sessão do OpenCode (${reason}).` });
    };
    if (opencodeProjectConfig(directory, deps.home) !== undefined) return skip('o projeto tem configuração própria do OpenCode');
    try {
      const file = await this.find();
      if (!file) return; // the launch reports it
      const at = encodeURIComponent(directory);
      const run = (config: object) =>
        (deps.startServer ?? startOpencodeServer)({
          file,
          cwd: directory,
          env: {
            ...(this.context().baseEnv as Record<string, string>),
            OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
            OPENCODE_DISABLE_PROJECT_CONFIG: '1',
          },
        });
      const agents = `/api/agent?location%5Bdirectory%5D=${at}`;
      const pause = deps.settleMs ?? SETTLE_MS;
      // a first server, only to read what each agent may do without our rules
      const probe = await run(SERVER_POLICY);
      let rules: ReturnType<typeof askingConfig>;
      try {
        rules = askingConfig(await settled(probe, agents, (a) => askingConfig(a) !== undefined, pause));
      } finally {
        await probe.close();
      }
      if (!rules) return skip('não consegui ler as permissões dos agentes do OpenCode');
      const ours: ServerConfig = { ...SERVER_POLICY, ...rules };
      const server = await run(ours);
      const bridge = new OpencodeBridge({
        sessionId: this.info.id,
        directory,
        server,
        host: () => deps.host(),
        say: (line) => this.emit({ type: 'output', stream: 'system', text: line }),
        ...(rootId ? { rootId } : {}),
      });
      try {
        const ready = await settled(server, agents, (a) => asksEverything(a, ours.agents), pause);
        const config = await server.api('GET', `/api/config?location%5Bdirectory%5D=${at}`);
        if (!Array.isArray(config) || overridesPolicy(config)) {
          await bridge.close();
          return skip('a configuração do OpenCode libera ferramentas sem perguntar');
        }
        if (ready === undefined || !wasLoaded(config, ours)) {
          await bridge.close();
          return skip('o OpenCode não confirmou que carregou as regras do Jarbas');
        }
        await bridge.start();
      } catch (err) {
        await bridge.close();
        throw err;
      }
      if (this.closed) return void (await bridge.close());
      this.bridge = bridge;
      this.link.server = server;
    } catch (err) {
      skip(err instanceof Error ? err.message : String(err));
    }
  }

  private async closeServer(): Promise<void> {
    const bridge = this.bridge;
    this.bridge = undefined;
    await bridge?.close();
  }
}
