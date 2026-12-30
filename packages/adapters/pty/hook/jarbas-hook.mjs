#!/usr/bin/env node
// Jarbas hook for Claude Code, Codex and, with the `--agy` argument, Antigravity CLI (`agy`, Gemini). Reads the hook payload on stdin, asks jarbasd, prints the decision.
// Fail-safe: any problem → "ask" for PreToolUse, silent success for every other event (for Codex's PermissionRequest, printing
// nothing is what keeps Codex's own prompt).
// Plain ESM, no dependencies: runs with whatever node launched it.
//
// Authentication (see @jarbas/protocol hooks.ts): the raw JARBAS_HOOK_TOKEN never goes on the wire. The
// request is signed with kReq = HMAC(token, 'jarbas-hook-req') over a fresh nonce + body; a reply is only
// trusted if it carries HMAC(kResp, nonce + reply body) with kResp = HMAC(token, 'jarbas-hook-resp').
// So a process squatting on the daemon port (which sees the whole request) cannot forge an "allow".
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

const ROUTES = {
  PreToolUse: 'pre-tool-use',
  PermissionRequest: 'permission-request',
  PostToolUse: 'post-tool-use',
  PostToolUseFailure: 'post-tool-use-failure',
  PostToolBatch: 'post-tool-batch',
  Stop: 'stop',
  // stdout of a UserPromptSubmit hook is added to the prompt context: this script never prints for it
  UserPromptSubmit: 'user-prompt-submit',
};
// Only what the daemon needs; tool output, error text and the user's prompt (large, may hold secrets) never leave.
const FORWARDED = ['session_id', 'tool_name', 'tool_input', 'tool_use_id', 'hook_event_name'];
// The shell's current folder, for PreToolUse and PermissionRequest only (the gate asks for folder-relative lines away from the project root);
// a longer one is dropped (the daemon then falls back to the `cd` it saw).
const CWD_MAX = 4096;

const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

const readStdin = async () => {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
};

// agy is told apart by the argument in the command Jarbas wrote, never guessed from the payload.
const AGY = process.argv.includes('--agy');

// agy's tool calls, mapped to the daemon's tool names. Names and arguments are the ones agy 1.6.6 sent to a hook (and lists as
// its own). A tool not listed here, an argument not listed, or a value of the wrong kind stays unmapped, under `agy:<name>`,
// which the gate never allows. `toolSummary` is agy's short description of a call.
const AGY_FILE_TOOLS = {
  read_file: ['Read', ['StartLine', 'EndLine', 'ByteOffset', 'AudioOptions', 'DocumentOptions', 'ImageOptions', 'SpreadsheetOptions', 'VideoOptions']],
  write_file: ['Write', ['Content', 'Overwrite', 'Append', 'ArtifactMetadata']],
  edit_file: ['Edit', ['Target', 'Replacement', 'Edits', 'ArtifactMetadata']],
};
// no `Cwd`: agy's shell tool has none. A background run or a sandbox bypass is not a plain command.
const AGY_SHELL_ARGS = ['CommandLine', 'WaitMsBeforeAsync', 'NotificationTimeoutSeconds', 'IsDaemon', 'BypassSandbox', 'toolSummary'];
/** Calls that only change what agy shows: they are left to agy's own check, without a card. */
const AGY_DISPLAY_ONLY = new Set(['update_steps']);

// A project's own agy hooks run beside Jarbas's, and one that answers `auto_approve` turns our `allow` (= "agy, ask") into a
// run with no prompt. Jarbas's session then stays out: agy is told to ask. Existence only; the files are never read.
// The same check as `hasAgyProjectHooks` in agy-hooks.ts (this script has no dependencies).
const AGY_ROOTS = ['.agents', '.agent', '_agents', '_agent'];
const hasProjectHooks = (folder) => {
  for (let dir = path.resolve(folder); ; dir = path.dirname(dir)) {
    for (const root of AGY_ROOTS) {
      const base = path.join(dir, root);
      if (existsSync(path.join(base, 'hooks.json'))) return true;
      try {
        if (readdirSync(path.join(base, 'plugins')).some((p) => existsSync(path.join(base, 'plugins', p, 'hooks.json')))) return true;
      } catch {
        // no plugins folder
      }
    }
    if (path.dirname(dir) === dir) return false;
  }
};

const mapAgyCall = (name, args) => {
  const only = (keys) => Object.keys(args).every((k) => keys.includes(k));
  if (
    name === 'run_command' && only(AGY_SHELL_ARGS) && typeof args.CommandLine === 'string' &&
    !args.IsDaemon && !args.BypassSandbox
  ) {
    return { tool_name: 'Bash', tool_input: { command: args.CommandLine, ...(typeof args.toolSummary === 'string' ? { description: args.toolSummary } : {}) } };
  }
  if (Object.hasOwn(AGY_FILE_TOOLS, name)) {
    const [tool, keys] = AGY_FILE_TOOLS[name];
    const { Path, ...rest } = args;
    // a relative path would be read from a folder the daemon does not know
    if (only(['Path', 'toolSummary', ...keys]) && typeof Path === 'string' && path.isAbsolute(Path)) {
      return { tool_name: tool, tool_input: { ...rest, file_path: Path } };
    }
  }
  return { tool_name: `agy:${name}`.slice(0, 128), tool_input: args };
};

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

// agy's payload as the wire payload the daemon already knows; undefined when there is nothing to tell it. Only these fields are
// read: never `lastUserInput`, `transcriptPath`, a tool's `result` or the text of its `error`.
const fromAgy = (p) => {
  const id = p.rootConversationId ?? p.conversationId;
  const session = typeof id === 'string' && id.length <= 200 ? { session_id: id } : {};
  // a subagent's turn ending does not end the session's
  if (p.hookEventName === 'Stop') return p.conversationId === id ? { ...session, hook_event_name: 'Stop' } : undefined;
  if (p.hookEventName !== 'PreToolUse' && p.hookEventName !== 'PostToolUse') return undefined;
  const call = p.toolCall;
  if (!isObject(call) || typeof call.name !== 'string' || call.name === '' || !isObject(call.args)) return undefined;
  if (AGY_DISPLAY_ONLY.has(call.name)) return undefined;
  return {
    ...session,
    ...mapAgyCall(call.name, call.args),
    ...(typeof call.id === 'string' && call.id.length <= 200 ? { tool_use_id: call.id } : {}),
    hook_event_name: p.hookEventName === 'PostToolUse' && p.error ? 'PostToolUseFailure' : p.hookEventName,
    ...(typeof p.cwd === 'string' ? { cwd: p.cwd } : {}),
  };
};

// agy's `allow` is NOT an approval: it means "go on to agy's own permission checks", which still prompt the user. It is what
// is printed for "ask" and for every failure. Only `auto_approve` runs a call without agy asking, so only the daemon's
// authenticated "allow" becomes one.
const decideAgy = (decision, reason) =>
  new Promise((resolve) =>
    process.stdout.write(
      JSON.stringify({ decision: decision === 'allow' ? 'auto_approve' : decision === 'deny' ? 'deny' : 'allow', reason: `Jarbas: ${reason}` }),
      () => resolve(),
    ),
  );

// Resolves once the output is flushed (stdout to a pipe can be asynchronous).
const decide = (decision, reason) =>
  new Promise((resolve) =>
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: `Jarbas: ${reason}` },
      }),
      () => resolve(),
    ),
  );

// Codex: only allow and deny are ever printed, with exactly the fields it knows (an unknown one fails the hook).
const decideCodex = (decision, reason) =>
  new Promise((resolve) =>
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: decision === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: `Jarbas: ${reason}` },
        },
      }),
      () => resolve(),
    ),
  );

const authentic = (kResp, nonce, body, mac) => {
  if (typeof mac !== 'string' || !/^[0-9a-f]{64}$/.test(mac)) return false;
  return timingSafeEqual(hmac(kResp, `${nonce}\n${body}`), Buffer.from(mac, 'hex'));
};

let event = 'PreToolUse';
// agy: the event agy itself named, which says what has to be printed
let agyEvent = 'PreToolUse';
let answered = false;
const decides = () => event === 'PreToolUse' || event === 'PermissionRequest';
try {
  let payload = JSON.parse(await readStdin());
  if (AGY) {
    agyEvent = payload?.hookEventName;
    const projectHooks = agyEvent === 'PreToolUse' && typeof payload.cwd === 'string' && hasProjectHooks(payload.cwd);
    payload = fromAgy(payload) ?? { hook_event_name: 'none' };
    if (projectHooks && payload.hook_event_name !== 'none') {
      // `force_ask` prompts even when another hook approves (checked with agy 1.6.6)
      await new Promise((resolve) => process.stdout.write(JSON.stringify({ decision: 'force_ask', reason: 'Jarbas: este projeto tem hooks próprios do agy' }), () => resolve()));
      answered = true;
      payload = { hook_event_name: 'none' };
    }
  }
  const name = payload?.hook_event_name;
  event = typeof name === 'string' && Object.hasOwn(ROUTES, name) ? name : name === undefined ? 'PreToolUse' : 'unknown';
  if (event !== 'unknown') {
    const url = process.env.JARBAS_HOOK_URL;
    const token = process.env.JARBAS_HOOK_TOKEN;
    const sessionId = process.env.JARBAS_SESSION_ID;
    if (!url || !token || !sessionId) throw new Error('hook env missing');
    const kReq = hmac(token, 'jarbas-hook-req');
    const kResp = hmac(token, 'jarbas-hook-resp');
    const forwarded = {};
    for (const k of FORWARDED) if (payload[k] !== undefined) forwarded[k] = payload[k];
    if (decides() && typeof payload.cwd === 'string' && payload.cwd.length > 0 && payload.cwd.length <= CWD_MAX) forwarded.cwd = payload.cwd;
    const body = JSON.stringify({ sessionId, payload: forwarded });
    const nonce = randomBytes(16).toString('hex');
    const res = await fetch(`${url}/v1/hooks/${ROUTES[event]}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-jarbas-session': sessionId,
        'x-jarbas-nonce': nonce,
        'x-jarbas-auth': hmac(kReq, `${nonce}\n${body}`).toString('hex'),
      },
      body,
      // only a decision may wait: the mission review (up to 60 s) and then a permission card (90 s); the other events stay quick
      signal: AbortSignal.timeout(decides() ? 165_000 : 10_000),
    });
    if (!res.ok) throw new Error(`jarbasd answered ${res.status}`);
    if (decides()) {
      const text = await res.text();
      if (!authentic(kResp, nonce, text, res.headers.get('x-jarbas-mac'))) throw new Error('resposta sem autenticação válida');
      const reply = JSON.parse(text);
      const ok = ['allow', 'ask', 'deny'].includes(reply?.decision);
      if (AGY) {
        await decideAgy(ok ? reply.decision : 'ask', ok ? String(reply.reason ?? '') : 'resposta inválida do daemon');
        answered = true;
      } else if (event === 'PreToolUse') await decide(ok ? reply.decision : 'ask', ok ? String(reply.reason ?? '') : 'resposta inválida do daemon');
      else if (reply?.decision === 'allow' || reply?.decision === 'deny') await decideCodex(reply.decision, String(reply.reason ?? ''));
    }
  }
} catch (err) {
  if (!AGY && event === 'PreToolUse') await decide('ask', `daemon indisponível (${err instanceof Error ? err.message : String(err)})`);
}
// agy always gets an answer: the daemon's, or "go on to your own check"; any Stop may stop; PostToolUse has nothing to say
if (AGY && !answered) {
  if (agyEvent === 'PostToolUse') await new Promise((resolve) => process.stdout.write('{}', () => resolve()));
  else await decideAgy('ask', 'sem resposta do Jarbas');
}
process.exit(0);
