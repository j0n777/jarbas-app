import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, VaultIndexRepo } from '@jarbas/core';
import { VAULT_NOTES_MAX } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { readNote, VaultFsError } from '../src/vault-fs';
import { areaOf, noteTitle, VAULT_STALE_MS, VaultService } from '../src/vault-service';

const dirs: string[] = [];
const stores: Store[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmpBase(): string {
  const root = process.platform === 'win32' && fs.existsSync('E:\\') ? 'E:\\jarbas-test-tmp' : os.tmpdir();
  fs.mkdirSync(root, { recursive: true });
  const d = fs.mkdtempSync(path.join(root, 'vault-idx-'));
  dirs.push(d);
  return d;
}
function canLink(): boolean {
  const d = tmpBase();
  try {
    fs.mkdirSync(path.join(d, 't'));
    fs.symlinkSync(path.join(d, 't'), path.join(d, 'l'), 'junction');
    return true;
  } catch {
    return false;
  }
}
const put = (root: string, rel: string, text: string) => {
  const f = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
};

function setup(opts: { reads?: { n: number }; now?: () => number; read?: typeof readNote } = {}) {
  const base = tmpBase();
  const root = path.join(base, 'vault');
  fs.mkdirSync(root);
  const store = Store.open(':memory:');
  stores.push(store);
  const index = new VaultIndexRepo(store);
  const audit: { action: string; detail: Record<string, unknown> }[] = [];
  const svc = new VaultService({
    store,
    index,
    protectedPaths: [path.join(base, 'data')],
    audit: (_a, action, detail) => audit.push({ action, detail }),
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.read ? { readNote: opts.read } : opts.reads ? { readNote: (...a: Parameters<typeof readNote>) => (opts.reads!.n++, readNote(...a)) } : {}),
  });
  svc.setSettings({ folder: root });
  return { base, root, svc, index, store, audit };
}

describe('areaOf / noteTitle', () => {
  it('maps paths to areas', () => {
    expect(areaOf('Jarbas/wiki/a.md')).toBe('wiki');
    expect(areaOf('jarbas/Outputs/a.md')).toBe('outputs');
    expect(areaOf('Jarbas/JARBAS.md')).toBe('jarbas');
    expect(areaOf('Jarbas/tarefas/x-t1.md')).toBe('tarefas');
    expect(areaOf('Diario/a.md')).toBe('fora');
    expect(areaOf('raiz.md')).toBe('fora');
  });
  it('titles: frontmatter, first heading, file name; one clean line', () => {
    expect(noteTitle('a.md', '---\njarbas: true\ntitulo: "Do front"\n---\n# Outro')).toBe('Do front');
    expect(noteTitle('a.md', '---\nx: 1\n---\n\n## Cabeçalho  \u202e bonito ##\ncorpo')).toBe('Cabeçalho bonito');
    expect(noteTitle('Pasta/minha-nota.md', 'sem titulo')).toBe('minha-nota');
    expect(noteTitle('a.md', `# ${'x'.repeat(500)}`)).toHaveLength(120);
  });
});

describe('VaultService scan', () => {
  it('indexes the notes of the whole vault (default scope), searchable by body and title, with the right areas', async () => {
    const { root, svc, index } = setup();
    put(root, 'Diario/dia.md', '# Dia de chuva\ncafé com leite');
    put(root, 'raiz.md', 'texto da raiz');
    put(root, 'Jarbas/wiki/tema.md', '---\njarbas: true\ntitulo: "Tema"\n---\nconteúdo do tema');
    const r = await svc.scan();
    expect(r).toMatchObject({ notes: 3, read: 3, removed: 0, failed: 0, truncated: false });
    expect(index.search('cafe').map((h) => [h.path, h.area])).toEqual([['Diario/dia.md', 'fora']]);
    expect(index.search('chuva')[0]!.title).toBe('Dia de chuva');
    expect(index.search('tema', { area: 'wiki' }).map((h) => h.path)).toEqual(['Jarbas/wiki/tema.md']);
    expect(svc.status()).toMatchObject({ state: 'ok', notes: 3, truncated: false, scanning: false });
  });

  it('leaves out .obsidian/ and other dot folders, links and junctions, non-md files, big excluded folders and files with a dot name', async () => {
    const { root, base, svc, index } = setup();
    put(root, '.obsidian/conf.md', 'palavra');
    put(root, '.trash/velha.md', 'palavra');
    put(root, 'Diario/.oculta.md', 'palavra');
    put(root, 'texto.txt', 'palavra');
    put(root, 'Privado/seg.md', 'palavra');
    put(root, 'ok.md', 'palavra');
    put(base, 'fora/segredo.md', 'palavra');
    if (canLink()) fs.symlinkSync(path.join(base, 'fora'), path.join(root, 'atalho'), 'junction');
    svc.setSettings({ exclude: ['privado'] });
    await svc.scan();
    expect(index.search('palavra').map((h) => h.path)).toEqual(['ok.md']);
  });

  it('with scope jarbas only Jarbas/ is indexed; widening the scope rebuilds it', async () => {
    const { root, svc, index } = setup();
    put(root, 'Diario/a.md', 'palavra');
    put(root, 'Jarbas/wiki/b.md', 'palavra');
    svc.setSettings({ scope: 'jarbas' });
    await svc.scan();
    expect(index.search('palavra').map((h) => h.path)).toEqual(['Jarbas/wiki/b.md']);
    svc.setSettings({ scope: 'vault' });
    expect(index.count()).toBe(0);
    await svc.scan();
    expect(index.count()).toBe(2);
  });

  it('does not re-read a note that did not change; re-reads a changed one; drops a deleted one', async () => {
    const reads = { n: 0 };
    const { root, svc, index } = setup({ reads });
    put(root, 'a.md', 'primeira versão');
    put(root, 'b.md', 'outra');
    await svc.scan();
    expect(reads.n).toBe(2);
    const again = await svc.scan();
    expect(again.read).toBe(0);
    expect(reads.n).toBe(2);
    put(root, 'a.md', 'segunda versão maior');
    const third = await svc.scan();
    expect(third.read).toBe(1);
    expect(index.search('segunda')).toHaveLength(1);
    expect(index.search('primeira')).toEqual([]);
    fs.rmSync(path.join(root, 'b.md'));
    const fourth = await svc.scan();
    expect(fourth).toMatchObject({ removed: 1, notes: 1 });
    expect(index.search('outra')).toEqual([]);
  });

  it('indexes only the first 64 KB of a note over 256 KB and reports the scan without failing', async () => {
    const { root, svc, index } = setup();
    put(root, 'grande.md', `inicio ${'a '.repeat(150_000)} fimdanota`);
    const r = await svc.scan();
    expect(r).toMatchObject({ notes: 1, failed: 0 });
    expect(index.search('inicio')).toHaveLength(1);
    expect(index.search('fimdanota')).toEqual([]);
  });

  it('caps the index at 5000 notes, flags it, and indexes Jarbas/ first', async () => {
    const { root, svc, index } = setup();
    fs.mkdirSync(path.join(root, 'Zeta'));
    for (let i = 0; i < VAULT_NOTES_MAX + 20; i++) fs.writeFileSync(path.join(root, 'Zeta', `n${String(i).padStart(5, '0')}.md`), 'x');
    put(root, 'Jarbas/wiki/importante.md', 'palavrachave');
    const r = await svc.scan();
    expect(r.truncated).toBe(true);
    expect(r.notes).toBe(VAULT_NOTES_MAX);
    expect(index.search('palavrachave')).toHaveLength(1);
    expect(svc.status().truncated).toBe(true);
  }, 60_000);

  it('a note that cannot be read is counted (never named), is not left stale in the index, and does not stop the scan', async () => {
    const { root, svc, index, audit } = setup({
      read: (v, scope, rel, o) => {
        if (rel === 'ruim.md') throw new VaultFsError('read_failed', 'não foi possível ler a nota');
        return readNote(v, scope, rel, o);
      },
    });
    put(root, 'bom.md', 'palavra');
    put(root, 'ruim.md', 'palavra');
    const r = await svc.scan();
    expect(r).toMatchObject({ notes: 1, failed: 1 });
    expect(index.search('palavra').map((h) => h.path)).toEqual(['bom.md']);
    expect(JSON.stringify(audit)).not.toMatch(/ruim|bom\.md/);
    expect(audit.find((a) => a.action === 'vault_scan')!.detail).toEqual({ notes: 1, failed: 1 });
  });

  it('one scan at a time: two calls share the same run', async () => {
    const reads = { n: 0 };
    const { root, svc } = setup({ reads });
    for (let i = 0; i < 10; i++) put(root, `n${i}.md`, 'x');
    const [a, b] = await Promise.all([svc.scan(), svc.scan()]);
    expect(a).toBe(b);
    expect(reads.n).toBe(10);
  });

  it('ensureFresh scans on first use, then again only after 60 s', async () => {
    let t = 1_000_000;
    const { root, svc, index } = setup({ now: () => t });
    put(root, 'a.md', 'primeira');
    await svc.ensureFresh();
    expect(index.count()).toBe(1);
    put(root, 'b.md', 'segunda');
    t += VAULT_STALE_MS - 1;
    await svc.ensureFresh();
    expect(index.count()).toBe(1);
    t += 2;
    await svc.ensureFresh();
    expect(index.count()).toBe(2);
  });

  it('dropping the table and rescanning reproduces the same results (the index is derived)', async () => {
    const { root, svc, index } = setup();
    put(root, 'a.md', 'alfa beta');
    put(root, 'Diario/b.md', 'beta gama');
    await svc.scan();
    const before = index.search('beta').map((h) => h.path);
    index.clear();
    expect(index.search('beta')).toEqual([]);
    await svc.scan();
    expect(index.search('beta').map((h) => h.path)).toEqual(before);
  });

  it('a vault deleted from the disk: status pasta_ausente, scan does nothing, nothing throws', async () => {
    const { root, svc } = setup();
    put(root, 'a.md', 'x');
    await svc.scan();
    fs.rmSync(root, { recursive: true, force: true });
    expect(svc.status().state).toBe('pasta_ausente');
    expect(svc.vault()).toBeUndefined();
    await expect(svc.scan()).resolves.toMatchObject({ read: 0 });
  });
});

describe('VaultService settings', () => {
  it('defaults to no vault, persists, reloads, and refuses the data dir keeping the previous settings', () => {
    const { base, root, svc, store, audit } = setup();
    expect(svc.settings()).toMatchObject({ folder: path.resolve(root), scope: 'vault', memoriaAuto: 'automatica' });
    expect(svc.status().state).toBe('ok');
    fs.mkdirSync(path.join(base, 'data'));
    expect(() => svc.setSettings({ folder: path.join(base, 'data') })).toThrow();
    expect(svc.settings().folder).toBe(path.resolve(root));
    expect(audit.some((a) => a.action === 'vault_refused' && a.detail.code === 'data_dir')).toBe(true);
    const again = new VaultService({ store, index: new VaultIndexRepo(store), protectedPaths: [path.join(base, 'data')] });
    expect(again.settings().folder).toBe(path.resolve(root));
    expect(JSON.stringify(audit)).not.toContain(root);
  });

  it('a fresh store has no vault and every call is harmless; garbage in kv reads as no vault', async () => {
    const store = Store.open(':memory:');
    stores.push(store);
    const svc = new VaultService({ store, index: new VaultIndexRepo(store), protectedPaths: [] });
    expect(svc.settings().folder).toBeNull();
    expect(svc.vault()).toBeUndefined();
    expect(svc.status().state).toBe('sem_vault');
    await expect(svc.scan()).resolves.toMatchObject({ notes: 0, read: 0 });
    store.db.prepare("INSERT INTO kv (key, value) VALUES ('vault_settings', '{lixo')").run();
    expect(new VaultService({ store, index: new VaultIndexRepo(store), protectedPaths: [] }).settings().folder).toBeNull();
  });

  it('memoriaAuto is on by default and a plain switch: no acknowledgement either way', () => {
    const { svc } = setup();
    expect(svc.settings().memoriaAuto).toBe('automatica');
    expect(svc.setSettings({ memoriaAuto: 'off' }).memoriaAuto).toBe('off');
    expect(svc.setSettings({ memoriaAuto: 'automatica' }).memoriaAuto).toBe('automatica');
  });
});
