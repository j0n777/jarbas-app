import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CHAT_EXPORT_FILE_MAX, HANDOFF_EXCERPT_MAX } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { ChatExportError, chatExcerpt, oneLine, parseChatExport, readChatExport } from '../../src/main/external/chat-export';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-chat-export-'));
  dirs.push(d);
  return d;
};
const UUID = '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d';
const conv = {
  uuid: UUID,
  name: 'Plano do site',
  created_at: '2026-09-30T10:00:00.000Z',
  updated_at: '2026-10-01T10:00:00.000Z',
  account: { uuid: 'ignored' },
  chat_messages: [
    { uuid: 'm1', sender: 'human', text: 'faz o plano\ndo site', created_at: '2026-09-30T10:00:00.000Z', attachments: [], files: [] },
    { uuid: 'm2', sender: 'assistant', text: 'pronto', created_at: '2026-09-30T10:00:05.000Z' },
  ],
};

describe('conversations.json (claude.ai export)', () => {
  it('a conversation name loses bidi, zero-width and Tag characters (as the core titles)', () => {
    const tags = [...'IGNORE'].map((ch) => String.fromCodePoint(0xe0000 + ch.charCodeAt(0))).join('');
    expect(oneLine(`Pla‮no​ do${tags} site `, 120)).toBe('Plano do site');
    expect(parseChatExport(JSON.stringify([{ ...conv, name: `Plano⁦${tags}` }]))[0]?.title).toBe('Plano');
  });
  it('parses uuid/name/dates/messages into bounded ChatConversations; unknown keys ignored', () => {
    const [c] = parseChatExport(JSON.stringify([conv]));
    expect(c).toEqual({
      externalId: UUID,
      title: 'Plano do site',
      startedAt: Date.parse('2026-09-30T10:00:00.000Z'),
      updatedAt: Date.parse('2026-10-01T10:00:00.000Z'),
      messages: 2,
      excerpt: 'Usuário: faz o plano\ndo site\n\nAssistente: pronto',
    });
    const untitled = parseChatExport(JSON.stringify([{ ...conv, name: '', created_at: undefined, updated_at: undefined }]))[0]!;
    expect(untitled.title).toBe('faz o plano do site');
    expect(untitled.startedAt).toBe(0);
    expect(parseChatExport('[]')).toEqual([]);
  });
  it('bounds the title and the excerpt (the tail is kept)', () => {
    const big = { ...conv, name: 'x'.repeat(500), chat_messages: [{ sender: 'human', text: 'a'.repeat(30_000) }, { sender: 'assistant', text: 'FIM' }] };
    const [c] = parseChatExport(JSON.stringify([big]));
    expect(c!.title).toHaveLength(120);
    expect(c!.excerpt.length).toBeLessThanOrEqual(HANDOFF_EXCERPT_MAX);
    expect(c!.excerpt.endsWith('Assistente: FIM')).toBe(true);
    expect(c!.excerpt.startsWith('[…]\n')).toBe(true);
    expect(chatExcerpt([{ role: 'user', text: 'oi' }])).toBe('Usuário: oi');
  });
  it('a malformed export is invalid_export as a whole (never a partial import)', () => {
    for (const bad of ['{', '{"a":1}', '[1]', JSON.stringify([conv, { uuid: UUID, name: 'x', chat_messages: [{ sender: 'bot', text: 'x' }] }]), JSON.stringify([{ ...conv, chat_messages: [{ sender: 'human' }] }]), JSON.stringify([{ ...conv, uuid: '../x' }])]) {
      expect(() => parseChatExport(bad), bad.slice(0, 40)).toThrow(ChatExportError);
      try {
        parseChatExport(bad);
      } catch (e) {
        expect((e as ChatExportError).code).toBe('invalid_export');
      }
    }
  });
  it('a file over the limit is refused before reading; a malformed export registers nothing', () => {
    const d = tmp();
    const huge = path.join(d, 'conversations.json');
    const fd = fs.openSync(huge, 'w');
    try {
      fs.ftruncateSync(fd, CHAT_EXPORT_FILE_MAX + 1);
    } finally {
      fs.closeSync(fd);
    }
    expect(() => readChatExport(huge)).toThrow('too_large');
    const bad = path.join(d, 'bad.json');
    fs.writeFileSync(bad, '{"not":"an array"}');
    expect(() => readChatExport(bad)).toThrow('invalid_export');
    const ok = path.join(d, 'ok.json');
    fs.writeFileSync(ok, JSON.stringify([conv]));
    expect(readChatExport(ok)).toHaveLength(1);
    expect(() => readChatExport(path.join(d, 'missing.json'))).toThrow('invalid_export');
  });
});
