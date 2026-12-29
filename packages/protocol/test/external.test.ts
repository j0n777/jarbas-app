import { describe, expect, it } from 'vitest';
import {
  CHAT_EXPORT_BATCH_MAX,
  ChatConversation,
  ChatExportPickRequest,
  claudeChatUrl,
  ClientMessage,
  COMPATIBLE_PROTOCOL_VERSIONS,
  EXTERNAL_PROVIDER_LABEL,
  ExternalCode,
  ExternalCopyRequest,
  ExternalOpenChatRequest,
  ExternalOrigin,
  ExternalProvider,
  externalResumeCommand,
  ExternalSession,
  ExternalState,
  HANDOFF_EXCERPT_MAX,
  HANDOFF_NOTES_MAX,
  HANDOFF_SUMMARY_MAX,
  HandoffSummary,
  isClaudeChatUrl,
  isValidExternalId,
  PROTOCOL_VERSION,
  SessionInfo,
  TASK_NOTE_MAX,
} from '../src/index';

const ok = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) => s.safeParse(v).success;
const UUID = '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d';

describe('protocol v8 additive (Plan 3S-2)', () => {
  it('stays v8 and keeps speaking to v5–v7 clients', () => {
    expect(PROTOCOL_VERSION).toBe(9);
    expect(COMPATIBLE_PROTOCOL_VERSIONS).toEqual([5, 6, 7, 8, 9]);
  });

  it('providers, labels and the per-provider external id rule', () => {
    expect(ExternalProvider.options).toEqual(['claude', 'codex', 'opencode', 'claude-chat']);
    for (const p of ExternalProvider.options) expect(EXTERNAL_PROVIDER_LABEL[p].length).toBeGreaterThan(0);
    expect(isValidExternalId('claude', UUID)).toBe(true);
    expect(isValidExternalId('codex', UUID.toUpperCase())).toBe(true);
    expect(isValidExternalId('claude', 'ses_abc')).toBe(false);
    expect(isValidExternalId('opencode', 'ses_abc.1-x')).toBe(true);
    expect(isValidExternalId('claude-chat', UUID)).toBe(true);
    expect(isValidExternalId('opencode', '-x')).toBe(false);
    expect(isValidExternalId('opencode', 'a'.repeat(65))).toBe(false);
    expect(isValidExternalId('opencode', 'a/b')).toBe(false);
  });

  it('list_external_sessions / import_session / handoff_summary / register_chat_export are strict and additive', () => {
    expect(ok(ClientMessage, { type: 'list_external_sessions', reqId: 'r' })).toBe(true);
    expect(ok(ClientMessage, { type: 'list_external_sessions', reqId: 'r', provider: 'codex' })).toBe(true);
    expect(ok(ClientMessage, { type: 'list_external_sessions', reqId: 'r', provider: 'cowork' })).toBe(false);
    expect(ok(ClientMessage, { type: 'list_external_sessions', reqId: 'r', path: 'c:\\x' })).toBe(false);
    expect(ok(ClientMessage, { type: 'import_session', reqId: 'r', provider: 'claude', externalId: UUID })).toBe(true);
    expect(ok(ClientMessage, { type: 'import_session', reqId: 'r', provider: 'codex', externalId: UUID, title: 'minha sessão' })).toBe(true);
    // never a path, never a non-resumable provider, never an id that could be read as a flag
    expect(ok(ClientMessage, { type: 'import_session', reqId: 'r', provider: 'claude', externalId: UUID, file: 'c:\\x.jsonl' })).toBe(false);
    expect(ok(ClientMessage, { type: 'import_session', reqId: 'r', provider: 'opencode', externalId: 'ses_1' })).toBe(false);
    expect(ok(ClientMessage, { type: 'import_session', reqId: 'r', provider: 'claude', externalId: '--resume' })).toBe(false);
    expect(ok(ClientMessage, { type: 'import_session', reqId: 'r', provider: 'claude', externalId: '' })).toBe(false);
    expect(ok(ClientMessage, { type: 'handoff_summary', reqId: 'r', provider: 'claude-chat', externalId: UUID })).toBe(true);
    expect(ok(ClientMessage, { type: 'handoff_summary', reqId: 'r', provider: 'claude', externalId: 'a b' })).toBe(false);
    const conv = { externalId: UUID, title: 't', startedAt: 1, updatedAt: 2, messages: 3, excerpt: 'Usuário: oi' };
    expect(ok(ClientMessage, { type: 'register_chat_export', reqId: 'r', replace: true, conversations: [conv] })).toBe(true);
    expect(ok(ClientMessage, { type: 'register_chat_export', reqId: 'r', replace: false, conversations: [] })).toBe(true);
    expect(ok(ClientMessage, { type: 'register_chat_export', reqId: 'r', replace: true, conversations: Array.from({ length: CHAT_EXPORT_BATCH_MAX + 1 }, () => conv) })).toBe(false);
    expect(ok(ClientMessage, { type: 'register_chat_export', reqId: 'r', replace: true, conversations: [{ ...conv, excerpt: 'x'.repeat(HANDOFF_EXCERPT_MAX + 1) }] })).toBe(false);
    expect(ok(ClientMessage, { type: 'register_chat_export', reqId: 'r', replace: true, conversations: [{ ...conv, file: 'c:\\c.json' }] })).toBe(false);
    expect(ok(ChatConversation, { ...conv, title: 'x'.repeat(121) })).toBe(false);
  });

  it('ExternalSession, HandoffSummary and the codes', () => {
    expect(ExternalCode.options).toEqual(['not_found', 'cwd_missing', 'provider_unavailable', 'summary_failed', 'too_large', 'invalid_export', 'busy', 'daemon_unavailable']);
    const s = { provider: 'claude', externalId: UUID, title: 'oi', cwd: 'C:\\p', startedAt: 1, updatedAt: 2, messages: 4, resumable: true };
    expect(ok(ExternalSession, s)).toBe(true);
    expect(ok(ExternalSession, { ...s, cwd: undefined, resumable: false, reason: 'cwd_missing' })).toBe(true);
    expect(ok(ExternalSession, { ...s, file: 'c:\\x' })).toBe(false);
    expect(ok(ExternalSession, { ...s, title: 'x'.repeat(121) })).toBe(false);
    expect(ok(HandoffSummary, { provider: 'codex', externalId: UUID, title: 't', summary: 'Objetivo: x', chars: 10 })).toBe(true);
    expect(ok(HandoffSummary, { provider: 'codex', externalId: UUID, title: 't', summary: 'x'.repeat(HANDOFF_SUMMARY_MAX + 1), chars: 10 })).toBe(false);
  });

  it('create_task accepts up to HANDOFF_NOTES_MAX notes of TASK_NOTE_MAX each (additive)', () => {
    expect(ok(ClientMessage, { type: 'create_task', reqId: 'r', title: 't' })).toBe(true);
    expect(ok(ClientMessage, { type: 'create_task', reqId: 'r', title: 't', notes: ['a', 'b'.repeat(TASK_NOTE_MAX)] })).toBe(true);
    expect(ok(ClientMessage, { type: 'create_task', reqId: 'r', title: 't', notes: [] })).toBe(true);
    expect(ok(ClientMessage, { type: 'create_task', reqId: 'r', title: 't', notes: ['b'.repeat(TASK_NOTE_MAX + 1)] })).toBe(false);
    expect(ok(ClientMessage, { type: 'create_task', reqId: 'r', title: 't', notes: Array.from({ length: HANDOFF_NOTES_MAX + 1 }, () => 'n') })).toBe(false);
    expect(ok(ClientMessage, { type: 'create_task', reqId: 'r', title: 't', notes: [''] })).toBe(false);
  });

  it('renderer ↔ main shapes: chat_export_pick carries nothing; external_state is strict', () => {
    expect(ok(ChatExportPickRequest, { type: 'chat_export_pick' })).toBe(true);
    expect(ok(ChatExportPickRequest, { type: 'chat_export_pick', path: 'c:\\c.json' })).toBe(false);
    expect(ok(ExternalState, { chatExport: { busy: false, conversations: 0 } })).toBe(true);
    expect(ok(ExternalState, { chatExport: { busy: true, conversations: 12, at: 5, error: 'too_large' } })).toBe(true);
    expect(ok(ExternalState, { chatExport: { busy: false, conversations: 0, file: 'x' } })).toBe(false);
    expect(ok(ExternalState, { chatExport: { busy: false, conversations: 0 }, linkRefusedAt: 5 })).toBe(true);
    expect(ok(ExternalState, { chatExport: { busy: false, conversations: 0 }, linkRefusedAt: -1 })).toBe(false);
    expect(ok(ExternalState, { chatExport: { busy: false, conversations: 0 }, linkRefused: 'https://x' })).toBe(false);
  });

  it('the claude.ai link: built only from a UUID, and only the exact https claude.ai/chat/<uuid> passes', () => {
    expect(claudeChatUrl(UUID)).toBe(`https://claude.ai/chat/${UUID}`);
    expect(claudeChatUrl(UUID.toUpperCase())).toBe(`https://claude.ai/chat/${UUID}`);
    expect(claudeChatUrl('conv_1')).toBeUndefined();
    expect(claudeChatUrl(`${UUID}/../x`)).toBeUndefined();
    expect(isClaudeChatUrl(`https://claude.ai/chat/${UUID}`)).toBe(true);
    for (const bad of [
      `http://claude.ai/chat/${UUID}`,
      `https://claude.ai.evil.com/chat/${UUID}`,
      `https://evil.com/chat/${UUID}`,
      `https://claude.ai@evil.com/chat/${UUID}`,
      `https://user@claude.ai/chat/${UUID}`,
      `https://claude.ai:8443/chat/${UUID}`,
      `https://claude.ai/chat/${UUID}?x=1`,
      `https://claude.ai/chat/${UUID}#x`,
      `https://claude.ai/chat/${UUID}/`,
      `https://claude.ai/chat/${UUID.toUpperCase()}`,
      `https://claude.ai/chat/not-a-uuid`,
      `https://claude.ai/project/${UUID}`,
      `javascript:alert(1)//https://claude.ai/chat/${UUID}`,
      ` https://claude.ai/chat/${UUID}`,
      `https://CLAUDE.ai/chat/${UUID}`,
      42,
      undefined,
    ]) expect(isClaudeChatUrl(bad), String(bad)).toBe(false);
  });

  it('the resume command of a claude/codex id (a UUID only)', () => {
    expect(externalResumeCommand('claude', UUID)).toBe(`claude --resume ${UUID}`);
    expect(externalResumeCommand('codex', UUID.toUpperCase())).toBe(`codex resume ${UUID}`);
    expect(externalResumeCommand('claude', '--dangerously-skip-permissions')).toBeUndefined();
    expect(externalResumeCommand('claude', `${UUID} && calc`)).toBeUndefined();
    expect(externalResumeCommand('opencode', UUID)).toBeUndefined();
    expect(externalResumeCommand('claude-chat', UUID)).toBeUndefined();
  });

  it('ExternalSession carries bytes and the claude.ai url (additive, strict)', () => {
    const s = { provider: 'claude-chat', externalId: UUID, title: 'oi', startedAt: 1, updatedAt: 2, messages: 4, resumable: false };
    expect(ok(ExternalSession, { ...s, url: `https://claude.ai/chat/${UUID}` })).toBe(true);
    expect(ok(ExternalSession, { ...s, url: `https://evil.com/chat/${UUID}` })).toBe(false);
    expect(ok(ExternalSession, { ...s, provider: 'claude', bytes: 123_456 })).toBe(true);
    expect(ok(ExternalSession, { ...s, provider: 'claude', bytes: -1 })).toBe(false);
  });

  it('origin: spawn_session / create_task take ids only; SessionInfo keeps the daemon-built origin (additive)', () => {
    const spec = { kind: 'pty', preset: 'claude', projectRoot: 'C:/p', title: 't' };
    expect(ok(ClientMessage, { type: 'spawn_session', reqId: 'r', spec })).toBe(true);
    expect(ok(ClientMessage, { type: 'spawn_session', reqId: 'r', spec, origin: { provider: 'claude-chat', externalId: UUID } })).toBe(true);
    expect(ok(ClientMessage, { type: 'spawn_session', reqId: 'r', spec, origin: { provider: 'claude', externalId: UUID, url: 'https://x' } })).toBe(false);
    expect(ok(ClientMessage, { type: 'spawn_session', reqId: 'r', spec, origin: { provider: 'cowork', externalId: UUID } })).toBe(false);
    expect(ok(ClientMessage, { type: 'create_task', reqId: 'r', title: 't', origin: { provider: 'claude', externalId: UUID } })).toBe(true);
    expect(ok(ClientMessage, { type: 'create_task', reqId: 'r', title: 't', origin: { provider: 'claude', externalId: '-x' } })).toBe(false);
    const origin = { provider: 'claude-chat', externalId: UUID, title: 'Minha conversa', url: `https://claude.ai/chat/${UUID}` };
    expect(ok(ExternalOrigin, origin)).toBe(true);
    expect(ok(ExternalOrigin, { ...origin, url: 'https://evil.com/' })).toBe(false);
    expect(ok(ExternalOrigin, { ...origin, path: 'c:/x' })).toBe(false);
    const info = { ...spec, id: 's1', nodeId: 'n', role: 'worker', status: 'running', createdAt: 1, updatedAt: 2 };
    expect(SessionInfo.parse({ ...info, externalOrigin: origin }).externalOrigin).toEqual(origin);
    expect(SessionInfo.parse(info).externalOrigin).toBeUndefined();
  });

  it('renderer ↔ main: external_copy / external_open_chat carry a UUID and a fixed target only', () => {
    expect(ok(ExternalCopyRequest, { type: 'external_copy', target: 'claude_resume', externalId: UUID })).toBe(true);
    expect(ok(ExternalCopyRequest, { type: 'external_copy', target: 'claude_chat_link', externalId: UUID })).toBe(true);
    expect(ok(ExternalCopyRequest, { type: 'external_copy', target: 'text', externalId: UUID })).toBe(false);
    expect(ok(ExternalCopyRequest, { type: 'external_copy', target: 'claude_resume', externalId: 'conv_1' })).toBe(false);
    expect(ok(ExternalCopyRequest, { type: 'external_copy', target: 'claude_resume', externalId: UUID, text: 'rm -rf' })).toBe(false);
    expect(ok(ExternalOpenChatRequest, { type: 'external_open_chat', externalId: UUID })).toBe(true);
    expect(ok(ExternalOpenChatRequest, { type: 'external_open_chat', externalId: UUID, url: 'https://evil.com' })).toBe(false);
    expect(ok(ExternalOpenChatRequest, { type: 'external_open_chat', externalId: '../x' })).toBe(false);
  });
});
