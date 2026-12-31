import { EventEmitter } from 'node:events';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { buildHandoffArgs, ORGANIZER_SYSTEM_PROMPT, parseOrganizerAnswer, runSessionOrganizer, type SpawnFn } from '../src/index';

describe('session organizer', () => {
  it('runs the confined call: no tools, no MCP, no session file, haiku, the list as untrusted data', async () => {
    let argv: readonly string[] = [];
    let stdin = '';
    const spawn = ((_cmd: string, args: readonly string[]) => {
      argv = args;
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: undefined });
      child.stdin.on('data', (c) => (stdin += c));
      child.stdin.on('end', () => {
        child.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', tools: [], mcp_servers: [], permissionMode: 'default' })}\n`);
        child.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' })}\n`);
      });
      return child;
    }) as unknown as SpawnFn;
    await expect(runSessionOrganizer('{"n":1}', { claudePath: path.resolve('claude.exe'), workDir: path.resolve('.'), spawn })).resolves.toBe('ok');
    expect(argv).toEqual(buildHandoffArgs(ORGANIZER_SYSTEM_PROMPT, 'haiku'));
    expect(stdin).toContain('nao_confiavel="true">\n{"n":1}');
  });

  it('the answer is strict: extra fields, wrong types and other shapes are refused', () => {
    const ok = { n: 1, nome: 'a', emoji: '📁', grupo: 'g' };
    const r = parseOrganizerAnswer(JSON.stringify({ grupos: [{ nome: 'g', emoji: '📁', x: 1 }], itens: [ok, { ...ok, x: 1 }, { ...ok, n: '2' }] }));
    expect(r).toEqual({ grupos: [], itens: [ok] });
    for (const bad of ['nada', '[]', '{"grupos":[],"itens":[],"x":1}', '{"itens":[]}']) expect(parseOrganizerAnswer(bad), bad).toBeUndefined();
  });
});
