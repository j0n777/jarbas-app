import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { HOOK_SCRIPT_PATH, HOOK_TIMEOUT_S } from '../src/index';

const TOKEN = 'secret';
const servers: http.Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(() => r(undefined)));
});

interface Seen {
  url?: string;
  headers?: http.IncomingHttpHeaders;
  rawBody?: string;
  authOk?: boolean;
  session?: string;
  body?: unknown;
}

/** good: real daemon keys; bad: wrong key; none: no MAC; squatter: best effort from what was captured on the wire. */
type MacMode = 'good' | 'bad' | 'none' | 'squatter';
const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest();
const kReq = hmac(TOKEN, 'jarbas-hook-req');
const kResp = hmac(TOKEN, 'jarbas-hook-resp');

async function serve(status: number, body: unknown, seen: Seen = {}, mac: MacMode = 'good'): Promise<string> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const nonce = String(req.headers['x-jarbas-nonce'] ?? '');
      seen.url = req.url;
      seen.headers = req.headers;
      seen.rawBody = raw;
      seen.authOk = req.headers['x-jarbas-auth'] === hmac(kReq, `${nonce}
${raw}`).toString('hex');
      seen.session = req.headers['x-jarbas-session'] as string | undefined;
      seen.body = JSON.parse(raw);
      const text = JSON.stringify(body);
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (mac === 'good') headers['x-jarbas-mac'] = hmac(kResp, `${nonce}
${text}`).toString('hex');
      if (mac === 'bad') headers['x-jarbas-mac'] = hmac('other', `${nonce}
${text}`).toString('hex');
      if (mac === 'squatter') {
        // Everything a port squatter sees: headers and body. The only key-like value is the request MAC.
        headers['x-jarbas-mac'] = hmac(String(req.headers['x-jarbas-auth']), `${nonce}
${text}`).toString('hex');
      }
      res.writeHead(status, headers).end(text);
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function runHook(payload: unknown, env: Record<string, string>): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK_SCRIPT_PATH], {
      env: { SystemRoot: process.env.SystemRoot ?? '', PATH: process.env.PATH ?? '', ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout }));
    child.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
  });
}

const prePayload = { session_id: 'c1', tool_name: 'Read', tool_input: { file_path: 'a.ts' }, tool_use_id: 'tu1', hook_event_name: 'PreToolUse' };
const env = (url: string) => ({ JARBAS_HOOK_URL: url, JARBAS_HOOK_TOKEN: TOKEN, JARBAS_SESSION_ID: 's1' });

describe('jarbas-hook.mjs', () => {
  it('prints the daemon decision for PreToolUse', async () => {
    const seen: Seen = {};
    const url = await serve(200, { decision: 'allow', reason: 'ok' }, seen);
    const r = await runHook(prePayload, env(url));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('"permissionDecision":"allow"');
    expect(JSON.parse(r.stdout).hookSpecificOutput.hookEventName).toBe('PreToolUse');
    expect(seen.url).toBe('/v1/hooks/pre-tool-use');
    expect(seen.session).toBe('s1');
    expect(seen.authOk).toBe(true);
    expect(seen.headers?.['x-jarbas-nonce']).toMatch(/^[0-9a-f]{32}$/);
    expect(seen.headers).not.toHaveProperty('authorization');
    expect(JSON.stringify(seen.headers) + seen.rawBody).not.toContain(TOKEN);
    expect(seen.body).toMatchObject({ sessionId: 's1', payload: { tool_name: 'Read', tool_use_id: 'tu1' } });
  });

  it("forwards the shell's folder (cwd) with PreToolUse only, when it fits", async () => {
    const seen: Seen = {};
    const url = await serve(200, { decision: 'allow', reason: 'ok' }, seen);
    await runHook({ ...prePayload, cwd: '/proj/.git' }, env(url));
    expect((seen.body as { payload: Record<string, unknown> }).payload.cwd).toBe('/proj/.git');
    const long: Seen = {};
    const url2 = await serve(200, { decision: 'allow', reason: 'ok' }, long);
    await runHook({ ...prePayload, cwd: `/${'x'.repeat(5000)}` }, env(url2));
    expect((long.body as { payload: Record<string, unknown> }).payload).not.toHaveProperty('cwd');
  });

  it('Codex PermissionRequest: prints only a real allow or deny; ask, a forged or missing daemon print nothing', async () => {
    const pr = { session_id: 'c1', tool_name: 'Bash', tool_input: { command: 'pnpm test' }, hook_event_name: 'PermissionRequest', cwd: '/proj' };
    const seen: Seen = {};
    const out = async (reply: unknown, mac: MacMode = 'good') => (await runHook(pr, env(await serve(200, reply, seen, mac)))).stdout;
    expect(JSON.parse(await out({ decision: 'allow', reason: 'ok' }))).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
    expect(seen.url).toBe('/v1/hooks/permission-request');
    expect((seen.body as { payload: Record<string, unknown> }).payload.cwd).toBe('/proj');
    expect(JSON.parse(await out({ decision: 'deny', reason: 'não' })).hookSpecificOutput.decision).toEqual({ behavior: 'deny', message: 'Jarbas: não' });
    expect(await out({ decision: 'ask', reason: 'x' })).toBe('');
    expect(await out({ decision: 'allow', reason: 'x' }, 'squatter')).toBe('');
    expect(await runHook(pr, env('http://127.0.0.1:1'))).toEqual({ code: 0, stdout: '' });
  });

  it('asks when a port squatter answers "allow" (it never sees the token)', async () => {
    const seen: Seen = {};
    const url = await serve(200, { decision: 'allow', reason: 'ok' }, seen, 'squatter');
    const r = await runHook(prePayload, env(url));
    expect(r.stdout).toContain('"permissionDecision":"ask"');
    expect(JSON.stringify(seen.headers) + seen.rawBody).not.toContain(TOKEN);
  });

  it('asks when the reply MAC is missing', async () => {
    const url = await serve(200, { decision: 'allow', reason: 'ok' }, {}, 'none');
    const r = await runHook(prePayload, env(url));
    expect(r.stdout).toContain('"permissionDecision":"ask"');
  });

  it('asks when the reply MAC is wrong', async () => {
    const url = await serve(200, { decision: 'allow', reason: 'ok' }, {}, 'bad');
    const r = await runHook(prePayload, env(url));
    expect(r.stdout).toContain('"permissionDecision":"ask"');
  });

  it('asks when the daemon url is missing', async () => {
    const r = await runHook(prePayload, { JARBAS_HOOK_TOKEN: TOKEN, JARBAS_SESSION_ID: 's1' });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('"permissionDecision":"ask"');
  });

  it('asks when the daemon answers with an error', async () => {
    const url = await serve(500, {});
    const r = await runHook(prePayload, env(url));
    expect(r.stdout).toContain('"permissionDecision":"ask"');
  });

  it('asks when the daemon answers with an unknown decision', async () => {
    const url = await serve(200, { decision: 'yolo', reason: 'x' });
    const r = await runHook(prePayload, env(url));
    expect(r.stdout).toContain('"permissionDecision":"ask"');
  });

  it('asks on unparseable input', async () => {
    const r = await runHook('not json', {});
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('"permissionDecision":"ask"');
  });

  it('is silent for PostToolUse and does not forward the tool response', async () => {
    const seen: Seen = {};
    const url = await serve(200, { ok: true }, seen);
    const r = await runHook({ ...prePayload, hook_event_name: 'PostToolUse', tool_response: { content: 'x'.repeat(1000) } }, env(url));
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('');
    expect(seen.url).toBe('/v1/hooks/post-tool-use');
    expect((seen.body as { payload: Record<string, unknown> }).payload).not.toHaveProperty('tool_response');
  });

  it.each([
    ['PostToolUseFailure', '/v1/hooks/post-tool-use-failure'],
    ['Stop', '/v1/hooks/stop'],
    ['PostToolBatch', '/v1/hooks/post-tool-batch'],
  ])('forwards %s silently to %s', async (event, route) => {
    const seen: Seen = {};
    const url = await serve(200, { ok: true }, seen);
    const r = await runHook({ session_id: 'c1', hook_event_name: event, ...(event === 'Stop' || event === 'PostToolBatch' ? {} : { tool_name: 'Bash', tool_input: {}, tool_use_id: 'tu1', error: 'x'.repeat(100) }) }, env(url));
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('');
    expect(seen.url).toBe(route);
    expect((seen.body as { payload: Record<string, unknown> }).payload).not.toHaveProperty('error');
  });

  it('forwards UserPromptSubmit silently without the prompt (stdout would be added to the prompt context)', async () => {
    const seen: Seen = {};
    const url = await serve(200, { ok: true }, seen);
    const r = await runHook({ session_id: 'c1', hook_event_name: 'UserPromptSubmit', prompt: 'segredo: hunter2', cwd: '/x' }, env(url));
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('');
    expect(seen.url).toBe('/v1/hooks/user-prompt-submit');
    expect(seen.authOk).toBe(true);
    expect(seen.rawBody).not.toContain('hunter2');
    expect(seen.body).toEqual({ sessionId: 's1', payload: { session_id: 'c1', hook_event_name: 'UserPromptSubmit' } });
  });

  it('is silent for UserPromptSubmit when the daemon is down', async () => {
    const r = await runHook({ session_id: 'c1', hook_event_name: 'UserPromptSubmit', prompt: 'x' }, {});
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('');
  });

  it('is silent for PostToolUse even when the daemon is down', async () => {
    const r = await runHook({ ...prePayload, hook_event_name: 'PostToolUse' }, {});
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('');
  });

  it('waits up to 165 s for a decision (the mission review, then a permission card) and keeps 10 s for every other event', () => {
    const source = fs.readFileSync(HOOK_SCRIPT_PATH, 'utf8');
    expect(source).toContain("AbortSignal.timeout(decides() ? 165_000 : 10_000)");
    // Claude's own hook timeout (180 s, claude-preset) stays above the longest wait
    expect(165_000).toBeLessThan(HOOK_TIMEOUT_S * 1000);
  });
});
