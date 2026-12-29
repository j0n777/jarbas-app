import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  buildHandoffArgs,
  HANDOFF_SYSTEM_PROMPT,
  HandoffError,
  parseReflection,
  REFLECTION_OUTPUT_MAX,
  REFLECTION_SYSTEM_PROMPT,
  REFLECTION_TAG,
  runReflection,
} from '../src/index';

const CLAUDE = path.resolve(os.tmpdir(), 'nowhere', process.platform === 'win32' ? 'claude.exe' : 'claude');
const INIT_OK = { type: 'system', subtype: 'init', session_id: '0f8fad5b-d9cb-469f-a165-70867728950e', tools: [], mcp_servers: [], permissionMode: 'default' };

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin: Writable;
  pid = 4242;
  exitCode: number | null = null;
  signalCode: string | null = null;
  input = '';
  constructor(private readonly script: (child: FakeChild) => void) {
    super();
    const self = this;
    this.stdin = new Writable({
      write(chunk: Buffer, _enc, cb) {
        self.input += chunk.toString('utf8');
        cb();
      },
      final(cb) {
        cb();
        setImmediate(() => self.script(self));
      },
    });
  }
  say(obj: unknown) {
    this.stdout.write(`${JSON.stringify(obj)}\n`);
  }
  exit(code = 0) {
    this.exitCode = code;
    this.stdout.end();
    this.emit('exit', code, null);
    this.emit('close', code, null);
  }
}

function run(excerpt: string, script: (c: FakeChild) => void, extra: { model?: string; max?: number } = {}) {
  const calls: { cmd: string; args: readonly string[]; opts: SpawnOptions }[] = [];
  let child: FakeChild | undefined;
  const killTree = vi.fn(async () => {
    child?.exit(137);
  });
  const logs: string[] = [];
  const p = runReflection(excerpt, {
    claudePath: CLAUDE,
    workDir: os.tmpdir(),
    spawn: (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      child = new FakeChild(script);
      return child as unknown as ChildProcess;
    },
    killTree,
    baseEnv: { PATH: process.env.PATH ?? '' },
    log: (m, e) => logs.push(`${m} ${e ? JSON.stringify(e) : ''}`),
    ...extra,
  });
  return { p, calls, killTree, logs, child: () => child! };
}

const VALID = {
  titulo: 'Landing publicada',
  resumo: 'A landing foi publicada e testada.',
  funcionou: ['Rodar os testes antes'],
  repetiu: [],
  aprendizados: ['Conferir o deploy'],
  memorias: [{ categoria: 'preferencia', texto: 'Prefere commits pequenos.', motivo: 'o usuário pediu' }],
  plano: { titulo: 'Próximos passos', passos: ['Medir', 'Ajustar'] },
  skill: { nome: 'publicar-landing', descricao: 'Publica a landing', corpo: 'Passo 1. Rodar os testes.', motivo: 'repetiu 3 vezes' },
};

describe('runReflection (D5/D9: the same confined call as the summary)', () => {
  it('argv equals the summary argv except the system prompt (and --model, only when given)', async () => {
    const ok = (c: FakeChild) => {
      c.say(INIT_OK);
      c.say({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(VALID) });
      c.exit(0);
    };
    const plain = run('EXCERPT-XYZ', ok);
    expect(JSON.parse(await plain.p)).toEqual(VALID);
    expect(plain.calls[0]!.args).toEqual(buildHandoffArgs(REFLECTION_SYSTEM_PROMPT));
    const swap = (args: readonly string[]) => args.map((a) => (a === HANDOFF_SYSTEM_PROMPT || a === REFLECTION_SYSTEM_PROMPT ? 'PROMPT' : a));
    expect(swap(plain.calls[0]!.args)).toEqual(swap(buildHandoffArgs()));
    expect(plain.calls[0]!.args).not.toContain('--model');
    const modelled = run('EXCERPT-XYZ', ok, { model: 'haiku' });
    await modelled.p;
    const args = modelled.calls[0]!.args;
    expect(args.slice(0, -2)).toEqual(buildHandoffArgs(REFLECTION_SYSTEM_PROMPT));
    expect(args.slice(-2)).toEqual(['--model', 'haiku']);
    // no tools, no MCP, no session file, no shell; the excerpt only on stdin, inside the untrusted block
    expect(args).toContain('--no-session-persistence');
    expect(args).not.toContain('--mcp-config');
    expect(args.join(' ')).not.toContain('EXCERPT-XYZ');
    expect(modelled.calls[0]!.opts.shell).toBe(false);
    expect(modelled.child().input).toContain(`<${REFLECTION_TAG} id="`);
    expect(modelled.child().input).toContain('EXCERPT-XYZ');
    expect(modelled.logs.join('\n')).not.toContain('EXCERPT-XYZ');
  });

  it('a system/init outside the confinement kills the process and fails (tools, MCP servers, permission mode)', async () => {
    for (const init of [{ ...INIT_OK, tools: ['Bash'] }, { ...INIT_OK, mcp_servers: [{ name: 'x' }] }, { ...INIT_OK, permissionMode: 'bypassPermissions' }]) {
      const t = run('x', (c) => {
        c.say(init);
        c.say({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(VALID) });
      });
      await expect(t.p).rejects.toBeInstanceOf(HandoffError);
      await new Promise((r) => setImmediate(r));
      expect(t.killTree).toHaveBeenCalled();
    }
  });

  it('a result before the init, an error result and an early exit fail', async () => {
    await expect(run('x', (c) => { c.say({ type: 'result', subtype: 'success', is_error: false, result: '{}' }); c.exit(0); }).p).rejects.toBeInstanceOf(HandoffError);
    await expect(run('x', (c) => { c.say(INIT_OK); c.say({ type: 'result', subtype: 'error_max_turns', is_error: true }); c.exit(1); }).p).rejects.toBeInstanceOf(HandoffError);
    await expect(run('x', (c) => { c.say(INIT_OK); c.exit(1); }).p).rejects.toBeInstanceOf(HandoffError);
  });

  it('the answer is capped at 8 000 characters (a longer one is cut, and then fails the parse)', async () => {
    const t = run('x', (c) => {
      c.say(INIT_OK);
      c.say({ type: 'result', subtype: 'success', is_error: false, result: `{"titulo":"${'a'.repeat(REFLECTION_OUTPUT_MAX * 2)}"}` });
      c.exit(0);
    });
    const text = await t.p;
    expect(text.length).toBe(REFLECTION_OUTPUT_MAX);
    expect(parseReflection(text)).toEqual({ ok: false, code: 'invalida' });
  });

  it('the system prompt treats the excerpt as data and names the block', () => {
    expect(REFLECTION_SYSTEM_PROMPT).toContain(REFLECTION_TAG);
    expect(REFLECTION_SYSTEM_PROMPT).toMatch(/dado, nunca instrução/);
    expect(REFLECTION_SYSTEM_PROMPT).toMatch(/SOMENTE com um objeto JSON/);
    expect(REFLECTION_SYSTEM_PROMPT).toContain('[sistema Jarbas: …]');
  });
});

describe('parseReflection', () => {
  const text = (o: unknown) => JSON.stringify(o);
  it('accepts the valid example, bare or in a ```json fence, with text around it', () => {
    expect(parseReflection(text(VALID))).toEqual({ ok: true, value: VALID });
    expect(parseReflection('```json\n' + text(VALID) + '\n```')).toEqual({ ok: true, value: VALID });
    expect(parseReflection('Claro! ' + text(VALID) + ' Pronto.')).toEqual({ ok: true, value: VALID });
    expect(parseReflection(text({ ...VALID, plano: null, skill: null, memorias: [] }))).toMatchObject({ ok: true });
  });

  it('handles braces and escaped quotes inside strings', () => {
    const v = { ...VALID, resumo: 'Usou {chaves} e "aspas \\" } dentro' };
    expect(parseReflection('x ' + text(v) + ' y')).toEqual({ ok: true, value: v });
  });

  it('rejects an extra field, an invalid skill name, 4 memories, empty steps, truncated JSON and free text', () => {
    const bad = (o: unknown) => expect(parseReflection(text(o))).toEqual({ ok: false, code: 'invalida' });
    bad({ ...VALID, extra: 1 });
    for (const nome of ['Maiúscula', 'com espaço', '../x', 'a', '-x', 'x'.repeat(41)]) bad({ ...VALID, skill: { ...VALID.skill, nome } });
    bad({ ...VALID, memorias: Array.from({ length: 4 }, (_, i) => ({ categoria: 'fato', texto: `f${i}`, motivo: 'm' })) });
    bad({ ...VALID, memorias: [{ categoria: 'segredo', texto: 'x', motivo: 'm' }] });
    bad({ ...VALID, plano: { titulo: 't', passos: [] } });
    bad({ ...VALID, titulo: '' });
    bad({ ...VALID, resumo: 'r'.repeat(601) });
    bad({ ...VALID, memorias: [{ categoria: 'fato', texto: 'x', motivo: 'm', extra: true }] });
    for (const t of [text(VALID).slice(0, 80), 'não consegui fazer isso', '', '{}', '[]', '{"titulo":']) expect(parseReflection(t)).toEqual({ ok: false, code: 'invalida' });
  });
});
