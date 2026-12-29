import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatMessage } from '@jarbas/brain';
import { afterEach, describe, expect, it } from 'vitest';
import { FileConversationStore } from '../src/brain-api-store';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-apistore-'));
  dirs.push(d);
  return d;
};
const A = '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d';
const B = '1f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d';

const turn = (n: number, pad = 0): ChatMessage[] => [
  { role: 'user', content: `pergunta ${n}${'x'.repeat(pad)}` },
  { role: 'assistant', content: null, tool_calls: [{ id: `c${n}`, type: 'function', function: { name: 'mcp__jarbas__listar', arguments: '{}' } }] },
  { role: 'tool', tool_call_id: `c${n}`, content: 'ok' },
  { role: 'assistant', content: `resposta ${n}` },
];

describe('FileConversationStore', () => {
  it('round-trips a conversation with tool calls', async () => {
    const dir = path.join(tmp(), 'api');
    const s = new FileConversationStore(dir, () => {});
    const msgs = [...turn(1), ...turn(2)];
    await s.save(A, msgs);
    expect(await s.load(A)).toEqual(msgs);
    expect(await s.load(B)).toBeUndefined();
  });

  it('writes the file with mode 0600 in a 0700 directory and leaves no temporary file', async () => {
    const dir = path.join(tmp(), 'api');
    await new FileConversationStore(dir, () => {}).save(A, turn(1));
    expect(fs.readdirSync(dir)).toEqual([`${A}.json`]);
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(dir, `${A}.json`)).mode & 0o777).toBe(0o600);
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    }
  });

  it('refuses ids that are not UUIDs (no path traversal)', async () => {
    const root = tmp();
    const dir = path.join(root, 'api');
    const s = new FileConversationStore(dir, () => {});
    fs.writeFileSync(path.join(root, 'secret.json'), JSON.stringify({ v: 1, messages: [{ role: 'user', content: 'x' }] }));
    for (const id of ['../secret', '..\\secret', 'a/b', '', 'not-a-uuid', `${A}/../x`]) {
      expect(await s.load(id), id).toBeUndefined();
      await expect(s.save(id, turn(1)), id).rejects.toThrow();
    }
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('a corrupt, empty or foreign-version file reads as missing', async () => {
    const dir = tmp();
    const s = new FileConversationStore(dir, () => {});
    for (const body of ['{not json', '', 'null', JSON.stringify({ v: 2, messages: [] }), JSON.stringify({ v: 1, messages: 'x' }), JSON.stringify([1])]) {
      fs.writeFileSync(path.join(dir, `${A}.json`), body);
      expect(await s.load(A), body).toBeUndefined();
    }
  });

  it('keeps only the current conversation: saving one removes the others; sweep() removes all and stray temporaries', async () => {
    const dir = tmp();
    const s = new FileConversationStore(dir, () => {});
    await s.save(A, turn(1));
    await s.save(B, turn(2));
    expect(fs.readdirSync(dir)).toEqual([`${B}.json`]);
    fs.writeFileSync(path.join(dir, `${A}.json.1234.tmp`), 'x');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'not ours');
    s.sweep(B);
    expect(fs.readdirSync(dir).sort()).toEqual([`${B}.json`, 'notes.txt']);
    s.sweep();
    expect(fs.readdirSync(dir)).toEqual(['notes.txt']);
    new FileConversationStore(path.join(dir, 'missing'), () => {}).sweep(); // no directory: no error
  });

  it('over the cap, drops the oldest whole turns: never a tool_calls without its result, always at least the last turn', async () => {
    const dir = tmp();
    const s = new FileConversationStore(dir, () => {}, 3000);
    await s.save(A, [...turn(1, 900), ...turn(2, 900), ...turn(3, 900), ...turn(4, 900)]);
    const got = (await s.load(A))!;
    expect(got.length).toBeGreaterThan(0);
    expect(got.length % 4).toBe(0);
    expect(got[0]!.role).toBe('user');
    expect(got.at(-1)).toEqual({ role: 'assistant', content: 'resposta 4' });
    const calls = new Set(got.flatMap((m) => m.tool_calls?.map((c) => c.id) ?? []));
    const results = new Set(got.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
    expect(results).toEqual(calls);
    expect(got.length).toBeLessThan(16);
  });

  it('a last turn that alone passes the cap is not saved (and the old file stays), without leaking content to the log', async () => {
    const dir = tmp();
    const logs: string[] = [];
    const s = new FileConversationStore(dir, (m, x) => logs.push(m + JSON.stringify(x ?? {})), 2000);
    await s.save(A, turn(1));
    await s.save(A, [...turn(1), ...turn(2, 5000)]);
    expect(await s.load(A)).toEqual(turn(1));
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toContain('pergunta');
  });
});
