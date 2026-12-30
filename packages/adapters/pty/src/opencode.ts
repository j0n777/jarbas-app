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
 * call asks (`experimental.tool.auto` denied: nothing is allowed without a question, denials stay denials, "always" grants
 * are ignored). The Jarbas answers with `once` or `reject` only; no answer leaves OpenCode's own prompt on screen.
 */

/** What the daemon does with a tool call of an OpenCode session (the session manager's hook entry points). */
export interface OpencodeHost {
  preToolUse(sessionId: string, payload: HookToolPayload, signal: AbortSignal): Promise<{ decision: 'allow' | 'deny' | 'ask' }>;
  postToolUse(sessionId: string, payload: HookToolPayload): void;
  postToolUseFailure(sessionId: string, payload: HookToolPayload): void;
  stop(sessionId: string, payload: HookStopPayload): void;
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

/** Follows one server's permission requests and answers them through the daemon. */
export class OpencodeBridge {
  private readonly stopped = new AbortController();
  private readonly pending = new Map<string, Pending>();
  private readonly locations = new Set<string>();

  constructor(
    private readonly o: { sessionId: string; directory: string; server: OpencodeServer; host: () => OpencodeHost | undefined; rootId?: string },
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

  private async answer(request: OpencodeRequest, location: string): Promise<void> {
    if (this.pending.has(request.id)) return;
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
      const server = await (deps.startServer ?? startOpencodeServer)({
        file,
        cwd: directory,
        env: {
          ...(this.context().baseEnv as Record<string, string>),
          OPENCODE_CONFIG_CONTENT: JSON.stringify(SERVER_POLICY),
          OPENCODE_DISABLE_PROJECT_CONFIG: '1',
        },
      });
      const bridge = new OpencodeBridge({ sessionId: this.info.id, directory, server, host: () => deps.host(), ...(rootId ? { rootId } : {}) });
      try {
        const config = await server.api('GET', `/api/config?location%5Bdirectory%5D=${encodeURIComponent(directory)}`);
        if (!Array.isArray(config) || overridesPolicy(config)) {
          await bridge.close();
          return skip('a configuração do OpenCode libera ferramentas sem perguntar');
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
