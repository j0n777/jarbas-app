import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { agyHookCommand, antigravityPreset, antigravityResumablePreset, createPtyFactory, hasAgyProjectHooks, HOOK_SCRIPT_PATH, withAgyHooks } from '../src/index';

const TOKEN = 'secret';
const ID = '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d';
const servers: http.Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(() => r(undefined)));
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest();

interface Seen {
  url: string;
  payload: Record<string, unknown>;
  raw: string;
}

async function serve(decision: string, seen: Seen[] = [], authentic = true): Promise<string> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      seen.push({ url: req.url ?? '', payload: (JSON.parse(raw) as { payload: Record<string, unknown> }).payload, raw });
      const text = JSON.stringify({ decision, reason: 'r' });
      const mac = hmac(hmac(authentic ? TOKEN : 'other', 'jarbas-hook-resp'), `${String(req.headers['x-jarbas-nonce'])}\n${text}`).toString('hex');
      res.writeHead(200, { 'x-jarbas-mac': mac }).end(text);
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function runHook(payload: unknown, url: string | undefined): Promise<{ code: number | null; out: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const env = url === undefined ? {} : { JARBAS_HOOK_URL: url, JARBAS_HOOK_TOKEN: TOKEN, JARBAS_SESSION_ID: 's1' };
    const child = spawn(process.execPath, [HOOK_SCRIPT_PATH, '--agy'], { env: { SystemRoot: process.env.SystemRoot ?? '', PATH: process.env.PATH ?? '', ...env } });
    let stdout = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out: JSON.parse(stdout || '{}') as Record<string, unknown> }));
    child.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
  });
}

const CWD = path.resolve('/p');
const FILE = path.join(CWD, 'a.ts');
const pre = (name: string, args: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  hookEventName: 'PreToolUse',
  conversationId: ID,
  rootConversationId: ID,
  cwd: CWD,
  lastUserInput: 'SEGREDO-DO-USUARIO',
  transcriptPath: '/t/SEGREDO-TRANSCRIPT',
  toolCall: { id: 'call_1', name, args },
  ...over,
});

describe('jarbas-hook.mjs --agy', () => {
  it.each([
    ['allow', 'auto_approve'],
    ['deny', 'deny'],
    ['ask', 'allow'],
    ['banana', 'allow'],
  ])('daemon %s becomes %s', async (from, to) => {
    const r = await runHook(pre('run_command', { CommandLine: 'echo x' }), await serve(from));
    expect(r.code).toBe(0);
    expect(r.out.decision).toBe(to);
  });

  it('any failure goes on to agy’s own check, never approves', async () => {
    const payload = pre('run_command', { CommandLine: 'echo x' });
    for (const url of ['http://127.0.0.1:1', undefined, await serve('allow', [], false)]) {
      expect((await runHook(payload, url)).out.decision).toBe('allow');
    }
    expect((await runHook('not json', await serve('allow'))).out.decision).toBe('allow');
  });

  it('maps a shell call, keeps the call id and folder, and never forwards the prompt or the transcript', async () => {
    const seen: Seen[] = [];
    await runHook(pre('run_command', { CommandLine: 'pnpm test', WaitMsBeforeAsync: 5000, toolSummary: 'run tests' }), await serve('allow', seen));
    expect(seen[0]!.url).toBe('/v1/hooks/pre-tool-use');
    expect(seen[0]!.payload).toEqual({
      session_id: ID, tool_name: 'Bash', tool_input: { command: 'pnpm test', description: 'run tests' }, tool_use_id: 'call_1', hook_event_name: 'PreToolUse', cwd: CWD,
    });
    expect(seen[0]!.raw).not.toContain('SEGREDO');
  });

  it.each([
    ['read_file', { Path: FILE, StartLine: 1, EndLine: 9 }, 'Read'],
    ['write_file', { Path: FILE, Content: 'x', Overwrite: true }, 'Write'],
    ['edit_file', { Path: FILE, Edits: [{ Target: 'a', Replacement: 'b' }] }, 'Edit'],
  ])('maps %s', async (name, args, tool) => {
    const seen: Seen[] = [];
    await runHook(pre(name, args), await serve('allow', seen));
    expect(seen[0]!.payload.tool_name).toBe(tool);
    expect((seen[0]!.payload.tool_input as { file_path: string }).file_path).toBe(FILE);
  });

  it.each([
    ['manage_task', { Action: 'send_input', TaskId: 't', Input: 'rm -rf /' }],
    ['search_web', { query: 'x' }],
    ['Read', { file_path: FILE }],
    ['Bash', { command: 'echo' }],
    ['run_command', { CommandLine: 'echo x', Cwd: '/etc' }],
    ['run_command', { CommandLine: 'echo x', BypassSandbox: true }],
    ['run_command', { CommandLine: 'echo x', IsDaemon: true }],
    ['run_command', { CommandLine: 7 }],
    ['read_file', { Path: 'relative.ts' }],
    ['read_file', { Path: FILE, Surprise: 1 }],
    ['write_file', { Content: 'x' }],
    ['constructor', {}],
  ])('leaves %s unmapped, so it asks', async (name, args) => {
    const seen: Seen[] = [];
    await runHook(pre(name, args), await serve('ask', seen));
    expect(seen[0]!.payload.tool_name).toBe(`agy:${name}`);
    expect(seen[0]!.payload.tool_input).toEqual(args);
  });

  it('agy’s own to-do list is not sent to the daemon', async () => {
    const seen: Seen[] = [];
    expect((await runHook(pre('update_steps', { steps: [] }), await serve('deny', seen))).out.decision).toBe('allow');
    expect(seen).toHaveLength(0);
  });

  it('PostToolUse closes the call (a failed one as a failure) and drops the result', async () => {
    const seen: Seen[] = [];
    const url = await serve('allow', seen);
    const post = { ...pre('run_command', { CommandLine: 'echo x' }), hookEventName: 'PostToolUse', result: 'SEGREDO-SAIDA', error: '' };
    expect((await runHook(post, url)).out).toEqual({});
    await runHook({ ...post, error: 'SEGREDO-ERRO' }, url);
    expect(seen.map((s) => s.url)).toEqual(['/v1/hooks/post-tool-use', '/v1/hooks/post-tool-use-failure']);
    expect(seen.map((s) => s.raw).join()).not.toContain('SEGREDO');
  });

  it('Stop of the main conversation is forwarded; a subagent’s is not; both may stop', async () => {
    const seen: Seen[] = [];
    const url = await serve('allow', seen);
    const stop = { hookEventName: 'Stop', conversationId: ID, rootConversationId: ID };
    expect((await runHook(stop, url)).out.decision).toBe('allow');
    expect((await runHook({ ...stop, conversationId: 'sub' }, url)).out.decision).toBe('allow');
    expect(seen.map((s) => s.url)).toEqual(['/v1/hooks/stop']);
    expect(seen[0]!.payload).toEqual({ session_id: ID, hook_event_name: 'Stop' });
  });
});

const tmp = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-agy-')));
  dirs.push(d);
  return d;
};
const ctx = (id = 's1') => ({ info: { id, projectRoot: '/p' }, baseEnv: {} }) as never;
const make = (on: boolean, hookDir: string, over: Partial<Parameters<typeof withAgyHooks>[1]> = {}) =>
  withAgyHooks(antigravityResumablePreset, {
    hookScript: HOOK_SCRIPT_PATH, nodePath: process.execPath, hookDir,
    issueHookToken: (id) => `t-${id}`, hookUrl: () => 'http://127.0.0.1:1', enabled: () => on, ...over,
  });

describe('withAgyHooks', () => {
  it('off: exactly the plain preset, nothing written, no credential', () => {
    const dir = path.join(tmp(), 'agy-hook');
    const p = make(false, dir);
    expect(p.args(ctx())).toEqual([]);
    expect(p.extraEnv!(ctx())).toEqual({});
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('on: adds the Jarbas folder (start and resume), writes only the hooks file, and re-creates it', () => {
    const dir = path.join(tmp(), 'agy-hook');
    const p = make(true, dir);
    expect(p.args(ctx())).toEqual([`--add-dir=${dir}`]);
    expect(p.resumeArgs!(ctx(), ID)).toEqual([`--add-dir=${dir}`, `--conversation=${ID}`]);
    expect(p.extraEnv!(ctx())).toEqual({ JARBAS_HOOK_URL: 'http://127.0.0.1:1', JARBAS_HOOK_TOKEN: 't-s1', JARBAS_SESSION_ID: 's1' });
    const file = path.join(dir, '.agents', 'hooks.json');
    const good = fs.readFileSync(file, 'utf8');
    const [[name, jarbas]] = Object.entries(JSON.parse(good) as Record<string, Record<string, Array<{ matcher?: string; hooks?: Array<{ command: string; timeout: number }> }>>>) as [[string, Record<string, Array<{ matcher?: string; hooks?: Array<{ command: string; timeout: number }> }>>]];
    // a name a project's hooks file cannot guess, so it cannot replace or switch off this one
    expect(name).toMatch(/^jarbas-[0-9a-f]{16}$/);
    const hooks = { jarbas };
    expect(Object.keys(hooks.jarbas)).toEqual(['PreToolUse', 'PostToolUse', 'Stop']);
    expect(hooks.jarbas.PreToolUse![0]!.matcher).toBe('*');
    expect(hooks.jarbas.PreToolUse![0]!.hooks![0]).toMatchObject({ command: agyHookCommand(process.execPath, HOOK_SCRIPT_PATH), timeout: 180 });
    fs.writeFileSync(file, '{}');
    fs.writeFileSync(path.join(dir, 'GEMINI.md'), 'planted');
    fs.mkdirSync(path.join(dir, '.agents', 'skills'));
    p.args(ctx());
    expect(fs.readFileSync(file, 'utf8')).toBe(good);
    expect(fs.readdirSync(dir)).toEqual(['.agents']);
    expect(fs.readdirSync(path.join(dir, '.agents'))).toEqual(['hooks.json']);
  });

  it('a folder that is really a link: no hook, and nothing written through it', () => {
    const base = tmp();
    const target = path.join(base, 'elsewhere');
    fs.mkdirSync(target);
    fs.symlinkSync(target, path.join(base, 'agy-hook'), 'junction');
    const why: string[] = [];
    const p = make(true, path.join(base, 'agy-hook'), { onSkipped: (w) => why.push(w) });
    expect(p.args(ctx())).toEqual([]);
    expect(p.extraEnv!(ctx())).toEqual({});
    expect(fs.readdirSync(target)).toEqual([]);
    expect(why.length).toBeGreaterThan(0);
  });

  it('a path cmd.exe could read differently: no hook', () => {
    for (const bad of ['C:/a"b/node.exe', 'C:/a%b/node.exe', 'C:/a!b/node.exe', 'C:/a\nb']) expect(agyHookCommand(bad, 'C:/j/h.mjs', 'win32')).toBeUndefined();
    expect(agyHookCommand('C:\\Program Files\\node.exe', 'C:\\j\\h.mjs', 'win32')).toBe('"C:/Program Files/node.exe" "C:/j/h.mjs" --agy');
    expect(agyHookCommand('/n/node', '/j/h.mjs', 'linux')).toBe("'/n/node' '/j/h.mjs' --agy");
    expect(agyHookCommand("/o'b/node", '/j/h.mjs', 'linux')).toBeUndefined();
    const dir = path.join(tmp(), 'agy-hook');
    expect(make(true, dir, { nodePath: 'C:/a%b/node.exe' }).args(ctx())).toEqual([]);
  });

  it('resumes only a UUID and never skips permissions', () => {
    expect(() => antigravityResumablePreset.resumeArgs!(ctx(), '--dangerously-skip-permissions')).toThrow();
    const all = [...make(true, path.join(tmp(), 'h')).args(ctx()), ...antigravityResumablePreset.resumeArgs!(ctx(), ID)].join(' ');
    expect(all).not.toMatch(/dangerous|skip-permissions|--mode|accept-edits/);
  });

  it('a resumable agy session learns the conversation id the hook reports', () => {
    const f = createPtyFactory([antigravityResumablePreset]);
    const a = f.create({ preset: 'antigravity', id: 's', projectRoot: '/p' } as never);
    a.noteExternalSessionId!('not-a-uuid');
    expect(a.resumeState()).toBeUndefined();
    a.noteExternalSessionId!(ID);
    expect(a.resumeState()).toBe(ID);
    expect(createPtyFactory([antigravityPreset]).create({ preset: 'antigravity' } as never).noteExternalSessionId).toBeUndefined();
  });
});

describe('a project with its own agy hooks', () => {
  const plant = (root: string, rel: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), '{}');
  };

  it.each(['.agents/hooks.json', '.agent/hooks.json', '_agents/hooks.json', '_agent/hooks.json', '.agents/plugins/x/hooks.json'])('is noticed: %s', (rel) => {
    const root = tmp();
    fs.mkdirSync(path.join(root, 'sub'));
    expect(hasAgyProjectHooks(root)).toBe(false);
    plant(root, rel);
    expect(hasAgyProjectHooks(root)).toBe(true);
    expect(hasAgyProjectHooks(path.join(root, 'sub'))).toBe(true);
  });

  it('opens without the Jarbas hook', () => {
    const root = tmp();
    plant(root, '.agents/hooks.json');
    const why: string[] = [];
    const p = make(true, path.join(tmp(), 'agy-hook'), { onSkipped: (w) => why.push(w) });
    const c = { info: { id: 's1', projectRoot: root }, baseEnv: {} } as never;
    expect(p.args(c)).toEqual([]);
    expect(p.extraEnv!(c)).toEqual({});
    expect(why.join()).toContain('hooks');
  });

  it('appearing while the session runs: agy is told to ask for every call, and the daemon is not asked', async () => {
    const root = tmp();
    plant(root, '.agents/hooks.json');
    const seen: Seen[] = [];
    const url = await serve('allow', seen);
    const r = await runHook(pre('run_command', { CommandLine: 'echo x' }, { cwd: root }), url);
    expect(r.out.decision).toBe('force_ask');
    expect(seen).toHaveLength(0);
    await runHook({ hookEventName: 'Stop', conversationId: ID, rootConversationId: ID, cwd: root }, url);
    expect(seen.map((s) => s.url)).toEqual(['/v1/hooks/stop']);
  });
});

describe('resuming with a request', () => {
  it('hands it over on the command line', () => {
    const c = { info: { id: 's1', projectRoot: '/p' }, baseEnv: {}, resumePrompt: 'continua' } as never;
    expect(antigravityResumablePreset.resumeArgs!(c, ID)).toEqual([`--conversation=${ID}`, '--prompt-interactive=continua']);
  });
});
