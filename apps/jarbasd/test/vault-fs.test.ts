import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VAULT_FOLDER_NOTES_MAX } from '@jarbas/protocol';
import { ExportError } from '../src/obsidian-write';
import { checkRelPath, createNote, frontmatter, openVault, parseFrontmatter, readNote, slug, VaultFsError, vaultLine, vaultMd, vaultTitle, type Vault } from '../src/vault-fs';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmpBase(): string {
  const root = process.platform === 'win32' && fs.existsSync('E:\\') ? 'E:\\jarbas-test-tmp' : os.tmpdir();
  fs.mkdirSync(root, { recursive: true });
  const d = fs.mkdtempSync(path.join(root, 'vault-fs-'));
  dirs.push(d);
  return d;
}
/** A vault with some notes, next to a data dir and an outside folder that must never be reached. */
function setup() {
  const base = tmpBase();
  const root = path.join(base, 'vault');
  fs.mkdirSync(path.join(root, 'Diario'), { recursive: true });
  fs.mkdirSync(path.join(root, '.obsidian'));
  fs.mkdirSync(path.join(base, 'outside'));
  fs.writeFileSync(path.join(base, 'outside', 'segredo.md'), 'FORA DO VAULT');
  fs.writeFileSync(path.join(root, 'Diario', 'dia.md'), '# Dia\ncafé com leite\n');
  fs.writeFileSync(path.join(root, '.obsidian', 'conf.md'), 'x');
  fs.writeFileSync(path.join(root, 'raiz.md'), 'na raiz');
  fs.writeFileSync(path.join(root, 'texto.txt'), 'nao md');
  const vault = openVault(root, [path.join(base, 'data')]);
  return { base, root, vault, outside: path.join(base, 'outside') };
}

function canLink(type: 'junction' | 'file'): boolean {
  const d = tmpBase();
  try {
    const target = path.join(d, type === 'file' ? 'f' : 'd');
    if (type === 'file') fs.writeFileSync(target, 'x');
    else fs.mkdirSync(target);
    fs.symlinkSync(target, path.join(d, 'l'), type);
    return true;
  } catch {
    return false;
  }
}
const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (err) {
    return (err as { code?: string }).code ?? 'sem-codigo';
  }
  return undefined;
};

describe('openVault', () => {
  it('creates Jarbas/ and its four folders; refuses the data dir, a disk root and a missing folder with an ExportError code', () => {
    const { vault, root, base } = setup();
    for (const f of ['raw', 'wiki', 'outputs', 'reflexoes']) expect(fs.statSync(path.join(vault.jarbasDir, f)).isDirectory()).toBe(true);
    expect(vault.root).toBe(path.resolve(root));
    expect(() => openVault(path.join(base, 'data'), [path.join(base, 'data')])).toThrow(ExportError);
    fs.mkdirSync(path.join(base, 'data'));
    expect(code(() => openVault(path.join(base, 'data'), [path.join(base, 'data')]))).toBe('data_dir');
    expect(code(() => openVault(path.parse(base).root, []))).toBe('disk_root');
    expect(code(() => openVault(path.join(base, 'nao-existe'), []))).toBe('missing_folder');
    expect(code(() => openVault('relativo', []))).toBe('invalid_folder');
  });

  it.runIf(canLink('junction'))('refuses a Jarbas/ that is a junction to another place', () => {
    const base = tmpBase();
    const root = path.join(base, 'v');
    fs.mkdirSync(root);
    fs.mkdirSync(path.join(base, 'alvo'));
    fs.symlinkSync(path.join(base, 'alvo'), path.join(root, 'Jarbas'), 'junction');
    expect(() => openVault(root, [])).toThrow(ExportError);
    expect(fs.readdirSync(path.join(base, 'alvo'))).toEqual([]);
  });
});

describe('readNote: confinement', () => {
  it('reads a note anywhere in the vault with scope vault, and only Jarbas/ with scope jarbas', () => {
    const { vault } = setup();
    const r = readNote(vault, 'vault', 'Diario/dia.md');
    expect(r.text).toContain('café com leite');
    expect(r.truncated).toBe(false);
    expect(readNote(vault, 'vault', 'raiz.md').text).toBe('na raiz');
    expect(code(() => readNote(vault, 'jarbas', 'Diario/dia.md'))).toBe('out_of_scope');
    createNote(vault, 'wiki', 'Ideia', 'conteúdo');
    expect(readNote(vault, 'jarbas', `Jarbas/wiki/${fs.readdirSync(path.join(vault.jarbasDir, 'wiki'))[0]}`).text).toBe('conteúdo');
  });

  it.each([
    ['', 'bad_path'],
    ['/abs/nota.md', 'bad_path'],
    ['../outside/segredo.md', 'bad_path'],
    ['Diario/../raiz.md', 'bad_path'],
    ['..\\outside\\segredo.md', 'bad_path'],
    ['Diario\\dia.md', 'bad_path'],
    ['C:\\Windows\\x.md', 'bad_path'],
    ['C:/Windows/x.md', 'bad_path'],
    ['//server/share/x.md', 'bad_path'],
    ['nota.md:stream', 'bad_path'],
    ['nota.md::$DATA', 'bad_path'],
    ['CON.md', 'bad_path'],
    ['nul.md', 'bad_path'],
    ['Diario/COM1.md', 'bad_path'],
    ['Diario/', 'bad_path'],
    ['Diario//dia.md', 'bad_path'],
    ['Diario/dia.md.', 'bad_path'],
    ['Diario/dia.md ', 'bad_path'],
    ['texto.txt', 'bad_path'],
    ['Diario', 'bad_path'],
    ['.md', 'out_of_scope'],
    ['.obsidian/conf.md', 'out_of_scope'],
    ['Diario/.oculta.md', 'out_of_scope'],
    ['a\u0000b.md', 'bad_path'],
    ['a\u202eb.md', 'bad_path'],
    ['x'.repeat(301) + '.md', 'bad_path'],
  ])('refuses %j (%s)', (rel, expected) => {
    const { vault } = setup();
    expect(code(() => readNote(vault, 'vault', rel))).toBe(expected);
  });

  it('refuses a folder on the exclusion list (any case) and reads the rest', () => {
    const { vault } = setup();
    expect(code(() => readNote(vault, 'vault', 'Diario/dia.md', { exclude: ['diario'] }))).toBe('excluded');
    expect(readNote(vault, 'vault', 'raiz.md', { exclude: ['diario'] }).text).toBe('na raiz');
  });

  it('answers not_found for a missing note and not_regular_file for a directory named like a note', () => {
    const { vault, root } = setup();
    expect(code(() => readNote(vault, 'vault', 'Diario/nao-tem.md'))).toBe('not_found');
    fs.mkdirSync(path.join(root, 'pasta.md'));
    expect(code(() => readNote(vault, 'vault', 'pasta.md'))).toBe('not_regular_file');
    expect(code(() => readNote(vault, 'vault', 'raiz.md/x.md'))).toBe('not_regular_file');
  });

  it.runIf(canLink('junction'))('refuses a junction folder inside the vault, even one that points to a real note outside', () => {
    const { vault, root, outside } = setup();
    fs.symlinkSync(outside, path.join(root, 'atalho'), 'junction');
    expect(code(() => readNote(vault, 'vault', 'atalho/segredo.md'))).toBe('link');
  });

  it.runIf(canLink('file'))('refuses a symlink note', () => {
    const { vault, root, outside } = setup();
    fs.symlinkSync(path.join(outside, 'segredo.md'), path.join(root, 'elo.md'), 'file');
    expect(code(() => readNote(vault, 'vault', 'elo.md'))).toBe('link');
  });

  it.runIf(canLink('junction'))('refuses a vault Jarbas/ folder replaced by a junction after it was opened', () => {
    const { vault, outside } = setup();
    fs.rmSync(path.join(vault.jarbasDir, 'wiki'), { recursive: true });
    fs.symlinkSync(outside, path.join(vault.jarbasDir, 'wiki'), 'junction');
    expect(code(() => readNote(vault, 'vault', 'Jarbas/wiki/segredo.md'))).toBe('link');
    expect(code(() => createNote(vault, 'wiki', 'x', 'conteúdo'))).toBeDefined();
    expect(fs.readdirSync(outside)).toEqual(['segredo.md']);
  });

  it('cuts a big note at 256 KB (valid UTF-8, flagged) and strips controls and invisibles', () => {
    const { vault, root } = setup();
    fs.writeFileSync(path.join(root, 'grande.md'), 'é'.repeat(200_000));
    const r = readNote(vault, 'vault', 'grande.md');
    expect(r.truncated).toBe(true);
    expect(Buffer.byteLength(r.text)).toBeLessThanOrEqual(256 * 1024);
    expect(r.text).not.toContain('\ufffd');
    fs.writeFileSync(path.join(root, 'ctl.md'), 'a\u001b[31mb\u202ec\u0000d');
    expect(readNote(vault, 'vault', 'ctl.md').text).toBe('abcd');
  });

  it('reports a note the brain wrote in a tainted turn', () => {
    const { vault, root } = setup();
    fs.writeFileSync(path.join(root, 'c.md'), frontmatter({ origem: 'cerebro-contaminado' }) + 'x');
    fs.writeFileSync(path.join(root, 'l.md'), frontmatter({ origem: 'cerebro' }) + 'x');
    expect(readNote(vault, 'vault', 'c.md').tainted).toBe(true);
    expect(readNote(vault, 'vault', 'l.md').tainted).toBe(false);
  });

  it('checkRelPath returns the segments of a good path', () => {
    expect(checkRelPath('Jarbas/wiki/a.md', 'jarbas')).toEqual(['Jarbas', 'wiki', 'a.md']);
    expect(checkRelPath('jarbas/wiki/a.md', 'jarbas')).toEqual(['jarbas', 'wiki', 'a.md']);
  });
});

describe('readNote: review fixes (hard links, swaps, 8.3 names)', () => {
  it('refuses a note with more than one hard link (a second name may sit outside the vault)', () => {
    const { vault, root, outside } = setup();
    fs.linkSync(path.join(outside, 'segredo.md'), path.join(root, 'Diario', 'hl.md'));
    const err = (() => { try { readNote(vault, 'vault', 'Diario/hl.md'); } catch (e) { return e as VaultFsError; } })();
    expect(err?.code).toBe('link');
    expect(err?.message).not.toContain('FORA');
  });

  it('refuses a file swapped between the lstat and the open (device or inode differ)', () => {
    const { vault, root } = setup();
    fs.writeFileSync(path.join(root, 'troca.md'), 'OUTRO ARQUIVO');
    const got = code(() =>
      readNote(vault, 'vault', 'Diario/dia.md', {
        beforeOpen: (file) => {
          fs.rmSync(file);
          fs.renameSync(path.join(root, 'troca.md'), file);
        },
      }),
    );
    expect(got).toBe('link');
  });

  it('still reads when nothing is swapped (the hook is a no-op)', () => {
    const { vault } = setup();
    expect(readNote(vault, 'vault', 'Diario/dia.md', { beforeOpen: () => undefined }).text).toContain('café');
  });

  it('compares the exclusion list against the segments of the real path too (an 8.3 short name cannot dodge it)', () => {
    const { vault, root } = setup();
    fs.mkdirSync(path.join(root, 'Privado Longo'));
    fs.writeFileSync(path.join(root, 'Privado Longo', 'x.md'), 'SEGREDO');
    const real = fs.realpathSync.native;
    // the OS reports the long name for a path spelled with the short one: simulated here on every platform
    const spy = vi.spyOn(fs.realpathSync, 'native').mockImplementation(((p: fs.PathLike) => (String(p).endsWith('PRIVAD~9' + path.sep + 'x.md') ? real(path.join(root, 'Privado Longo', 'x.md')) : real(p))) as typeof fs.realpathSync.native);
    try {
      // a folder literally named PRIVAD~9 that resolves (as the short name would) to the excluded one
      fs.mkdirSync(path.join(root, 'PRIVAD~9'));
      fs.writeFileSync(path.join(root, 'PRIVAD~9', 'x.md'), 'copia');
      expect(code(() => readNote(vault, 'vault', 'PRIVAD~9/x.md', { exclude: ['Privado Longo'] }))).toBe('excluded');
    } finally {
      spy.mockRestore();
    }
    expect(readNote(vault, 'vault', 'Privado Longo/x.md').text).toBe('SEGREDO');
  });

  it.skipIf(process.platform !== 'win32')('a real 8.3 short name of an excluded folder is refused (when the volume makes short names)', () => {
    const { vault, root } = setup();
    fs.mkdirSync(path.join(root, 'Privado Longo'));
    fs.writeFileSync(path.join(root, 'Privado Longo', 'x.md'), 'SEGREDO');
    const out = spawnSync('cmd', ['/c', 'for', '%I', 'in', `("${path.join(root, 'Privado Longo')}")`, 'do', '@echo', '%~sI'], { encoding: 'utf8' }).stdout.trim();
    if (out === '' || path.basename(out).toLowerCase() === 'privado longo') return; // no short names on this volume
    expect(code(() => readNote(vault, 'vault', `${path.basename(out)}/x.md`, { exclude: ['Privado Longo'] }))).toBe('excluded');
  });
});

describe('createNote', () => {
  const T = new Date(2026, 10, 23, 12).getTime();
  const names = (v: Vault, f: string) => fs.readdirSync(path.join(v.jarbasDir, f)).sort();

  it('creates AAAA-MM-DD slug.md, returns the relative path, and never replaces: collisions become (2), (3)', () => {
    const { vault } = setup();
    const a = createNote(vault, 'outputs', 'Relatório: ação rápida!', 'um', { now: () => T });
    expect(a.rel).toBe('Jarbas/outputs/2026-11-23 relatorio-acao-rapida.md');
    const b = createNote(vault, 'outputs', 'Relatório: ação rápida!', 'dois', { now: () => T });
    const c = createNote(vault, 'outputs', 'Relatório: ação rápida!', 'tres', { now: () => T });
    expect(b.rel).toMatch(/ \(2\)\.md$/);
    expect(c.rel).toMatch(/ \(3\)\.md$/);
    expect(fs.readFileSync(path.join(vault.root, a.rel), 'utf8')).toBe('um');
    expect(names(vault, 'outputs')).toHaveLength(3);
    expect(names(vault, 'outputs').some((n) => n.endsWith('.tmp'))).toBe(false);
  });

  it('never overwrites a note the user already has with that name', () => {
    const { vault } = setup();
    fs.writeFileSync(path.join(vault.jarbasDir, 'wiki', '2026-11-23 minha-nota.md'), 'DO USUARIO');
    const r = createNote(vault, 'wiki', 'Minha nota', 'novo', { now: () => T });
    expect(r.rel).toMatch(/\(2\)\.md$/);
    expect(fs.readFileSync(path.join(vault.jarbasDir, 'wiki', '2026-11-23 minha-nota.md'), 'utf8')).toBe('DO USUARIO');
  });

  it.skipIf(!canLink('junction'))('refuses when the destination folder is swapped for a junction right before the create (and writes nothing outside)', () => {
    const { vault, outside } = setup();
    const dir = path.join(vault.jarbasDir, 'raw');
    const got = code(() =>
      createNote(vault, 'raw', 'Troca', 'x', {
        now: () => T,
        beforeLink: () => {
          fs.rmSync(dir, { recursive: true, force: true });
          fs.symlinkSync(outside, dir, 'junction');
        },
      }),
    );
    expect(got).toBe('write_failed');
    expect(fs.readdirSync(outside)).toEqual(['segredo.md']);
  });

  it('survives a file appearing between the choice of the name and the link (the loser moves to the next name)', () => {
    const { vault } = setup();
    const r = createNote(vault, 'raw', 'Corrida', 'meu', { now: () => T, beforeLink: (target) => fs.writeFileSync(target, 'DO OUTRO') });
    expect(r.rel).toMatch(/\(2\)\.md$/);
    expect(fs.readFileSync(path.join(vault.jarbasDir, 'raw', '2026-11-23 corrida.md'), 'utf8')).toBe('DO OUTRO');
    expect(fs.readFileSync(path.join(vault.root, r.rel), 'utf8')).toBe('meu');
  });

  it('gives up after 50 names (too_many) without touching them', () => {
    const { vault } = setup();
    for (let i = 0; i < 50; i++) createNote(vault, 'raw', 'x', `n${i}`, { now: () => T });
    expect(code(() => createNote(vault, 'raw', 'x', 'extra', { now: () => T }))).toBe('too_many');
  });

  it('slug: ASCII, at most 60, never a reserved name or empty', () => {
    expect(slug('Ação & Reação — 100%')).toBe('acao-reacao-100');
    expect(slug('x'.repeat(100))).toHaveLength(60);
    expect(slug('CON')).toBe('nota');
    expect(slug('///')).toBe('nota');
    expect(slug('../../etc/passwd')).toBe('etc-passwd');
  });

  it('refuses a folder outside the four, empty content, content over 50 KB, and a folder with 2000 notes', () => {
    const { vault } = setup();
    expect(code(() => createNote(vault, '../x' as never, 't', 'c'))).toBe('bad_path');
    expect(code(() => createNote(vault, 'tarefas' as never, 't', 'c'))).toBe('bad_path');
    expect(code(() => createNote(vault, 'wiki', 't', '   '))).toBe('empty');
    expect(code(() => createNote(vault, 'wiki', 't', 'x'.repeat(50 * 1024 + 1)))).toBe('too_big');
    expect(createNote(vault, 'wiki', 't', 'x'.repeat(50 * 1024)).rel).toContain('wiki/');
    const dir = path.join(vault.jarbasDir, 'raw');
    for (let i = 0; i < VAULT_FOLDER_NOTES_MAX; i++) fs.writeFileSync(path.join(dir, `n${i}.md`), '');
    expect(code(() => createNote(vault, 'raw', 't', 'c'))).toBe('too_many');
  });

  it('redacts secrets before writing', () => {
    const { vault } = setup();
    const key = `sk-${'a1B2c3D4e5F6g7H8i9J0'}kLmN`;
    const r = createNote(vault, 'outputs', 'chave', `usei a chave ${key} e depois ghp_${'x'.repeat(30)}`);
    const text = fs.readFileSync(path.join(vault.root, r.rel), 'utf8');
    expect(text).not.toContain(key);
    expect(text).not.toContain('ghp_');
    expect(text).toContain('[REDACTED]');
  });

  it('writes only inside Jarbas/: the vault tree changes only by new files under Jarbas/<folder>/', () => {
    const { vault, root } = setup();
    const snap = (d: string): string[] => (fs.readdirSync(d, { recursive: true }) as string[]).map((x) => x.replace(/\\/g, '/')).sort();
    const before = snap(root);
    createNote(vault, 'wiki', 'a', 'x');
    createNote(vault, 'reflexoes', 'b', 'y');
    const added = snap(root).filter((x) => !before.includes(x));
    expect(added).toHaveLength(2);
    for (const a of added) expect(a).toMatch(/^Jarbas\/(wiki|reflexoes)\//);
  });
});

describe('vaultMd / vaultLine / frontmatter', () => {
  it('disarms embeds, HTML, Templater, executable fences and Dataview inline queries', () => {
    const out = vaultMd(['![[outra]]', '![](http://evil.test/x.png)', '<script>alert(1)</script>', '<% tp.system.prompt() %>', '```dataviewjs\ndv.x()\n```', '~~~dataview\nLIST\n~~~', '```js-engine\n1\n```', '`= this.file.name` e `$= 1+1`', '<img src=x>'].join('\n'));
    expect(out).not.toMatch(/!\[/);
    expect(out).not.toMatch(/<(script|img|%)/i);
    expect(out).not.toMatch(/`{3,}\s*(dataview|dataviewjs|js-engine)/i);
    expect(out).not.toMatch(/~{3,}\s*dataview/i);
    expect(out).not.toMatch(/`\s*\$?=/);
    expect(out).toContain('&lt;script>');
    expect(out).toContain('&lt;% tp.system.prompt() %>');
    expect(out).toContain('```text dataviewjs');
  });

  it('fences: only plain languages keep their label; any other becomes text (the original kept after it)', () => {
    for (const ok of ['text', 'txt', 'md', 'markdown', 'json', 'yaml', 'yml', 'toml', 'csv', 'js', 'javascript', 'ts', 'typescript', 'python', 'py', 'bash', 'sh', 'powershell', 'ps1', 'sql', 'html', 'css', 'diff', 'JSON']) {
      expect(vaultMd(`\`\`\`${ok}\nx\n\`\`\``), ok).toBe(`\`\`\`${ok}\nx\n\`\`\``);
    }
    for (const bad of ['dataview', 'dataviewjs', 'js-engine', 'tasks', 'query', 'button', 'meta-bind', 'templater', 'excalidraw', 'tp', 'dv']) {
      expect(vaultMd(`\`\`\`${bad}\nx\n\`\`\``), bad).toBe(`\`\`\`text ${bad}\nx\n\`\`\``);
      expect(vaultMd(`~~~${bad}\nx\n~~~`), bad).toBe(`~~~text ${bad}\nx\n~~~`);
      expect(vaultMd(`\`\`\` ${bad}\nx`), bad).toBe(`\`\`\`text ${bad}\nx`);
    }
  });

  it('keeps ordinary code: plain fences, inline code, comparisons and ampersands', () => {
    const src = 'Use `npm test` e:\n```ts\nconst a = b < c && d > e;\n```\n`x = 1`';
    expect(vaultMd(src)).toBe(src);
  });

  it('removes controls and invisibles; entity-like text stays literal (apply it once, never twice)', () => {
    expect(vaultMd('a\u202eb\u200bc\u001b[0m')).toBe('abc');
    expect(vaultMd('<b>x</b> ![[y]] &lt;')).toBe('&lt;b>x&lt;/b> !\\[[y]] &amp;lt;');
  });

  it('vaultLine makes one line with no link, wikilink, embed or HTML', () => {
    const out = vaultLine('[[Nota]] ![](http://x) [a](http://b) <img src=x>\n\u202e\tfim');
    expect(out).not.toMatch(/\n/);
    expect(out).not.toMatch(/\[\[|(^|[^\\])\[|<img|!\[/);
    expect(out.endsWith('fim')).toBe(true);
  });

  it('vaultTitle: one readable line with no HTML, link, wikilink or embed characters', () => {
    expect(vaultTitle('Relatório [[Alvo]] ![](http://x) <img src=x>\n‮fim')).toBe('Relatório ((Alvo)) ()(http://x) ‹img src=x› fim');
    expect(vaultTitle('![[x]]')).toBe('((x))');
    expect(vaultTitle('  simples   assim ')).toBe('simples assim');
  });

  it('is linear on adversarial input', () => {
    const t = Date.now();
    vaultMd(`${'`'.repeat(50_000)}${'<'.repeat(50_000)}${'&'.repeat(50_000)}${'!['.repeat(20_000)}${'~'.repeat(50_000)}`);
    expect(Date.now() - t).toBeLessThan(2000);
  });

  it('frontmatter: marker first, scalars JSON-quoted, one line each, bad keys refused', () => {
    const f = frontmatter({ titulo: 'a"b\n---\njarbas: false', criada: '2026-11-23', tags: ['x', 'y z'], flag: true, vazio: undefined });
    expect(f.split('\n')[0]).toBe('---');
    expect(f.split('\n')[1]).toBe('jarbas: true');
    expect(f.match(/^---$/gm)).toHaveLength(2);
    expect(f).toContain('tags: ["x", "y z"]');
    expect(f).toContain('flag: true');
    expect(f).not.toContain('vazio');
    expect(code(() => frontmatter({ 'x: y': 'a' }))).toBe('bad_path');
    expect(code(() => frontmatter({ jarbas: 'false' }))).toBe('bad_path');
  });

  it('parseFrontmatter reads titulo, resumo, jarbas, origem; tolerant of junk', () => {
    const f = frontmatter({ titulo: 'T "x"', resumo: 'R', origem: 'cerebro' }) + 'corpo';
    expect(parseFrontmatter(f)).toEqual({ jarbas: true, titulo: 'T "x"', resumo: 'R', origem: 'cerebro' });
    expect(parseFrontmatter('sem frontmatter')).toEqual({});
    expect(parseFrontmatter('---\ntitulo: sem aspas\nlixo\n---\n')).toEqual({ titulo: 'sem aspas' });
    expect(parseFrontmatter('---\ntitulo: "quebrado\n')).toEqual({ titulo: 'quebrado' });
    expect(parseFrontmatter('')).toEqual({});
  });
});

describe('VaultFsError', () => {
  it('never echoes the path in its message', () => {
    const { vault } = setup();
    try {
      readNote(vault, 'vault', 'Diario/segredo-do-jonata.md');
    } catch (err) {
      expect(err).toBeInstanceOf(VaultFsError);
      expect((err as Error).message).not.toContain('segredo-do-jonata');
    }
  });
});
