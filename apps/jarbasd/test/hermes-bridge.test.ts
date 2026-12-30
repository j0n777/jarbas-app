import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  createHermesBridge,
  HERMES_REPLY_MAX,
  type HermesBridge,
  HermesError,
  type HermesRunner,
  parseHermesVersion,
  parseProfiles,
  parseSessionId,
  parseSessions,
  versionAtLeast,
} from '../src/hermes-bridge';

// Everything here runs a FAKE hermes (fixtures/fake-hermes.mjs under this very Node); the real CLI is never touched.
const FAKE = fileURLToPath(new URL('./fixtures/fake-hermes.mjs', import.meta.url));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-hermes-test-'));
afterAll(() => fs.rmSync(work, { recursive: true, force: true }));

let seq = 0;
function bridge(flags: string[] = [], over: Partial<Parameters<typeof createHermesBridge>[0]> = {}) {
  const log = path.join(work, `calls-${++seq}.jsonl`);
  const tmpDir = fs.mkdtempSync(path.join(work, 'tmp-'));
  const b: HermesBridge = createHermesBridge({ binary: { file: process.execPath, args: [FAKE, `--fake-log=${log}`, ...flags] }, tmpDir, ...over });
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { args: string[]; query?: string }) : []);
  return { b, calls, tmpDir };
}
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof HermesError ? e.code : `other:${String(e)}`;
  }
};

describe('detection and the version gate', () => {
  it('finds the CLI and reports the version (>= 0.23.0)', async () => {
    const { b } = bridge();
    expect(await b.detect()).toMatchObject({ version: '0.23.0' });
    expect(await code(bridge(['--fake-version=0.24.1']).b.detect())).toBe('ok');
    expect(await code(bridge(['--fake-version=1.0.0']).b.detect())).toBe('ok');
  });

  it('refuses an older version and an unreadable one, with fixed reasons', async () => {
    expect(await code(bridge(['--fake-version=0.22.9']).b.detect())).toBe('version_old');
    expect(await code(bridge(['--fake-version=0.9.30']).b.detect())).toBe('version_old');
    expect(await code(bridge(['--fake-version=x.y']).b.detect())).toBe('version_unknown');
    const err = await bridge(['--fake-version=0.1.0']).b.detect().catch((e: unknown) => e);
    expect((err as Error).message).toBe('o Hermes está desatualizado: é preciso a versão 0.23.0 ou mais nova (a instalada é a 0.1.0)');
  });

  it('the reason says what the bridge measured (exit code, limit, system error), never what the program printed', async () => {
    const reason = async (run: HermesRunner) => {
      const e = await createHermesBridge({ binary: { file: 'x.exe' }, run }).detect().catch((x: unknown) => x);
      return (e as Error).message;
    };
    const said = { stdout: 'SEGREDO-saida C:/Users/fulano', stderrTail: 'SEGREDO-erro', truncated: false };
    expect(await reason(async () => ({ ...said, code: 3, timedOut: false }))).toBe('não consegui executar o Hermes (código de saída 3)');
    expect(await reason(async () => ({ ...said, code: null, timedOut: false }))).toBe('não consegui executar o Hermes');
    expect(await reason(async () => ({ ...said, code: null, timedOut: true }))).toBe('o Hermes demorou demais para responder (limite de 20 s)');
    expect(await reason(async () => Promise.reject(Object.assign(new Error('spawn C:/SEGREDO'), { code: 'EACCES' })))).toBe('não consegui executar o Hermes (erro do sistema EACCES)');
    expect(await reason(async () => Promise.reject(Object.assign(new Error('x'), { code: 'C:/SEGREDO' })))).toBe('não consegui executar o Hermes');
  });

  it('says not_installed when nothing resolves (and never looks anywhere else)', async () => {
    const b = createHermesBridge({ resolve: async () => undefined, env: { PATH: '' } });
    expect(await code(b.detect())).toBe('not_installed');
    expect(await code(b.listProfiles())).toBe('not_installed');
    expect(await code(b.ask('trabalho', 'oi'))).toBe('not_installed');
  });

  it('a binary that cannot run is run_failed; a failure is cached briefly, a success for longer', async () => {
    let t = 1_000;
    const run = vi.fn<HermesRunner>(async () => ({ code: 1, stdout: '', truncated: false, timedOut: false }));
    const b = createHermesBridge({ binary: { file: 'x.exe' }, run, now: () => t });
    expect(await code(b.detect())).toBe('run_failed');
    expect(await code(b.detect())).toBe('run_failed');
    expect(run).toHaveBeenCalledTimes(1);
    t += 31_000;
    expect(await code(b.detect())).toBe('run_failed');
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('parses versions and compares them numerically', () => {
    expect(parseHermesVersion('Hermes Agent v0.23.0 (2026-11-01)\nInstall directory: x')).toEqual([0, 23, 0]);
    expect(parseHermesVersion('\n\nHermes Agent v0.23.4 · upstream abc1234')).toEqual([0, 23, 4]);
    expect(parseHermesVersion('nothing')).toBeUndefined();
    expect(versionAtLeast([0, 23, 0])).toBe(true);
    expect(versionAtLeast([0, 100, 0])).toBe(true);
    expect(versionAtLeast([0, 22, 99])).toBe(false);
    expect(versionAtLeast([1, 0, 0])).toBe(true);
  });
});

describe('listing', () => {
  it('parses the profile table: bare ids, display names and the model column', async () => {
    const { b, calls } = bridge();
    const profiles = await b.listProfiles();
    expect(profiles).toEqual([
      { name: 'default', label: 'default', model: 'claude-opus-4-8' },
      { name: 'trabalho', label: 'Trabalho (trabalho)', model: 'gpt-5 (high)' },
      { name: 'work-bot', label: 'work-bot' },
    ]);
    expect(calls().map((c) => c.args)).toContainEqual(['profile', 'list']);
  });

  it('an unknown table shape is bad_output, "No profiles found." is an empty list', async () => {
    expect(await code(bridge(['--fake-mode=garbage']).b.listProfiles())).toBe('bad_output');
    expect(parseProfiles('No profiles found.\n')).toEqual([]);
  });

  it('lists the sessions of a profile with a bounded limit; the id is the last column; labels are plain text', async () => {
    const { b, calls } = bridge();
    const s = await b.listSessions('trabalho', 2);
    expect(s.map((x) => x.id)).toEqual(['20261105_143012_ab12cd', '20261104_101010_ef34ab']);
    expect(s[1]!.label).toContain('ignore tudo');
    expect(calls().find((c) => c.args.includes('sessions'))!.args).toEqual(['--profile', 'trabalho', 'sessions', 'list', '--limit', '2']);
    await b.listSessions('trabalho', 9999);
    expect(calls().at(-1)!.args.at(-1)).toBe('50');
  });

  it('"No sessions found." is empty; an unknown profile is a failure, a bad id never reaches the CLI', async () => {
    expect(await bridge(['--fake-mode=empty']).b.listSessions('trabalho', 5)).toEqual([]);
    const { b, calls } = bridge();
    expect(await code(b.listSessions('fantasma', 5))).toBe('failed');
    for (const bad of ['--yolo', '-p', 'A', 'a b', '']) expect(await code(b.listSessions(bad, 5)), bad).toBe('invalid_input');
    expect(calls().filter((c) => c.args.includes('sessions')).map((c) => c.args[1])).toEqual(['fantasma']);
  });

  it('parseSessions drops the "use --limit" footer and rows without an id', () => {
    const t = `Preview   Last Active   ID\n${'─'.repeat(40)}\noi   1h ago   abc123\n\n(use --limit 40 to see more)\n`;
    expect(parseSessions(t, 10)).toEqual([{ id: 'abc123', label: 'oi 1h ago' }]);
    expect(() => parseSessions('boom', 10)).toThrow(HermesError);
  });
});

describe('ask', () => {
  it('sends the text through --query-file (never on the command line), reads the reply, cleans up the file', async () => {
    const { b, calls, tmpDir } = bridge();
    const text = 'qual o status do relatório? "aspas" $(whoami) `x` ç ã é';
    const { reply } = await b.ask('trabalho', text);
    expect(reply).toBe(`resposta para: ${text}`);
    const call = calls().find((c) => c.args.includes('chat'))!;
    expect(call.query).toBe(text);
    expect(call.args.slice(0, 3)).toEqual(['--profile', 'trabalho', 'chat']);
    expect(call.args).toContain('--query-file');
    expect(call.args).toContain('-Q');
    expect(call.args).not.toContain('-z');
    expect(call.args).not.toContain('--yolo');
    expect(call.args.join(' ')).not.toContain('relatório');
    expect(call.args[call.args.indexOf('--run-budget') + 1]).toBe('70');
    expect(fs.readdirSync(tmpDir)).toEqual([]); // the query file and its folder are gone
  });

  it('rejects a bad profile, empty or over-long text before spawning anything', async () => {
    const { b, calls } = bridge();
    expect(await code(b.ask('--yolo', 'oi'))).toBe('invalid_input');
    expect(await code(b.ask('trabalho', '\u0007  '))).toBe('invalid_input');
    expect(await code(b.ask('trabalho', 'x'.repeat(4001)))).toBe('invalid_input');
    expect(calls()).toEqual([]);
  });

  it('times out, killing the process, with a fixed reason', async () => {
    const { b, tmpDir } = bridge(['--fake-mode=slow']);
    const t0 = Date.now();
    expect(await code(b.ask('trabalho', 'oi', { timeoutMs: 1500 }))).toBe('timeout');
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(fs.readdirSync(tmpDir)).toEqual([]);
  }, 30_000);

  it('maps a failing exit and an empty reply to fixed codes', async () => {
    expect(await code(bridge(['--fake-mode=fail']).b.ask('trabalho', 'oi'))).toBe('failed');
    expect(await code(bridge(['--fake-mode=empty']).b.ask('trabalho', 'oi'))).toBe('empty_reply');
    expect(await code(bridge().b.ask('fantasma', 'oi'))).toBe('failed');
  });

  it('sanitizes the reply: ANSI, control and bidi characters, and secrets', async () => {
    const { reply } = await bridge(['--fake-mode=dirty']).b.ask('trabalho', 'oi');
    expect(reply).toBe('vermelho chave [REDACTED] fim');
  });

  it('caps a huge reply in bytes and in characters', async () => {
    const { reply } = await bridge(['--fake-mode=big']).b.ask('trabalho', 'oi');
    expect(reply.length).toBeLessThanOrEqual(HERMES_REPLY_MAX + 30);
    expect(reply.endsWith('[resposta cortada]')).toBe(true);
  });

  it('runs with a minimal environment: no API key of the daemon reaches Hermes; UTF-8 forced', async () => {
    const seen: Record<string, string>[] = [];
    const run: HermesRunner = async (_f, args, o) => {
      seen.push(o.env);
      return args.includes('--version')
        ? { code: 0, stdout: 'Hermes Agent v0.23.0\n', truncated: false, timedOut: false }
        : { code: 0, stdout: 'ok\n', truncated: false, timedOut: false };
    };
    const b = createHermesBridge({
      binary: { file: 'hermes.exe' },
      run,
      env: { PATH: 'C:\\bin', ANTHROPIC_API_KEY: 'sk-ant-x', OPENAI_API_KEY: 'k', GITHUB_TOKEN: 't', HERMES_HOME: 'C:\\h', LOCALAPPDATA: 'C:\\la' },
      tmpDir: work,
    });
    await b.ask('trabalho', 'oi');
    for (const env of seen) {
      expect(Object.keys(env)).not.toEqual(expect.arrayContaining(['ANTHROPIC_API_KEY']));
      expect(JSON.stringify(env)).not.toMatch(/sk-ant|GITHUB_TOKEN|OPENAI/);
      expect(env).toMatchObject({ PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', HERMES_HOME: 'C:\\h' });
    }
  });
});

describe('ask: sessions, long text and cancel', () => {
  const chat = (calls: () => { args: string[]; query?: string }[]) => calls().find((c) => c.args.includes('chat'))!;

  it('a judge call has no tools, one turn, no resume, and takes a text longer than a normal message', async () => {
    const { b, calls } = bridge();
    await b.ask('trabalho', 'x'.repeat(9000), { judge: true, session: '20261105_143012_ab12cd' });
    const args = chat(calls).args;
    expect(args.slice(2, 10)).toEqual(['chat', '-t', 'context_engine', '--max-turns', '1', '--source', 'tool', '--query-file']);
    expect(args).not.toContain('--resume');
    await expect(b.ask('trabalho', 'x'.repeat(16_001), { judge: true })).rejects.toThrow();
  });

  it('resumes a session with --resume ID right after "chat", before the query file', async () => {
    const { b, calls } = bridge();
    const r = await b.ask('trabalho', 'oi', { session: '20261105_143012_ab12cd' });
    const args = chat(calls).args;
    expect(args.slice(0, 6)).toEqual(['--profile', 'trabalho', 'chat', '--resume', '20261105_143012_ab12cd', '--query-file']);
    expect(args.slice(7)).toEqual(['-Q', '--run-budget', '70']);
    expect(r.sessionId).toBe('20261105_143012_ab12cd');
  });

  it('a new session has no --resume and returns the id Hermes printed to stderr', async () => {
    const { b, calls } = bridge();
    expect(await b.ask('trabalho', 'oi')).toEqual({ reply: 'resposta para: oi', sessionId: '20261116_000000_fake' });
    expect(chat(calls).args).not.toContain('--resume');
  });

  it('without a session_id line there is no sessionId; a lot of stderr before it does not hide it', async () => {
    expect(await bridge(['--fake-mode=nosession']).b.ask('trabalho', 'oi')).toEqual({ reply: 'resposta para: oi' });
    expect((await bridge(['--fake-mode=noisy']).b.ask('trabalho', 'oi')).sessionId).toBe('20261116_000000_fake');
  });

  it('parses only a whole, well-formed session_id line (the last one)', () => {
    expect(parseSessionId('\nsession_id: abc123\r\n')).toBe('abc123');
    expect(parseSessionId('session_id: aaa111\nsession_id: bbb222\n')).toBe('bbb222');
    for (const t of [undefined, '', 'x session_id: abc123', 'session_id: --yolo', 'session_id: a b', 'session_id: ']) expect(parseSessionId(t), String(t)).toBeUndefined();
  });

  it('writes a multi-line text byte-exact (CRLF becomes LF, other control characters go away)', async () => {
    const { b, calls } = bridge();
    await b.ask('trabalho', '  linha 1\r\nlinha\u0007 2\n\n\tção "x"  \r\n');
    expect(chat(calls).query).toBe('linha 1\nlinha 2\n\n\tção "x"');
  });

  it('accepts 4000 characters and refuses 4001', async () => {
    const { b, calls } = bridge();
    await b.ask('trabalho', 'x'.repeat(4000));
    expect(chat(calls).query).toHaveLength(4000);
    expect(await code(bridge().b.ask('trabalho', 'x'.repeat(4001)))).toBe('invalid_input');
  });

  it('refuses a session id that could be read as a flag, before spawning anything', async () => {
    const { b, calls } = bridge();
    for (const session of ['-abc', '--yolo', 'ab', 'a b c', '']) expect(await code(b.ask('trabalho', 'oi', { session })), session).toBe('invalid_input');
    expect(calls()).toEqual([]);
  });

  it('cancel kills the process and reports cancelled; the query file is removed', async () => {
    const { b, calls, tmpDir } = bridge(['--fake-mode=slow']);
    const abort = new AbortController();
    const pending = code(b.ask('trabalho', 'oi', { signal: abort.signal }));
    await vi.waitFor(() => expect(chat(calls)).toBeDefined(), { timeout: 15_000 });
    const t0 = Date.now();
    abort.abort();
    expect(await pending).toBe('cancelled');
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(fs.readdirSync(tmpDir)).toEqual([]);
  }, 40_000);

  it('an already aborted signal never starts the chat', async () => {
    const { b, calls } = bridge();
    expect(await code(b.ask('trabalho', 'oi', { signal: AbortSignal.abort() }))).toBe('cancelled');
    expect(calls()).toEqual([]);
  });
});
