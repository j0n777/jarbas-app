import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { type FakeRepo, SHA_A, SHA_B, fakeGithub, skillMd, world, worldDirs } from './helpers/fake-github';

afterEach(() => {
  for (const d of worldDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const REPO = (): FakeRepo => ({
  refs: { main: SHA_A, 'feature/x': SHA_B },
  trees: {
    [SHA_A]: [
      { path: 'README.md' },
      { path: 'skills/publicar/SKILL.md', size: 80 },
      { path: 'skills/publicar/referencia.md', size: 20 },
      { path: 'skills/resumir/SKILL.md', size: 80 },
      { path: 'skills/link/SKILL.md', mode: '120000' },
      { path: 'sub/modulo', mode: '160000', type: 'commit' },
    ],
    [SHA_B]: [{ path: 'skills/publicar/SKILL.md', size: 80 }],
  },
  files: {
    [`${SHA_A}/skills/publicar/SKILL.md`]: skillMd('publicar', 'Publica a landing'),
    [`${SHA_A}/skills/publicar/referencia.md`]: '# referência\n',
    [`${SHA_A}/skills/resumir/SKILL.md`]: skillMd('resumir', 'Resume um texto'),
    [`${SHA_B}/skills/publicar/SKILL.md`]: skillMd('publicar', 'Publica a landing', 'Passo novo.'),
  },
});

describe('GitHub source: browse, preview, install, manual update', () => {
  it('browse resolves the ref to a commit SHA, lists SKILL.md folders (links and submodules ignored), reads descriptions by SHA; no token, https, fixed hosts', async () => {
    const fake = fakeGithub(REPO());
    const w = world(fake);
    const r = await w.sources.browse(w.github.id);
    expect(r.commitSha).toBe(SHA_A);
    expect(r.items.map((i) => [i.path, i.name, i.description])).toEqual([
      ['skills/publicar/SKILL.md', 'publicar', 'Publica a landing'],
      ['skills/resumir/SKILL.md', 'resumir', 'Resume um texto'],
    ]);
    for (const url of fake.calls) expect(new URL(url).protocol).toBe('https:');
    expect(new Set(fake.calls.map((u) => new URL(u).hostname))).toEqual(new Set(['api.github.com', 'raw.githubusercontent.com']));
    // contents are read by the SHA, never by the ref name
    expect(fake.calls.filter((u) => u.includes('raw.githubusercontent.com')).every((u) => u.includes(`/${SHA_A}/`))).toBe(true);
    expect(w.audits.at(-1)).toEqual({ actor: 'user', action: 'skill_fetch', detail: { source: 'github', files: 2, bytes: 0, ok: true } });
  });

  it('browse filters by the query locally (path and description)', async () => {
    const w = world(fakeGithub(REPO()));
    expect((await w.sources.browse(w.github.id, 'resum')).items.map((i) => i.name)).toEqual(['resumir']);
    expect((await w.sources.browse(w.github.id, 'landing')).items.map((i) => i.name)).toEqual(['publicar']);
  });

  it('a ref with a slash is resolved; the preview carries the whole normalized text, owner/repo@sha12 and nothing is installed', async () => {
    const fake = fakeGithub(REPO());
    const w = world(fake);
    const feature = w.sources.add({ kind: 'github', owner: 'acme', repo: 'skills', ref: 'feature/x' });
    expect((await w.sources.browse(feature.id)).commitSha).toBe(SHA_B);
    const pv = await w.sources.previewFromSource({ sourceId: w.github.id, path: 'skills/publicar/SKILL.md', commitSha: SHA_A });
    expect(pv).toMatchObject({ origem: 'github', kind: 'nova', nome: 'publicar', fonte: { tipo: 'github', rotulo: `acme/skills@${SHA_A.slice(0, 12)}` } });
    expect(pv.skillMdFinal).toContain('Faça o que o usuário pedir.');
    expect(pv.skillMdFinal).toContain('disable-model-invocation: true');
    expect(pv.arquivos.map((a) => a.caminho)).toEqual(['SKILL.md', 'referencia.md']);
    expect(w.service.list()).toEqual([]);
  });

  it('install uses exactly what was previewed: the fake server changes the content afterwards and nothing is fetched again', async () => {
    const repo = REPO();
    const fake = fakeGithub(repo);
    const w = world(fake);
    const pv = await w.sources.previewFromSource({ sourceId: w.github.id, path: 'skills/publicar/SKILL.md', commitSha: SHA_A });
    const before = fake.calls.length;
    repo.files[`${SHA_A}/skills/publicar/SKILL.md`] = skillMd('publicar', 'Publica a landing', 'CONTEÚDO TROCADO.');
    const view = await w.service.approve({ previewId: pv.previewId, contentSha256: pv.contentSha256 });
    expect(view).toMatchObject({ nome: 'publicar', origem: 'github', fonte: { tipo: 'github', rotulo: `acme/skills@${SHA_A.slice(0, 12)}` } });
    expect(w.service.get('publicar').skillMd).toBe(pv.skillMdFinal);
    expect(w.service.get('publicar').skillMd).not.toContain('TROCADO');
    expect(fake.calls.length).toBe(before);
  });

  it('check update: same commit = sem novidade; a new commit shows the diff; a package that normalizes to the same bytes is sem novidade', async () => {
    const repo = REPO();
    const fake = fakeGithub(repo);
    const w = world(fake);
    const pv = await w.sources.previewFromSource({ sourceId: w.github.id, path: 'skills/publicar/SKILL.md', commitSha: SHA_A });
    await w.service.approve({ previewId: pv.previewId, contentSha256: pv.contentSha256 });
    expect(await w.sources.checkUpdate('publicar')).toEqual({ semNovidade: true });
    // main moves to a new commit with new text
    const NEW = 'c'.repeat(40);
    repo.refs.main = NEW;
    repo.trees[NEW] = [{ path: 'skills/publicar/SKILL.md', size: 80 }, { path: 'skills/publicar/referencia.md', size: 20 }];
    repo.files[`${NEW}/skills/publicar/SKILL.md`] = skillMd('publicar', 'Publica a landing', 'Passo novo.');
    repo.files[`${NEW}/skills/publicar/referencia.md`] = '# referência\n';
    const up = (await w.sources.checkUpdate('publicar')) as { kind: string; diff: string; fonte: { rotulo: string } };
    expect(up.kind).toBe('melhoria');
    expect(up.diff).toContain('+Passo novo.');
    expect(up.fonte.rotulo).toBe(`acme/skills@${NEW.slice(0, 12)}`);
    // another commit, identical bytes
    const SAME = 'd'.repeat(40);
    repo.refs.main = SAME;
    repo.trees[SAME] = repo.trees[SHA_A]!;
    for (const k of Object.keys(repo.files)) if (k.startsWith(SHA_A)) repo.files[`${SAME}${k.slice(40)}`] = repo.files[k]!;
    expect(await w.sources.checkUpdate('publicar')).toEqual({ semNovidade: true });
  });

  it('check update is only for a GitHub skill whose source is still on the list', async () => {
    const w = world(fakeGithub(REPO()));
    await expect(w.sources.checkUpdate('nao-existe')).rejects.toThrow('skill desconhecida');
    const pv = await w.sources.previewFromSource({ sourceId: w.github.id, path: 'skills/publicar/SKILL.md', commitSha: SHA_A });
    await w.service.approve({ previewId: pv.previewId, contentSha256: pv.contentSha256 });
    w.sources.remove(w.github.id);
    await expect(w.sources.checkUpdate('publicar')).rejects.toThrow('a fonte desta skill não está mais na lista');
  });

  it('the list starts empty; duplicates and the 11th source are refused; unknown ids are refused', async () => {
    const w = world(undefined);
    w.sources.remove(w.github.id);
    expect(w.sources.list()).toEqual([]);
    w.sources.add({ kind: 'github', owner: 'a', repo: 'b', ref: 'main' });
    expect(() => w.sources.add({ kind: 'github', owner: 'a', repo: 'b', ref: 'main' })).toThrow('essa fonte já está na lista');
    for (let i = 0; i < 9; i++) w.sources.add({ kind: 'github', owner: 'a', repo: `r${i}`, ref: 'main' });
    expect(() => w.sources.add({ kind: 'github', owner: 'a', repo: 'extra', ref: 'main' })).toThrow('no máximo 10 fontes');
    expect(() => w.sources.remove(999)).toThrow('fonte desconhecida');
    await expect(w.sources.browse(999)).rejects.toThrow('fonte desconhecida');
  });

  it('no network happens when listing or adding sources, nor by the service (spy count zero)', () => {
    const w = world(fakeGithub(REPO()));
    w.sources.list();
    w.service.list();
    w.sources.add({ kind: 'hermes' });
    expect(w.fetchSpy).not.toHaveBeenCalled();
  });
});
