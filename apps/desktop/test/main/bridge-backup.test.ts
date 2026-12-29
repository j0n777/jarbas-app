import type { SnapshotResult } from '@jarbas/protocol';
import { describe, expect, it, vi } from 'vitest';
import { Bridge, type ClientLike } from '../../src/main/bridge';
import type { MainToRenderer } from '../../src/shared/ipc';

const TOKEN_C = 'c'.repeat(43);
const TOKEN_R = 'r'.repeat(43);
const snapshot: SnapshotResult = { path: 'c:\\d\\backups\\snapshot-0123456789abcdef.sqlite', bytes: 10, sha256: 'a'.repeat(64), userVersion: 9, migrations: 9 };

function setup(answer: (req: { type: string }) => unknown = () => null) {
  const emitted: MainToRenderer[] = [];
  const requests: { type: string }[] = [];
  const onBackup = vi.fn();
  const client: ClientLike = {
    connect: async () => {},
    request: async (req) => {
      requests.push(req as { type: string });
      return answer(req as { type: string });
    },
    close: () => {},
  };
  const bridge = new Bridge({
    emit: (m) => void emitted.push(m),
    createClient: () => client,
    layout: { load: async () => ({ version: 1, zoom: 1, pan: { x: 0, y: 0 }, windows: {} }), save: async () => {} },
    pickFolder: async () => undefined,
    log: () => {},
    onBackup,
  });
  return { bridge, emitted, requests, onBackup };
}

describe('Bridge: backup (Plan 3S-1)', () => {
  it('routes the dialog messages to onBackup and never to the daemon', () => {
    const t = setup();
    t.bridge.handleRenderer({ type: 'backup_run', recordings: true });
    t.bridge.handleRenderer({ type: 'restore_confirm', pendingId: '0123456789abcdef', word: 'restaurar' });
    t.bridge.handleRenderer({ type: 'restore_confirm', pendingId: '0123456789abcdef', word: 'sim' });
    expect(t.onBackup.mock.calls.map((c) => c[0])).toEqual([{ type: 'backup_run', recordings: true }, { type: 'restore_confirm', pendingId: '0123456789abcdef', word: 'restaurar' }]);
    expect(t.requests).toEqual([]);
    // a renderer request named like the daemon messages is refused
    t.bridge.handleRenderer({ type: 'request', id: 'x', req: { type: 'snapshot_db' } });
    expect(t.emitted.at(-1)).toMatchObject({ type: 'response', id: 'x', ok: false, error: 'pedido não permitido' });
  });

  it('snapshotDb / health / auditEvent go through the control client; not connected: sem conexão', async () => {
    const t = setup((req) => (req.type === 'snapshot_db' ? snapshot : req.type === 'health' ? { uptimeMs: 1, activeSessions: 0, lastSeq: 0, protocolVersion: 8, schemaVersion: 9 } : null));
    await expect(t.bridge.snapshotDb()).rejects.toThrow('sem conexão com o Jarbas');
    await t.bridge.attach({ port: 1, controlToken: TOKEN_C, readToken: TOKEN_R, external: false });
    expect(await t.bridge.snapshotDb()).toEqual(snapshot);
    expect((await t.bridge.health()).schemaVersion).toBe(9);
    await t.bridge.auditEvent('backup_created', { bytes: 1, files: 1, recordings: false });
    expect(t.requests.map((r) => r.type)).toEqual(['snapshot_db', 'health', 'audit_event']);
    expect(t.requests[2]).toEqual({ type: 'audit_event', event: 'backup_created', detail: { bytes: 1, files: 1, recordings: false } });
    // the token never reaches the renderer through backup_state either (the same #emit)
    expect(t.bridge.send({ type: 'backup_state', state: { auto: { enabled: true, folder: `D:\\${TOKEN_C}` }, asides: 0 } })).toBe(false);
    expect(t.bridge.send({ type: 'backup_state', state: { auto: { enabled: true, folder: 'D:\\ok' }, asides: 0 } })).toBe(true);
    t.bridge.close();
  });

  it('holdLayoutSaves: the renderer layout saves are dropped while a restore swaps layout.json, saved again after', async () => {
    const saved: unknown[] = [];
    const bridge = new Bridge({
      emit: () => {},
      createClient: () => ({ connect: async () => {}, request: async () => null, close: () => {} }),
      layout: { load: async () => ({ version: 1, zoom: 1, pan: { x: 0, y: 0 }, windows: {} }), save: async (l) => void saved.push(l) },
      pickFolder: async () => undefined,
      log: () => {},
    });
    const layout = (zoom: number) => ({ type: 'layout:save', layout: { version: 1, zoom, pan: { x: 0, y: 0 }, windows: {} } });
    bridge.handleRenderer(layout(1));
    bridge.holdLayoutSaves(true);
    bridge.handleRenderer(layout(2));
    bridge.holdLayoutSaves(false);
    bridge.handleRenderer(layout(3));
    await new Promise((r) => setTimeout(r, 0));
    expect(saved.map((l) => (l as { zoom: number }).zoom)).toEqual([1, 3]);
  });

  it('a malformed snapshot or health answer is an error, never a result', async () => {
    const t = setup((req) => (req.type === 'snapshot_db' ? { path: '/x' } : { nope: 1 }));
    await t.bridge.attach({ port: 1, controlToken: TOKEN_C, readToken: TOKEN_R, external: false });
    await expect(t.bridge.snapshotDb()).rejects.toThrow('resposta de snapshot inválida');
    await expect(t.bridge.health()).rejects.toThrow('resposta de health inválida');
    t.bridge.close();
  });
});
