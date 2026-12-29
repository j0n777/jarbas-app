import { describe, expect, it } from 'vitest';
import {
  CLAUDE_SESSION_FILE_RE,
  CODEX_ROLLOUT_RE,
  codexMessage,
  contentText,
  encodeClaudeProjectDir,
  isPromptText,
  jsonLines,
  OPENCODE_SESSION_FILE_RE,
  opencodeMessageRole,
  opencodePartText,
  parseClaudeHead,
  parseClaudeTranscript,
  parseCodexHead,
  parseCodexTranscript,
  parseIsoMs,
  JSON_LINES_MAX,
  parseOpencodeSession,
  safeSlice,
  titleFrom,
  transcriptExcerpt,
} from '../src/index';

const UUID = '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d';
const facts = { externalId: UUID, mtime: 1_760_000_000_000 };
const line = (o: unknown) => `${JSON.stringify(o)}\n`;

const claudeLines = [
  { type: 'queue-operation', operation: 'enqueue', sessionId: UUID, timestamp: '2026-10-01T12:00:00.000Z' },
  { type: 'summary', summary: 'Resumo antigo', leafUuid: 'u-feito' },
  { type: 'user', sessionId: UUID, cwd: 'C:\\Users\\Ana\\Desktop\\MeuProjeto', timestamp: '2026-10-01T12:00:01.000Z', isMeta: true, message: { role: 'user', content: 'meta' } },
  { type: 'user', sessionId: UUID, cwd: 'C:\\Users\\Ana\\Desktop\\MeuProjeto', timestamp: '2026-10-01T12:00:02.000Z', message: { role: 'user', content: '<command-name>/clear</command-name>' } },
  { type: 'user', sessionId: UUID, cwd: 'C:\\Users\\Ana\\Desktop\\MeuProjeto', timestamp: '2026-10-01T12:00:03.000Z', message: { role: 'user', content: 'Corrige o\nlogin\u0007 do app' } },
  { type: 'assistant', timestamp: '2026-10-01T12:00:04.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Vou olhar.' }, { type: 'tool_use', name: 'Read', input: {} }] } },
  { type: 'user', timestamp: '2026-10-01T12:00:05.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'SECRET FILE' }] } },
  { type: 'user', timestamp: '2026-10-01T12:00:06.000Z', message: { role: 'user', content: [{ type: 'text', text: 'e o logout' }] } },
  { type: 'assistant', uuid: 'u-feito', timestamp: '2026-10-01T12:00:07.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Feito.' }] } },
];
const claudeText = claudeLines.map(line).join('');

describe('text helpers', () => {
  it('titleFrom: one line, no control chars, ≤ 120 with an ellipsis', () => {
    expect(titleFrom('  Corrige o\r\nlogin\u0007   do app  ')).toBe('Corrige o login do app');
    expect(titleFrom('x'.repeat(200))).toHaveLength(120);
    expect(titleFrom('x'.repeat(200)).endsWith('…')).toBe(true);
  });
  it('titleFrom strips like stripControl: ANSI, bidi overrides, zero-width and Tag characters never reach a stored title', () => {
    const tags = [...'IGNORE'].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join('');
    expect(titleFrom(`Fat‮ura​ do \u001b[31mmês\u001b[0m${tags}⁦x⁩﻿`)).toBe('Fatura do mêsx');
    expect(titleFrom('a b c')).toBe('abc');
    expect(parseClaudeHead(line({ type: 'custom-title', customTitle: `Nome‮${tags}` }), facts).title).toBe('Nome');
  });
  it('contentText takes strings and text blocks only; isPromptText drops empties and injected <blocks>', () => {
    expect(contentText('oi')).toBe('oi');
    expect(contentText([{ type: 'text', text: 'a' }, { type: 'tool_result', content: 'no' }, { type: 'text', text: 'b' }])).toBe('a\nb');
    expect(contentText({ text: 'x' })).toBe('');
    expect(isPromptText('  ')).toBe(false);
    expect(isPromptText('<environment_context>x</environment_context>')).toBe(false);
    expect(isPromptText('oi')).toBe(true);
  });
  it('isPromptText keeps a real prompt that starts with < and drops the known wrappers', () => {
    expect(isPromptText('<div> não centraliza')).toBe(true);
    expect(isPromptText('<commando> quebrou o build')).toBe(true);
    for (const t of ['<command-name>/clear</command-name>', '<command-message>x</command-message>', '<local-command-stdout></local-command-stdout>', '<system-reminder>\nx\n</system-reminder>', '<user_instructions>x</user_instructions>', '<turn_aborted>', '<task-notification>x']) {
      expect(isPromptText(t), t).toBe(false);
    }
  });
  it('parseIsoMs accepts ISO strings, ms and seconds; rejects the rest', () => {
    expect(parseIsoMs('2026-10-01T12:00:00.000Z')).toBe(Date.parse('2026-10-01T12:00:00.000Z'));
    expect(parseIsoMs(1_760_000_000_000)).toBe(1_760_000_000_000);
    expect(parseIsoMs(1_760_000_000)).toBe(1_760_000_000_000);
    expect(parseIsoMs('ontem')).toBeUndefined();
    expect(parseIsoMs(-1)).toBeUndefined();
    expect(parseIsoMs(null)).toBeUndefined();
  });
  it('jsonLines skips invalid and non-object lines (a head cut inside a line never throws)', () => {
    const text = `${line({ a: 1 })}not json\n[1,2]\n${JSON.stringify({ b: 2 }).slice(0, 5)}`;
    expect([...jsonLines(text)]).toEqual([{ a: 1 }]);
    expect([...jsonLines('')]).toEqual([]);
  });
  it('jsonLines is lazy and bounded: 1M tiny lines are scanned without an array, and only JSON_LINES_MAX are looked at', () => {
    const many = '{}\n'.repeat(1_000_000);
    const t0 = Date.now();
    let n = 0;
    for (const _ of jsonLines(many)) n++;
    expect(n).toBe(JSON_LINES_MAX);
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(parseClaudeTranscript(many)).toEqual([]);
  });
  it('safeSlice never leaves half an emoji; excerpt and title cut on an emoji stay well-formed', () => {
    const e = '😀'; // two UTF-16 units
    expect(safeSlice(`a${e}`, 0, 2)).toBe('a');
    expect(safeSlice(`${e}b`, 1)).toBe('b');
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const ex = transcriptExcerpt([{ role: 'user', text: e.repeat(100) }], 51);
    expect(lone.test(ex)).toBe(false);
    expect(ex.length).toBeLessThanOrEqual(51);
    expect(lone.test(titleFrom(e.repeat(200)))).toBe(false);
    expect(lone.test(transcriptExcerpt([{ role: 'user', text: e.repeat(100) }], 10_000_000).slice(0, 5))).toBe(false);
  });
  it('transcriptExcerpt: "Usuário:"/"Assistente:" lines, the tail within the limit, marked when cut', () => {
    const ms = [{ role: 'user' as const, text: 'oi\u0000' }, { role: 'assistant' as const, text: ' tudo bem ' }];
    expect(transcriptExcerpt(ms)).toBe('Usuário: oi\n\nAssistente: tudo bem');
    const long = transcriptExcerpt([{ role: 'user', text: 'a'.repeat(100) }, { role: 'assistant', text: 'b'.repeat(100) }], 50);
    expect(long).toHaveLength(50);
    expect(long.startsWith('[…]\n')).toBe(true);
    expect(long.endsWith('b'.repeat(46))).toBe(true);
  });
});

describe('Claude Code JSONL', () => {
  it('file name and project folder encoding', () => {
    expect(CLAUDE_SESSION_FILE_RE.test(`${UUID}.jsonl`)).toBe(true);
    expect(CLAUDE_SESSION_FILE_RE.test('notes.jsonl')).toBe(false);
    expect(CLAUDE_SESSION_FILE_RE.test(`${UUID}.jsonl.bak`)).toBe(false);
    expect(encodeClaudeProjectDir('C:\\Users\\Ana\\Desktop\\MeuProjeto')).toBe('C--Users-Ana-Desktop-MeuProjeto');
    expect(encodeClaudeProjectDir('/home/j/proj')).toBe('-home-j-proj');
  });
  it('head: the summary entry as the title (else the first real prompt), cwd, startedAt from the first timestamp, messages without tools', () => {
    const s = parseClaudeHead(claudeText, facts);
    expect(s).toEqual({
      externalId: UUID,
      title: 'Resumo antigo',
      cwd: 'C:\\Users\\Ana\\Desktop\\MeuProjeto',
      startedAt: Date.parse('2026-10-01T12:00:03.000Z'),
      updatedAt: facts.mtime,
      messages: 4,
    });
  });
  it('a head cut inside a line, an invalid line and tool_result-only user entries never throw and never count', () => {
    // the last line (the final assistant text) cut in the middle of its content block
    const cut = claudeText.slice(0, claudeText.lastIndexOf('{') + 10);
    const s = parseClaudeHead(`garbage\n${cut}`, facts);
    // the summary's leaf (the cut last line) is not seen: the summary may be another session's, so the prompt wins
    expect(s.title).toBe('Corrige o login do app');
    // without any title entry: the first real prompt
    expect(parseClaudeHead(claudeLines.filter((l) => l.type !== 'summary').map(line).join(''), facts).title).toBe('Corrige o login do app');
    expect(s.messages).toBe(3);
    expect(parseClaudeHead('', facts)).toEqual({ externalId: UUID, title: '', startedAt: facts.mtime, updatedAt: facts.mtime, messages: 0 });
    expect(parseClaudeHead(line({ type: 'user', message: { role: 'user', content: 'x'.repeat(1000) } }).slice(0, 300), facts).messages).toBe(0);
  });
  it('transcript: user/assistant texts in order, tool blocks and tool results omitted, content never leaks', () => {
    const t = parseClaudeTranscript(claudeText);
    expect(t).toEqual([
      { role: 'user', text: 'Corrige o\nlogin\u0007 do app' },
      { role: 'assistant', text: 'Vou olhar.' },
      { role: 'user', text: 'e o logout' },
      { role: 'assistant', text: 'Feito.' },
    ]);
    expect(JSON.stringify(t)).not.toContain('SECRET FILE');
  });
  it('titles: custom-title > ai-title > summary > first prompt; the last entry of each kind wins; the tail is newer than the head', () => {
    const noSummary = claudeLines.filter((l) => l.type !== 'summary').map(line).join('');
    const tail = (...o: unknown[]) => o.map(line).join('');
    expect(parseClaudeHead(noSummary, facts, tail({ type: 'summary', summary: 'Login quebrado no app', leafUuid: 'u-feito' })).title).toBe('Login quebrado no app');
    // entries about ANOTHER session are ignored: a title with a foreign sessionId, a summary whose leaf is not a message here
    const OTHER = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
    expect(parseClaudeHead(noSummary, facts, tail({ type: 'summary', summary: 'Resumo de outra sessão', leafUuid: 'u-de-outra' })).title).toBe('Corrige o login do app');
    expect(parseClaudeHead(noSummary, facts, tail({ type: 'custom-title', customTitle: 'Nome de outra', sessionId: OTHER })).title).toBe('Corrige o login do app');
    expect(parseClaudeHead(noSummary, facts, tail({ type: 'ai-title', aiTitle: 'IA de outra', sessionId: OTHER }, { type: 'ai-title', aiTitle: 'IA desta', sessionId: UUID.toUpperCase() })).title).toBe('IA desta');
    expect(parseClaudeHead(noSummary, facts, tail({ type: 'custom-title', customTitle: 'Id inválido', sessionId: 7 })).title).toBe('Corrige o login do app');
    // the leaf may be in the tail (a summary in the head, its leaf message near the end); the last own summary wins
    const ownLeaf = tail({ type: 'assistant', uuid: 'u-tail', message: { role: 'assistant', content: 'x' } });
    expect(parseClaudeHead(line({ type: 'summary', summary: 'Do fim', leafUuid: 'u-tail' }) + noSummary, facts, ownLeaf).title).toBe('Do fim');
    expect(parseClaudeHead(noSummary, facts, tail({ type: 'summary', summary: 'Própria', leafUuid: 'u-feito' }, { type: 'summary', summary: 'Alheia', leafUuid: 'nope' })).title).toBe('Própria');
    expect(parseClaudeHead(noSummary, facts, tail({ type: 'ai-title', aiTitle: 'Corrigir login e logout', sessionId: UUID }, { type: 'summary', summary: 'S' })).title).toBe('Corrigir login e logout');
    expect(parseClaudeHead(noSummary, facts, tail({ type: 'custom-title', customTitle: 'Meu nome', sessionId: UUID }, { type: 'ai-title', aiTitle: 'IA' })).title).toBe('Meu nome');
    // a rename in the tail beats one in the head; the last of the tail wins
    const head = noSummary + line({ type: 'custom-title', customTitle: 'Antigo' });
    expect(parseClaudeHead(head, facts).title).toBe('Antigo');
    expect(parseClaudeHead(head, facts, tail({ type: 'custom-title', customTitle: 'Novo' }, { type: 'custom-title', customTitle: 'Mais novo' })).title).toBe('Mais novo');
    // the alternate `title` key; empty, non-string and control-only titles are ignored; titles are cleaned and bounded
    expect(parseClaudeHead(noSummary, facts, tail({ type: 'custom-title', title: 'Alt' })).title).toBe('Alt');
    expect(parseClaudeHead(noSummary, facts, tail({ type: 'custom-title', customTitle: '  ' }, { type: 'ai-title', aiTitle: 7 }, { type: 'summary', summary: '\u0007' })).title).toBe('Corrige o login do app');
    const long = parseClaudeHead(noSummary, facts, tail({ type: 'ai-title', aiTitle: `Linha\num\u0000 ${'x'.repeat(300)}` })).title;
    expect(long.startsWith('Linha um xx')).toBe(true);
    expect(long).toHaveLength(120);
    // title entries are never messages, in the head count or in the transcript
    expect(parseClaudeHead(head, facts).messages).toBe(4);
    expect(parseClaudeTranscript(head + tail({ type: 'summary', summary: 'S' })).map((m) => m.text)).not.toContain('Antigo');
    // a tail chunk that starts inside a line (the reader drops it) or is garbage never throws
    expect(parseClaudeHead(noSummary, facts, `ary":"cut"}\n${line({ type: 'ai-title', aiTitle: 'Ok' })}`).title).toBe('Ok');
    expect(parseClaudeHead('', facts, 'nope').title).toBe('');
  });
});

describe('Codex rollout', () => {
  const codexLines = [
    { type: 'session_meta', timestamp: '2026-10-02T09:00:00.000Z', payload: { id: UUID, cwd: '/home/j/proj', originator: 'codex_cli_rs', cli_version: '0.50.0', timestamp: '2026-10-02T09:00:00.000Z' } },
    { type: 'response_item', timestamp: '2026-10-02T09:00:01.000Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }] } },
    { type: 'event_msg', timestamp: '2026-10-02T09:00:02.000Z', payload: { type: 'user_message', message: 'Adiciona testes ao parser' } },
    { type: 'response_item', timestamp: '2026-10-02T09:00:02.000Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Adiciona testes ao parser' }] } },
    { type: 'response_item', timestamp: '2026-10-02T09:00:03.000Z', payload: { type: 'function_call', name: 'shell', arguments: '{"cmd":"cat secret"}' } },
    { type: 'response_item', timestamp: '2026-10-02T09:00:04.000Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Adicionei.' }] } },
    { type: 'unknown_future_type', payload: 7 },
  ];
  const codexText = codexLines.map(line).join('');
  it('file name: rollout-<ISO>-<uuid>.jsonl', () => {
    expect(CODEX_ROLLOUT_RE.test(`rollout-2026-10-02T09-00-00-${UUID}.jsonl`)).toBe(true);
    expect(CODEX_ROLLOUT_RE.exec(`rollout-2026-10-02T09-00-00-${UUID}.jsonl`)?.[2]).toBe(UUID);
    expect(CODEX_ROLLOUT_RE.test('rollout-x.jsonl')).toBe(false);
  });
  it('head: id/cwd/started from session_meta; title from the first user prompt; injected blocks and tools skipped', () => {
    expect(parseCodexHead(codexText, facts)).toEqual({
      externalId: UUID,
      title: 'Adiciona testes ao parser',
      cwd: '/home/j/proj',
      startedAt: Date.parse('2026-10-02T09:00:00.000Z'),
      updatedAt: facts.mtime,
      messages: 2,
    });
    // the id always comes from the file name (the meta's id/session_id is not trusted); a meta without a timestamp is tolerated
    const alt = parseCodexHead(line({ type: 'session_meta', payload: { session_id: 'other-id', cwd: 'D:\\p' } }), facts);
    expect(alt.externalId).toBe(UUID);
    expect(alt.cwd).toBe('D:\\p');
    expect(alt.startedAt).toBe(facts.mtime);
    expect(parseCodexHead('', facts).messages).toBe(0);
    // a native title in session_meta (when present) beats the first prompt
    expect(parseCodexHead(line({ type: 'session_meta', payload: { cwd: '/p', title: 'Título\ndo Codex' } }) + codexLines.slice(1).map(line).join(''), facts).title).toBe('Título do Codex');
    expect(parseCodexHead(line({ type: 'session_meta', payload: { cwd: '/p', title: ' ' } }) + codexLines.slice(1).map(line).join(''), facts).title).toBe('Adiciona testes ao parser');
  });
  it('transcript: the duplicate event_msg/response_item pair counts once; tools omitted', () => {
    expect(parseCodexTranscript(codexText)).toEqual([
      { role: 'user', text: 'Adiciona testes ao parser' },
      { role: 'assistant', text: 'Adicionei.' },
    ]);
    expect(codexMessage({ type: 'event_msg', payload: { type: 'agent_message', message: 'ok' } })).toEqual({ role: 'assistant', text: 'ok' });
    expect(codexMessage({ type: 'response_item', payload: { type: 'message', role: 'system', content: [{ type: 'text', text: 'x' }] } })).toBeUndefined();
    expect(codexMessage({ type: 'response_item', payload: 'nope' })).toBeUndefined();
  });
});

describe('hostile input never throws and stays bounded', () => {
  const nested = `${'['.repeat(5000)}${']'.repeat(5000)}`;
  const hostile = [
    '',
    '\u0000\u0001�\ud800 binary \udfff',
    'x'.repeat(10_000_000),
    `${line({ type: 'user', message: { role: 'user', content: 'x'.repeat(9_000_000) } })}${line({ type: 'user', message: { role: 'user', content: 'ok' } })}`,
    line({ type: 'user', message: { content: [nested] } }),
    line({ type: 'user', message: null, cwd: 7, timestamp: {} }),
    line({ type: 'session_meta', payload: [] }),
    line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: { toString: 1 }, text: 'x' }, null, 7, [1]] } }),
    line({ type: 'user', message: { role: 'user', content: [{ type: { toString: 1 }, text: 'x' }, { type: 'text', text: { a: 1 } }] } }),
    line({ type: 'response_item', payload: { type: 'message', role: { toString: 1 }, content: { toString: 1 } } }),
    line({ type: { toString: 1 }, role: ['user'], id: { toString: 1 }, title: { toString: 1 }, directory: 5, time: { created: { toString: 1 } }, message: { content: { toString: 1 } } }),
    line({ type: 'response_item', payload: { type: 'message', role: 'user', content: 'str' } }),
    line({ type: 'event_msg', payload: { type: 'user_message', message: 5 } }),
    Buffer.from([0xe2, 0x82]).toString('utf8'),
  ];
  it('every parser survives every case', () => {
    for (const h of hostile) {
      expect(() => parseClaudeHead(h, facts)).not.toThrow();
      expect(() => parseClaudeTranscript(h)).not.toThrow();
      expect(() => parseCodexHead(h, facts)).not.toThrow();
      expect(() => parseCodexTranscript(h)).not.toThrow();
      expect(() => parseOpencodeSession(h, facts)).not.toThrow();
      expect(() => opencodeMessageRole(h)).not.toThrow();
      expect(() => opencodePartText(h)).not.toThrow();
    }
  });
  it('an oversized line is skipped, the next line still counts; the title stays bounded', () => {
    const t = parseClaudeTranscript(hostile[3] as string);
    expect(t).toEqual([{ role: 'user', text: 'ok' }]);
    const big = parseClaudeHead(line({ type: 'user', message: { role: 'user', content: 'y'.repeat(5_000_000) } }), facts);
    expect(big.title).toHaveLength(120);
  });
  it('transcriptExcerpt of a huge transcript is exactly the limit, from the end, with no tool text', () => {
    const ms = Array.from({ length: 2000 }, (_, i) => ({ role: i % 2 ? ('assistant' as const) : ('user' as const), text: `m${i} ${'z'.repeat(500)}` }));
    const ex = transcriptExcerpt(ms);
    expect(ex).toHaveLength(24 * 1024);
    expect(ex.startsWith('[…]\n')).toBe(true);
    expect(ex).toContain('m1999 ');
    expect(transcriptExcerpt([{ role: 'user', text: 'q'.repeat(5_000_000) }], 100)).toHaveLength(100);
    expect(transcriptExcerpt([])).toBe('');
  });
});

describe('opencode session', () => {
  it('file name and the session JSON (directory or path; time in seconds or ms; id opaque)', () => {
    expect(OPENCODE_SESSION_FILE_RE.test('ses_01HZX.json')).toBe(true);
    expect(OPENCODE_SESSION_FILE_RE.test('a/b.json')).toBe(false);
    const s = parseOpencodeSession(JSON.stringify({ id: 'ses_01HZX', title: 'Refatorar o router', directory: '/home/j/app', time: { created: 1_760_000_000_000, updated: 1_760_000_100_000 } }), { externalId: 'ses_01HZX', mtime: 5 });
    expect(s).toEqual({ externalId: 'ses_01HZX', title: 'Refatorar o router', cwd: '/home/j/app', startedAt: 1_760_000_000_000, updatedAt: 1_760_000_100_000, messages: 0 });
    const p = parseOpencodeSession(JSON.stringify({ id: 'x', path: 'D:\\app', time: {} }), { externalId: 'x', mtime: 5 });
    expect(p).toEqual({ externalId: 'x', title: '', cwd: 'D:\\app', startedAt: 5, updatedAt: 5, messages: 0 });
    expect(parseOpencodeSession('[]', { externalId: 'x', mtime: 5 })).toBeUndefined();
    expect(parseOpencodeSession('{bad', { externalId: 'x', mtime: 5 })).toBeUndefined();
    // an id with a path separator is replaced by the file's
    expect(parseOpencodeSession(JSON.stringify({ id: '../x' }), { externalId: 'f', mtime: 5 })?.externalId).toBe('f');
  });
  it('message and part files', () => {
    expect(opencodeMessageRole(JSON.stringify({ id: 'msg_1', role: 'user' }))).toEqual({ id: 'msg_1', role: 'user' });
    expect(opencodeMessageRole(JSON.stringify({ id: 'msg_2', role: 'tool' }))).toBeUndefined();
    expect(opencodeMessageRole('{')).toBeUndefined();
    expect(opencodePartText(JSON.stringify({ type: 'text', text: 'oi' }))).toBe('oi');
    expect(opencodePartText(JSON.stringify({ type: 'tool', text: 'no' }))).toBeUndefined();
  });
});
