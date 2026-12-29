import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SkillProposalRepo, SkillRepo, SkillSourceRepo, Store } from '@jarbas/core';
import { expect, vi } from 'vitest';
import { SkillService } from '../../src/skill-service';
import { type FetchLike, SkillSources } from '../../src/skill-sources';
import { SkillStore } from '../../src/skill-store';

/** Dirs a test world made: the test file removes them in its afterEach. */
export const worldDirs: string[] = [];
export const SHA_A = 'a'.repeat(40);
export const SHA_B = 'b'.repeat(40);
export const skillMd = (name: string, desc: string, body = 'Faça o que o usuário pedir.', extra = '') => `---\nname: ${name}\ndescription: ${desc}\n${extra}---\n${body}\n`;

export interface FakeRepo {
  /** ref → commit sha */
  refs: Record<string, string>;
  /** sha → tree entries */
  trees: Record<string, { path: string; mode?: string; type?: string; size?: number }[]>;
  /** `${sha}/${path}` → text */
  files: Record<string, string>;
  truncated?: boolean;
}

/** A fake GitHub: answers by URL, counts every call, never touches the network. */
export function fakeGithub(repo: FakeRepo, o: { status?: (url: string) => number | undefined; redirect?: boolean; bigBody?: boolean } = {}) {
  const calls: string[] = [];
  const impl: FetchLike = async (url, init) => {
    calls.push(url);
    expect(init.redirect).toBe('manual');
    expect(init.headers).not.toHaveProperty('Authorization');
    expect(init.headers).not.toHaveProperty('Cookie');
    const forced = o.status?.(url);
    if (o.redirect) return new Response(null, { status: 302, headers: { location: 'https://evil.example/x' } });
    if (forced !== undefined) return new Response('{}', { status: forced, headers: forced === 403 || forced === 429 ? { 'x-ratelimit-reset': '1795430000' } : {} });
    const u = new URL(url);
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    const commit = u.pathname.match(/^\/repos\/[^/]+\/[^/]+\/commits\/(.+)$/);
    if (u.hostname === 'api.github.com' && commit) {
      const sha = repo.refs[decodeURIComponent(commit[1]!)];
      return sha ? json({ sha }) : new Response('{}', { status: 404 });
    }
    const tree = u.pathname.match(/^\/repos\/[^/]+\/[^/]+\/git\/trees\/([0-9a-f]{40})$/);
    if (u.hostname === 'api.github.com' && tree) {
      const t = repo.trees[tree[1]!];
      return t ? json({ truncated: repo.truncated === true, tree: t.map((e) => ({ mode: '100644', type: 'blob', size: 10, ...e })) }) : new Response('{}', { status: 404 });
    }
    if (u.hostname === 'raw.githubusercontent.com') {
      const m = u.pathname.match(/^\/[^/]+\/[^/]+\/([0-9a-f]{40})\/(.+)$/);
      const text = m ? repo.files[`${m[1]}/${m[2]!.split('/').map(decodeURIComponent).join('/')}`] : undefined;
      if (text === undefined) return new Response('', { status: 404 });
      return new Response(o.bigBody ? 'x'.repeat(2 * 1024 * 1024) : text, { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
  return { impl, calls };
}

export function world(fake: ReturnType<typeof fakeGithub> | undefined, o: { hermesHome?: string } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-skill-sources-'));
  worldDirs.push(dataDir);
  const store = Store.open(':memory:');
  const skills = new SkillRepo(store);
  const sourcesRepo = new SkillSourceRepo(store);
  const audits: { actor: string; action: string; detail: Record<string, unknown> }[] = [];
  const audit = (actor: string, action: string, detail: Record<string, unknown>) => void audits.push({ actor, action, detail });
  const service = new SkillService({ store, skills, proposals: new SkillProposalRepo(store), disk: new SkillStore({ dataDir }), audit, broadcast: () => {} });
  const fetchSpy = fake ? vi.fn(fake.impl) : vi.fn<FetchLike>(() => Promise.reject(new Error('rede proibida')));
  const sources = new SkillSources({ sources: sourcesRepo, skills, service, audit, fetch: fetchSpy, ...(o.hermesHome !== undefined ? { hermesHome: () => o.hermesHome! } : {}) });
  const github = sources.add({ kind: 'github', owner: 'acme', repo: 'skills', ref: 'main' });
  return { sources, service, skills, sourcesRepo, audits, fetchSpy, github, dataDir, store };
}

