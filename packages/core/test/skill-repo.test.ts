import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SKILL_PROPOSAL_EXPIRY_MS } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { MIGRATIONS, NewerSchemaError, SkillProposalRepo, SkillRepo, SkillSourceRepo, Store, migrate } from '../src/index';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmpFile = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-skills-'));
  dirs.push(d);
  return path.join(d, 'jarbas.db');
};
const schema = (db: DatabaseSync) =>
  Object.fromEntries(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' ORDER BY name").all() as { name: string }[]).map((t) => [
      t.name,
      (db.prepare(`PRAGMA table_info(${t.name})`).all() as { name: string; type: string; notnull: number; dflt_value: unknown }[]).map((c) => `${c.name}:${c.type}:${c.notnull}:${String(c.dflt_value)}`),
    ]),
  );
const H1 = 'a'.repeat(64);
const H2 = 'b'.repeat(64);

function setup() {
  let t = 1_000_000;
  const store = Store.open(':memory:');
  return {
    store,
    skills: new SkillRepo(store, { now: () => t }),
    sources: new SkillSourceRepo(store, { now: () => t }),
    proposals: new SkillProposalRepo(store, { now: () => t }),
    advance: (ms: number) => void (t += ms),
  };
}
const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
  return 'no error';
};

describe('migration 14 (skills)', () => {
  it('a new database and a version-13 database end at the same schema; version 14 is current', () => {
    const fresh = new DatabaseSync(':memory:');
    migrate(fresh);
    const old = new DatabaseSync(':memory:');
    migrate(old, MIGRATIONS.slice(0, 13));
    old.prepare("INSERT INTO skill_proposals (status, name, description, body, reason, reflection_id, created_at, expires_at) VALUES ('pendente', 'eco', 'd', 'b', 'r', 1, 1, 2)").run();
    migrate(old);
    expect(MIGRATIONS.length).toBe(17);
    expect(schema(old)).toEqual(schema(fresh));
    expect(Object.keys(schema(fresh))).toEqual(expect.arrayContaining(['skills', 'skill_sources', 'skill_versions', 'skill_proposals']));
    // an old proposal reads as a new skill with no base and no approval
    expect(old.prepare('SELECT kind, base_sha, approved_at FROM skill_proposals').get()).toEqual({ kind: 'nova', base_sha: null, approved_at: null });
    expect((old.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(17);
  });

  it('migration 16 rebuilds the skills table: rows are kept, the origin embutida is accepted and an invented one is not', () => {
    const old = new DatabaseSync(':memory:');
    migrate(old, MIGRATIONS.slice(0, 15));
    const ins = "INSERT INTO skills (name, origin, description, version_sha, content_sha, installed_at, updated_at) VALUES (?, ?, 'd', 'aaaaaaaaaaaa', ?, 1, 1)";
    old.prepare(ins).run('eco', 'github', H1);
    migrate(old);
    expect(old.prepare('SELECT name, origin, available, state FROM skills').all()).toEqual([{ name: 'eco', origin: 'github', available: 1, state: 'ok' }]);
    old.prepare(ins).run('monitor', 'embutida', H2);
    expect(() => old.prepare(ins).run('xx', 'inventada', H2)).toThrow();
  });

  it('a database from a newer Jarbas is still refused', () => {
    const file = tmpFile();
    const s = Store.open(file);
    s.db.exec('PRAGMA user_version = 99');
    s.close();
    expect(() => Store.open(file)).toThrow(NewerSchemaError);
  });
});

describe('SkillRepo', () => {
  it('installs, keeps flags and install date on update, and records versions in the same transaction', () => {
    const { skills, advance } = setup();
    const a = skills.install({ name: 'eco', origin: 'proposta', description: 'Ecoa', contentSha: H1 });
    expect(a).toMatchObject({ name: 'eco', origin: 'proposta', versionSha: 'aaaaaaaaaaaa', contentSha: H1, available: true, automatic: false, state: 'ok', sourceKind: null });
    skills.setFlags('eco', { automatic: true, available: false });
    advance(1000);
    const b = skills.install({ name: 'eco', origin: 'github', source: { kind: 'github', id: 3, refSha: 'd'.repeat(40), label: 'acme/skills@dddddddddddd' }, description: 'Ecoa v2', contentSha: H2 });
    expect(b).toMatchObject({ origin: 'github', description: 'Ecoa v2', versionSha: 'bbbbbbbbbbbb', available: false, automatic: true, installedAt: a.installedAt, sourceId: 3, sourceLabel: 'acme/skills@dddddddddddd' });
    expect(b.updatedAt).toBe(a.updatedAt + 1000);
    expect(skills.history('eco').map((v) => v.contentSha)).toEqual([H1]);
    expect(skills.versions('eco').map((v) => v.contentSha)).toEqual([H2, H1]);
  });

  it('reinstalling the same hash does not duplicate the version; history is capped at 5 before the current one', () => {
    const { skills } = setup();
    skills.install({ name: 'eco', origin: 'propria', description: 'd', contentSha: H1 });
    skills.install({ name: 'eco', origin: 'propria', description: 'd', contentSha: H1 });
    expect(skills.versions('eco')).toHaveLength(1);
    for (let i = 0; i < 9; i++) skills.install({ name: 'eco', origin: 'propria', description: 'd', contentSha: String(i).repeat(64) });
    expect(skills.versions('eco')).toHaveLength(6);
    expect(skills.history('eco')).toHaveLength(5);
    expect(skills.history('eco').map((v) => v.contentSha[0])).toEqual(['7', '6', '5', '4', '3']);
  });

  it('an install that fails halfway leaves nothing (one transaction)', () => {
    const { skills, store } = setup();
    skills.install({ name: 'eco', origin: 'propria', description: 'd', contentSha: H1 });
    store.db.exec('DROP TABLE skill_versions');
    expect(() => skills.install({ name: 'eco', origin: 'propria', description: 'novo', contentSha: H2 })).toThrow();
    expect(skills.get('eco')).toMatchObject({ description: 'd', contentSha: H1 });
    expect(store.db.isTransaction).toBe(false);
  });

  it('validates the name and the hash; remove keeps the history; flags and state', () => {
    const { skills } = setup();
    for (const name of ['../x', 'Eco', 'a', 'a b', 'eco/x']) {
      expect(codeOf(() => skills.install({ name, origin: 'propria', description: 'd', contentSha: H1 })), name).toBe('invalid_name');
      expect(codeOf(() => skills.remove(name)), name).toBe('invalid_name');
    }
    expect(codeOf(() => skills.install({ name: 'eco', origin: 'propria', description: 'd', contentSha: 'xyz' }))).toBe('invalid_hash');
    skills.install({ name: 'eco', origin: 'propria', description: 'd', contentSha: H1 });
    expect(codeOf(() => skills.setFlags('nao-existe', { automatic: true }))).toBe('unknown');
    skills.setState('eco', 'alterada_fora');
    expect(skills.get('eco')!.state).toBe('alterada_fora');
    expect(skills.list().map((s) => s.name)).toEqual(['eco']);
    expect(skills.remove('eco')).toBe(true);
    expect(skills.remove('eco')).toBe(false);
    expect(skills.get('eco')).toBeUndefined();
    expect(skills.versions('eco')).toHaveLength(1);
    // the same install after a removal brings it back in the ok state
    expect(skills.install({ name: 'eco', origin: 'restaurada', description: 'd', contentSha: H1 })).toMatchObject({ state: 'ok', origin: 'restaurada' });
  });

  it('the origin column only takes the five known origins', () => {
    const { store } = setup();
    expect(() => store.db.prepare("INSERT INTO skills (name, origin, description, version_sha, content_sha, installed_at, updated_at) VALUES ('x', 'codex', 'd', 'a', 'b', 1, 1)").run()).toThrow();
  });
});

describe('SkillSourceRepo', () => {
  const gh = (n: number) => ({ kind: 'github' as const, owner: `acme${n}`, repo: 'skills', ref: 'main' });

  it('starts empty; adds a github source and the hermes one; a duplicate is refused; the 11th source is refused', () => {
    const { sources } = setup();
    expect(sources.list()).toEqual([]);
    const a = sources.add(gh(1));
    expect(a).toMatchObject({ kind: 'github', owner: 'acme1', repo: 'skills', ref: 'main' });
    expect(codeOf(() => sources.add(gh(1)))).toBe('duplicate');
    expect(sources.add({ ...gh(1), ref: 'v2' }).id).toBeGreaterThan(a.id);
    const h = sources.add({ kind: 'hermes' });
    expect(h).toMatchObject({ kind: 'hermes', owner: null, repo: null, ref: null });
    expect(codeOf(() => sources.add({ kind: 'hermes' }))).toBe('duplicate');
    for (let i = 2; i < 9; i++) sources.add(gh(i));
    expect(sources.list()).toHaveLength(10);
    expect(codeOf(() => sources.add(gh(99)))).toBe('too_many');
    expect(sources.remove(a.id)).toBe(true);
    expect(sources.get(a.id)).toBeUndefined();
    expect(() => sources.add(gh(99))).not.toThrow();
  });

  it('refuses a malformed source (owner with a slash, ref with .., unknown kind, extra field)', () => {
    const { sources } = setup();
    for (const bad of [{ ...gh(1), owner: 'a/b' }, { ...gh(1), ref: '../x' }, { kind: 'gitlab' }, { ...gh(1), token: 'x' }, null, 'x']) {
      expect(codeOf(() => sources.add(bad)), JSON.stringify(bad)).toBe('invalid');
    }
  });
});

describe('SkillProposalRepo (Front 4 additions)', () => {
  const ok = { name: 'publicar-landing', description: 'Publica a landing', body: 'Passo 1.', reason: 'repetiu', reflectionId: 1 };

  it('approve only goes pendente -> aprovada, once, and only inside a transaction', () => {
    const { proposals, store } = setup();
    const p = proposals.create(ok);
    expect(codeOf(() => proposals.approve(p.id, 'user'))).toBe('no_transaction');
    expect(proposals.get(p.id)!.status).toBe('pendente');
    const done = store.transaction(() => proposals.approve(p.id, 'user'));
    expect(done.status).toBe('aprovada');
    expect(store.db.prepare('SELECT approved_at FROM skill_proposals WHERE id = ?').get(p.id)).toEqual({ approved_at: 1_000_000 });
    expect(codeOf(() => store.transaction(() => proposals.approve(p.id, 'user')))).toBe('not_pending');
    expect(proposals.pending()).toEqual([]);
  });

  it('a dismissed, unknown or expired proposal does not approve', () => {
    const { proposals, store, advance } = setup();
    const a = proposals.create(ok);
    proposals.dismiss(a.id);
    expect(codeOf(() => store.transaction(() => proposals.approve(a.id, 'user')))).toBe('not_pending');
    expect(codeOf(() => store.transaction(() => proposals.approve(999, 'user')))).toBe('unknown');
    const b = proposals.create(ok);
    advance(SKILL_PROPOSAL_EXPIRY_MS + 1);
    expect(codeOf(() => store.transaction(() => proposals.approve(b.id, 'user')))).toBe('expired');
    expect(store.db.isTransaction).toBe(false);
  });

  it('setDraft revalidates (control and invisible characters, sizes) and only works while pending', () => {
    const { proposals, advance } = setup();
    const p = proposals.create(ok);
    expect(proposals.setDraft(p.id, { description: 'Nova descrição', body: 'Novo corpo' })).toMatchObject({ description: 'Nova descrição', body: 'Novo corpo' });
    for (const bad of [
      { description: '', body: 'x' },
      { description: 'd', body: '' },
      { description: 'x'.repeat(201), body: 'x' },
      { description: 'd', body: 'x'.repeat(4001) },
      { description: 'a​b', body: 'x' },
      { description: 'd', body: 'um‮dois' },
    ]) {
      expect(codeOf(() => proposals.setDraft(p.id, bad))).toBe('invalid_text');
    }
    expect(proposals.get(p.id)).toMatchObject({ description: 'Nova descrição' });
    proposals.dismiss(p.id);
    expect(codeOf(() => proposals.setDraft(p.id, { description: 'd', body: 'b' }))).toBe('not_pending');
    const q = proposals.create({ ...ok, name: 'outra-skill' });
    advance(SKILL_PROPOSAL_EXPIRY_MS + 1);
    expect(codeOf(() => proposals.setDraft(q.id, { description: 'd', body: 'b' }))).toBe('expired');
  });

  it('kind melhoria needs a base hash: create and setBase both validate it; the base can be pointed back to nova', () => {
    const { proposals, store } = setup();
    expect(proposals.create(ok)).toMatchObject({ kind: 'nova', baseSha: null });
    expect(codeOf(() => proposals.create({ ...ok, name: 'a-b', baseSha: 'curto' }))).toBe('invalid_base');
    const m = proposals.create({ ...ok, name: 'melhora-eco', baseSha: H1 });
    expect(m).toMatchObject({ kind: 'melhoria', baseSha: H1 });
    expect(store.transaction(() => proposals.approve(m.id, 'user'))).toMatchObject({ status: 'aprovada', kind: 'melhoria', baseSha: H1 });
    const n = proposals.create({ ...ok, name: 'terceira' });
    expect(codeOf(() => proposals.setBase(n.id, 'zzz'))).toBe('invalid_base');
    expect(proposals.setBase(n.id, H2)).toMatchObject({ kind: 'melhoria', baseSha: H2 });
    expect(proposals.setBase(n.id, null)).toMatchObject({ kind: 'nova', baseSha: null });
    // a row forced into melhoria without a base is not approvable
    store.db.prepare("UPDATE skill_proposals SET kind = 'melhoria', base_sha = NULL WHERE id = ?").run(n.id);
    expect(codeOf(() => store.transaction(() => proposals.approve(n.id, 'user')))).toBe('invalid_base');
  });
});
