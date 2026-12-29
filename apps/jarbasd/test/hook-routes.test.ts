import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import { HookRegistry } from '../src/hook-registry';
import { handleHookRequest } from '../src/hook-routes';
import { connect } from './helpers/client';

const dirs: string[] = [];
const daemons: RunningDaemon[] = [];
afterEach(async () => {
  for (const d of daemons.splice(0)) await d.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function boot() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-hooks-'));
  dirs.push(base);
  const project = path.join(base, 'proj');
  fs.mkdirSync(project);
  const d = await startDaemon({ dataDir: path.join(base, 'data'), factories: { pty: new FakeAdapterFactory() } });
  daemons.push(d);
  // The control client connects only when a test asks for it: with one connected, an `ask` of the gate becomes a permission
  // card and the hook waits for a click (see permission-flow.test.ts). These tests read the gate's own answer.
  let client: Awaited<ReturnType<typeof connect>> | undefined;
  const ctl = {
    request: async (req: Parameters<Awaited<ReturnType<typeof connect>>['request']>[0]) => (client ??= await connect(d.port, d.controlToken)).request(req),
    close: () => client?.close(),
  };
  const spawn = async () => ({ id: (await d.manager.spawn({ kind: 'pty', preset: 'shell', projectRoot: project, title: 't' }, { actor: 'user' })).id });
  return { d, project, ctl, spawn };
}

interface Reply {
  status: number;
  type: string | undefined;
  mac: string | undefined;
  /** Nonce the request was signed with (if any). */
  nonce: string | undefined;
  body: string;
}

type Signer = (body: string) => Record<string, string>;

function post(
  port: number,
  route: string,
  body: string,
  creds: Record<string, string> | Signer = {},
  extra: Record<string, string> = {},
): Promise<Reply> {
  const headers = { ...(typeof creds === 'function' ? creds(body) : creds), ...extra };
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: `/v1/hooks/${route}`,
        headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)), ...headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, type: res.headers['content-type'], mac: res.headers['x-jarbas-mac'] as string | undefined, nonce: headers['x-jarbas-nonce'], body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

const preBody = (sessionId: string, tool: string, input: Record<string, unknown>, id = 'tu1') =>
  JSON.stringify({ sessionId, payload: { tool_name: tool, tool_input: input, tool_use_id: id, hook_event_name: 'PreToolUse', session_id: 'c-1' } });
/** Independent re-implementation of the hook wire protocol (the raw token never goes on the wire). */
const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest();
const kReq = (token: string) => hmac(token, 'jarbas-hook-req');
const kResp = (token: string) => hmac(token, 'jarbas-hook-resp');
const auth =
  (sessionId: string, token: string, nonce = randomBytes(16).toString('hex')): Signer =>
  (body) => ({ 'x-jarbas-session': sessionId, 'x-jarbas-nonce': nonce, 'x-jarbas-auth': hmac(kReq(token), `${nonce}\n${body}`).toString('hex') });
const replyMac = (token: string, r: Reply) => hmac(kResp(token), `${r.nonce}\n${r.body}`).toString('hex');

describe('hook routes', () => {
  it('answers the gate decision to the session hook token', async () => {
    const { d, project, spawn, ctl } = await boot();
    const s = await spawn();
    const token = d.hooks.issue(s.id);
    const read = await post(d.port, 'pre-tool-use', preBody(s.id, 'Read', { file_path: path.join(project, 'a.ts') }), auth(s.id, token));
    expect(read.status).toBe(200);
    expect(read.type).toMatch(/application\/json/);
    expect(JSON.parse(read.body)).toMatchObject({ decision: 'allow' });
    expect(read.mac).toBe(replyMac(token, read));
    const rm = await post(d.port, 'pre-tool-use', preBody(s.id, 'Bash', { command: 'rm -rf build' }, 'tu2'), auth(s.id, token));
    expect(JSON.parse(rm.body)).toMatchObject({ decision: 'ask' });
    const postBody = JSON.stringify({
      sessionId: s.id,
      payload: { tool_name: 'Bash', tool_input: { command: 'rm -rf build' }, tool_use_id: 'tu2', hook_event_name: 'PostToolUse' },
    });
    const after = await post(d.port, 'post-tool-use', postBody, auth(s.id, token));
    expect(after.status).toBe(200);
    expect(JSON.parse(after.body)).toEqual({ ok: true });
    expect(after.mac).toBe(replyMac(token, after));
    expect(d.manager.get(s.id)?.status).toBe('running');
    ctl.close();
  });

  it('handles PostToolUseFailure, Stop and PostToolBatch, and rejects events that do not match the route', async () => {
    const { d, spawn, ctl } = await boot();
    const s = await spawn();
    const token = d.hooks.issue(s.id);
    await post(d.port, 'pre-tool-use', preBody(s.id, 'Bash', { command: 'rm a' }, 'tu1'), auth(s.id, token));
    expect(d.manager.get(s.id)?.status).toBe('waiting_user');
    const failBody = JSON.stringify({ sessionId: s.id, payload: { tool_name: 'Bash', tool_input: { command: 'rm a' }, tool_use_id: 'tu1', hook_event_name: 'PostToolUseFailure' } });
    const failed = await post(d.port, 'post-tool-use-failure', failBody, auth(s.id, token));
    expect(failed.status).toBe(200);
    expect(d.manager.get(s.id)?.status).toBe('running');
    await post(d.port, 'pre-tool-use', preBody(s.id, 'Bash', { command: 'rm b' }, 'tu2'), auth(s.id, token));
    const stop = await post(d.port, 'stop', JSON.stringify({ sessionId: s.id, payload: { hook_event_name: 'Stop', session_id: 'c-1' } }), auth(s.id, token));
    expect(stop.status).toBe(200);
    expect(d.manager.get(s.id)?.status).toBe('running');
    expect((await post(d.port, 'stop', preBody(s.id, 'Read', {}), auth(s.id, token))).status).toBe(400);
    await post(d.port, 'pre-tool-use', preBody(s.id, 'Bash', { command: 'rm c' }, 'tu3'), auth(s.id, token));
    expect(d.manager.get(s.id)?.status).toBe('waiting_user');
    const batch = await post(d.port, 'post-tool-batch', JSON.stringify({ sessionId: s.id, payload: { hook_event_name: 'PostToolBatch' } }), auth(s.id, token));
    expect(batch.status).toBe(200);
    expect(d.manager.get(s.id)?.status).toBe('running');
    const unknown = JSON.stringify({ sessionId: s.id, payload: { hook_event_name: 'SessionStart' } });
    expect((await post(d.port, 'stop', unknown, auth(s.id, token))).status).toBe(400);
    ctl.close();
  });

  it('UserPromptSubmit (authenticated like every hook) marks the session busy for the brain', async () => {
    const { d, spawn, ctl } = await boot();
    const s = await spawn();
    const token = d.hooks.issue(s.id);
    await post(d.port, 'stop', JSON.stringify({ sessionId: s.id, payload: { hook_event_name: 'Stop', session_id: 'c-1' } }), auth(s.id, token));
    expect(d.manager.isIdle(s.id)).toBe(true);
    const body = JSON.stringify({ sessionId: s.id, payload: { hook_event_name: 'UserPromptSubmit', session_id: 'c-1' } });
    // unauthenticated or with the control token: refused, still idle
    expect((await post(d.port, 'user-prompt-submit', body)).status).toBe(401);
    expect((await post(d.port, 'user-prompt-submit', body, auth(s.id, d.controlToken))).status).toBe(401);
    expect(d.manager.isIdle(s.id)).toBe(true);
    // event must match the route
    expect((await post(d.port, 'user-prompt-submit', preBody(s.id, 'Read', {}), auth(s.id, token))).status).toBe(400);
    const r = await post(d.port, 'user-prompt-submit', body, auth(s.id, token));
    expect(r.status).toBe(200);
    expect(r.mac).toBe(replyMac(token, r));
    expect(d.manager.isIdle(s.id)).toBe(false);
    ctl.close();
  });

  it('rejects a token issued for another session', async () => {
    const { d, spawn, ctl } = await boot();
    const a = await spawn();
    const b = await spawn();
    d.hooks.issue(a.id);
    const tokenB = d.hooks.issue(b.id);
    expect((await post(d.port, 'pre-tool-use', preBody(a.id, 'Read', {}), auth(a.id, tokenB))).status).toBe(401);
    // Claiming session b in the header but a in the body is refused too.
    expect((await post(d.port, 'pre-tool-use', preBody(a.id, 'Read', {}), auth(b.id, tokenB))).status).toBe(400);
    ctl.close();
  });

  it('rejects requests without a token, or with the control token', async () => {
    const { d, spawn, ctl } = await boot();
    const s = await spawn();
    d.hooks.issue(s.id);
    expect((await post(d.port, 'pre-tool-use', preBody(s.id, 'Read', {}))).status).toBe(401);
    expect((await post(d.port, 'pre-tool-use', preBody(s.id, 'Read', {}), auth(s.id, d.controlToken))).status).toBe(401);
    // A valid signature without the session header is refused.
    const token = d.hooks.issue(s.id);
    const noSession: Signer = (b) => {
      const h = auth(s.id, token)(b);
      delete h['x-jarbas-session'];
      return h;
    };
    expect((await post(d.port, 'pre-tool-use', preBody(s.id, 'Read', {}), noSession)).status).toBe(401);
    // An unknown session is refused.
    expect((await post(d.port, 'pre-tool-use', preBody('nope', 'Read', {}), auth('nope', token))).status).toBe(401);
    ctl.close();
  });

  it('never sends the raw token, and rejects tampered bodies and replayed nonces', async () => {
    const { d, spawn, ctl } = await boot();
    const s = await spawn();
    const token = d.hooks.issue(s.id);
    const body = preBody(s.id, 'Read', {});
    const headers = auth(s.id, token)(body);
    expect(JSON.stringify(headers)).not.toContain(token);
    expect((await post(d.port, 'pre-tool-use', body, headers)).status).toBe(200);
    // Same nonce again (replay) → refused.
    expect((await post(d.port, 'pre-tool-use', body, headers)).status).toBe(401);
    // Signature over another body → refused.
    const tampered = auth(s.id, token)(body);
    expect((await post(d.port, 'pre-tool-use', preBody(s.id, 'Bash', { command: 'rm -rf /' }), tampered)).status).toBe(401);
    ctl.close();
  });

  it('rejects browser origins and foreign hosts', async () => {
    const { d, spawn, ctl } = await boot();
    const s = await spawn();
    const token = d.hooks.issue(s.id);
    const body = preBody(s.id, 'Read', {});
    expect((await post(d.port, 'pre-tool-use', body, auth(s.id, token), { origin: 'http://evil.example' })).status).toBe(403);
    expect((await post(d.port, 'pre-tool-use', body, auth(s.id, token), { host: `evil.example:${d.port}` })).status).toBe(403);
    ctl.close();
  });

  it('rejects invalid bodies', async () => {
    const { d, spawn, ctl } = await boot();
    const s = await spawn();
    const token = d.hooks.issue(s.id);
    expect((await post(d.port, 'pre-tool-use', 'not json', auth(s.id, token))).status).toBe(400);
    expect((await post(d.port, 'pre-tool-use', JSON.stringify({ sessionId: s.id, payload: { tool_name: 'Read' } }), auth(s.id, token))).status).toBe(400);
    ctl.close();
  });

  it('rejects bodies over 256 KiB', async () => {
    const { d, spawn, ctl } = await boot();
    const s = await spawn();
    const token = d.hooks.issue(s.id);
    const big = preBody(s.id, 'Write', { file_path: 'a.txt', content: 'x'.repeat(300 * 1024) });
    expect((await post(d.port, 'pre-tool-use', big, auth(s.id, token))).status).toBe(413);
    ctl.close();
  });

  it('revokes the hook token when the session ends', async () => {
    const { d, spawn, ctl } = await boot();
    const s = await spawn();
    const token = d.hooks.issue(s.id);
    await ctl.request({ type: 'stop_session', sessionId: s.id });
    const r = await post(d.port, 'pre-tool-use', preBody(s.id, 'Read', {}), auth(s.id, token));
    expect(r.status).toBe(401);
    expect(d.hooks.verify(s.id, token)).toBe(false);
    ctl.close();
  });

  it('keeps answering 404 for unknown paths', async () => {
    const { d, ctl } = await boot();
    expect((await post(d.port, '../nope', '{}')).status).toBe(404);
    ctl.close();
  });
});

describe('hook body read', () => {
  it('times out a client that never finishes the body', async () => {
    const hooks = new HookRegistry();
    const token = hooks.issue('s1');
    let port = 0;
    const server = http.createServer((req, res) => {
      if (!handleHookRequest(req, res, { manager: {} as never, hooks, expectedHost: () => `127.0.0.1:${port}`, log: () => {}, bodyTimeoutMs: 200 })) res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    port = (server.address() as AddressInfo).port;
    try {
      const socket = net.connect(port, '127.0.0.1');
      let answer = '';
      socket.on('data', (d) => (answer += d.toString()));
      const closed = new Promise<void>((r) => socket.on('close', () => r()));
      socket.on('error', () => {});
      const signed = auth('s1', token)('{"sessionId"');
      socket.write(
        [
          'POST /v1/hooks/pre-tool-use HTTP/1.1',
          `Host: 127.0.0.1:${port}`,
          ...Object.entries(signed).map(([k, v]) => `${k}: ${v}`),
          'Content-Type: application/json',
          'Content-Length: 1000',
          '',
          '{"sessionId"',
        ].join('\r\n'),
      );
      await closed;
      expect(answer).toMatch(/^HTTP\/1\.1 408/);
    } finally {
      await new Promise((r) => server.close(() => r(undefined)));
    }
  });
});
