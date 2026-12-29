import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_LABEL,
  ACCOUNT_LOGIN_COMMAND,
  AccountProvider,
  AccountsState,
  AccountStatus,
  BrainRequest,
  ClientMessage,
  COMPATIBLE_PROTOCOL_VERSIONS,
  EXTERNAL_INDEX_MAX,
  ExternalIndexStatus,
  ExternalSession,
  FirstRunSetRequest,
  FirstRunState,
  PROTOCOL_VERSION,
  RECENT_ACTIVE_MS,
  SESSION_NAME_MAX,
} from '../src/index';

const ok = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) => s.safeParse(v).success;
const UUID = '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d';

describe('Item 0 fase 1 — protocolo aditivo', () => {
  it('stays v8', () => {
    expect(PROTOCOL_VERSION).toBe(9);
    expect(COMPATIBLE_PROTOCOL_VERSIONS).toEqual([5, 6, 7, 8, 9]);
  });

  it('accounts: only a provider, a state and a short version; nothing else can travel', () => {
    expect(AccountProvider.options).toEqual(['claude', 'codex', 'opencode']);
    for (const p of AccountProvider.options) {
      expect(ACCOUNT_LABEL[p].length).toBeGreaterThan(0);
      expect(ACCOUNT_LOGIN_COMMAND[p]).toMatch(/login$/);
    }
    expect(ok(AccountStatus, { provider: 'claude', state: 'logged_in', version: '2.1.310' })).toBe(true);
    expect(ok(AccountStatus, { provider: 'claude', state: 'logged_in', email: 'a@b.c' })).toBe(false);
    expect(ok(AccountStatus, { provider: 'claude', state: 'maybe' })).toBe(false);
    expect(ok(AccountStatus, { provider: 'claude', state: 'unknown', version: 'x'.repeat(41) })).toBe(false);
    expect(ok(AccountsState, { accounts: [], checkedAt: 1 })).toBe(true);
    expect(ok(AccountsState, { accounts: [], checkedAt: 1, token: 't' })).toBe(false);
  });

  it('the six new requests are strict and carry ids/enums only', () => {
    expect(ok(ClientMessage, { type: 'get_accounts', reqId: 'r' })).toBe(true);
    expect(ok(ClientMessage, { type: 'get_accounts', reqId: 'r', refresh: true })).toBe(true);
    expect(ok(ClientMessage, { type: 'open_account_login', reqId: 'r', provider: 'codex' })).toBe(true);
    // never a command, a path or an arbitrary provider
    expect(ok(ClientMessage, { type: 'open_account_login', reqId: 'r', provider: 'codex', command: 'calc' })).toBe(false);
    expect(ok(ClientMessage, { type: 'open_account_login', reqId: 'r', provider: 'powershell' })).toBe(false);
    expect(ok(ClientMessage, { type: 'get_external_index', reqId: 'r' })).toBe(true);
    expect(ok(ClientMessage, { type: 'set_external_index', reqId: 'r', mode: 'all' })).toBe(true);
    expect(ok(ClientMessage, { type: 'set_external_index', reqId: 'r', mode: 'folders', folders: ['C:\\proj'] })).toBe(true);
    expect(ok(ClientMessage, { type: 'set_external_index', reqId: 'r', mode: 'maybe' })).toBe(false);
    expect(ok(ClientMessage, { type: 'set_external_index', reqId: 'r', mode: 'folders', folders: Array.from({ length: 101 }, () => 'C:\\p') })).toBe(false);
    expect(ok(ClientMessage, { type: 'rename_session', reqId: 'r', sessionId: 's1', title: 'E-book' })).toBe(true);
    expect(ok(ClientMessage, { type: 'rename_session', reqId: 'r', sessionId: 's1', title: '' })).toBe(false);
    expect(ok(ClientMessage, { type: 'rename_session', reqId: 'r', sessionId: 's1', title: 'x'.repeat(SESSION_NAME_MAX + 1) })).toBe(false);
    expect(ok(ClientMessage, { type: 'rename_external_session', reqId: 'r', provider: 'claude', externalId: UUID, name: 'Landing page' })).toBe(true);
    expect(ok(ClientMessage, { type: 'rename_external_session', reqId: 'r', provider: 'claude', externalId: UUID, name: '' })).toBe(true);
    expect(ok(ClientMessage, { type: 'rename_external_session', reqId: 'r', provider: 'claude-chat', externalId: UUID, name: 'x' })).toBe(false);
    expect(ok(ClientMessage, { type: 'rename_external_session', reqId: 'r', provider: 'claude', externalId: '--resume', name: 'x' })).toBe(false);
  });

  it('external index status is strict and bounded', () => {
    const s = { mode: 'all', scanning: false, persisted: true, total: 3, byProvider: { claude: 2, codex: 1, opencode: 0 }, folders: [{ cwd: 'C:\\p', count: 3 }], scopeFolders: [] };
    expect(ok(ExternalIndexStatus, s)).toBe(true);
    expect(ok(ExternalIndexStatus, { ...s, file: 'x' })).toBe(false);
    expect(ok(ExternalIndexStatus, { ...s, folders: Array.from({ length: 201 }, () => ({ cwd: 'C:\\p', count: 1 })) })).toBe(false);
    expect(EXTERNAL_INDEX_MAX).toBe(20_000);
    expect(RECENT_ACTIVE_MS).toBe(120_000);
  });

  it('first run: the state and the two actions the renderer may send', () => {
    expect(ok(FirstRunState, { status: 'pending' })).toBe(true);
    expect(ok(FirstRunState, { status: 'whatever' })).toBe(false);
    expect(ok(FirstRunSetRequest, { type: 'first_run_set', action: 'skip' })).toBe(true);
    expect(ok(FirstRunSetRequest, { type: 'first_run_set', action: 'reset' })).toBe(false);
  });

  it('BrainRequest accepts resume_session without a session id and refuses it with one', () => {
    const base = { id: 'a', summary: 's', createdAt: 1, expiresAt: 2, number: 3 };
    expect(ok(BrainRequest, { ...base, action: 'resume_session' })).toBe(true);
    expect(ok(BrainRequest, { ...base, action: 'resume_session', sessionId: 's1' })).toBe(false);
    expect(ok(BrainRequest, { ...base, action: 'spawn_session' })).toBe(true);
    expect(ok(BrainRequest, { ...base, action: 'send_to_session' })).toBe(false);
    expect(ok(BrainRequest, { ...base, action: 'send_to_session', sessionId: 's1' })).toBe(true);
  });

  it('BrainRequest accepts hermes_ask without a session id and refuses it with one', () => {
    const base = { id: 'a', summary: 's', createdAt: 1, expiresAt: 2, number: 3 };
    expect(ok(BrainRequest, { ...base, action: 'hermes_ask' })).toBe(true);
    expect(ok(BrainRequest, { ...base, action: 'hermes_ask', sessionId: 's1' })).toBe(false);
  });

  it('ExternalSession gains alias and recentlyActive (additive)', () => {
    const s = { provider: 'claude', externalId: UUID, title: 't', startedAt: 1, updatedAt: 2, messages: 0, resumable: true };
    expect(ok(ExternalSession, s)).toBe(true);
    expect(ok(ExternalSession, { ...s, alias: 'E-book', recentlyActive: true })).toBe(true);
    expect(ok(ExternalSession, { ...s, alias: 'x'.repeat(SESSION_NAME_MAX + 1) })).toBe(false);
  });
});
