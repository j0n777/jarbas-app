#!/usr/bin/env node
// Jarbas hook for Claude Code and Codex. Reads the hook payload on stdin, asks jarbasd, prints the decision.
// Fail-safe: any problem → "ask" for PreToolUse, silent success for every other event (for Codex's PermissionRequest, printing
// nothing is what keeps Codex's own prompt).
// Plain ESM, no dependencies: runs with whatever node launched it.
//
// Authentication (see @jarbas/protocol hooks.ts): the raw JARBAS_HOOK_TOKEN never goes on the wire. The
// request is signed with kReq = HMAC(token, 'jarbas-hook-req') over a fresh nonce + body; a reply is only
// trusted if it carries HMAC(kResp, nonce + reply body) with kResp = HMAC(token, 'jarbas-hook-resp').
// So a process squatting on the daemon port (which sees the whole request) cannot forge an "allow".
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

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
const decides = () => event === 'PreToolUse' || event === 'PermissionRequest';
try {
  const payload = JSON.parse(await readStdin());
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
      if (event === 'PreToolUse') await decide(ok ? reply.decision : 'ask', ok ? String(reply.reason ?? '') : 'resposta inválida do daemon');
      else if (reply?.decision === 'allow' || reply?.decision === 'deny') await decideCodex(reply.decision, String(reply.reason ?? ''));
    }
  }
} catch (err) {
  if (event === 'PreToolUse') await decide('ask', `daemon indisponível (${err instanceof Error ? err.message : String(err)})`);
}
process.exit(0);
