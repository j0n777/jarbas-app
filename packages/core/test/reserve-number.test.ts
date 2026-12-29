import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MemoryRepo, type ProposalInput, Store } from '../src/index';

const add = (texto: string): ProposalInput => ({ tipo: 'adicionar', categoria: 'fato', texto });

describe('MemoryRepo.reserveNumber', () => {
  it("draws #N from the proposals' own sequence: never shared, never reused, also after reopening", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-numbers-'));
    try {
      const file = path.join(dir, 'jarbas.db');
      let store = Store.open(file);
      let repo = new MemoryRepo(store);
      expect(repo.reserveNumber()).toBe(1);
      expect(repo.propose({ operations: [add('Usa Windows.')], reason: 'm', conversationId: null }).id).toBe(2);
      expect(repo.reserveNumber()).toBe(3);
      store.close();
      store = Store.open(file);
      repo = new MemoryRepo(store);
      expect(repo.reserveNumber()).toBe(4);
      expect(repo.propose({ operations: [add('Usa Linux.')], reason: 'm', conversationId: null }).id).toBe(5);
      store.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never reuses a number even when the highest proposals are gone', () => {
    const store = Store.open(':memory:');
    const repo = new MemoryRepo(store);
    const p = repo.propose({ operations: [add('Usa Windows.')], reason: 'm', conversationId: null });
    store.db.prepare('DELETE FROM memory_proposals WHERE id = ?').run(p.id);
    expect(repo.reserveNumber()).toBe(p.id + 1);
    expect(repo.reserveNumber()).toBe(p.id + 2);
  });
});
