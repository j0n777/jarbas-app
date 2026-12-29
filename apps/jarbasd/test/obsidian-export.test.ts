import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryRepo, SessionRepo, Store, TaskRepo } from '@jarbas/core';
import { FRAME_HEAD, FRAME_PAD, type SessionInfo, type Task } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { mdText, renderCanvas, renderMemories, renderTaskMarkdown, TASK_FILE, taskFileName } from '../src/obsidian-render';
import { CANVAS_FILE, checkExportFolder, EXPORT_DIR, ExportError, exportObsidian, MANIFEST_FILE, writeConfined } from '../src/obsidian-write';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-obsidian-'));
  dirs.push(d);
  return d;
}
const T0 = new Date(2026, 9, 4, 10, 30).getTime();
const task = (over: Partial<Task> = {}): Task => ({
  id: 7, title: 'Corrigir login', projectRoot: '/p', cwd: '/home/j/p', branch: 'main', status: 'em_andamento', summary: 'falta o teste',
  card: { objetivo: 'login ok', decisoes: '', progresso: 'reproduzido', proximos_passos: '' },
  createdAt: T0, updatedAt: T0, startedAt: T0, doneAt: null, cancelledAt: null, archivedAt: null, lastActivityAt: T0, sessionIds: [], ...over,
});
const session = (id: string): SessionInfo => ({
  id, nodeId: 'local', kind: 'pty', preset: 'shell', projectRoot: '/p', title: `janela ${id}`, role: 'worker', status: 'running', createdAt: 1, updatedAt: 1,
});

/** Whether this machine can create a link of this kind (file symlinks need a privilege on Windows; junctions do not). */
function canLink(type: 'junction' | 'file'): boolean {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-linkprobe-'));
  try {
    const target = path.join(d, type === 'file' ? 'f' : 'd');
    if (type === 'file') fs.writeFileSync(target, 'x');
    else fs.mkdirSync(target);
    fs.symlinkSync(target, path.join(d, 'l'), type);
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
}
const CAN_FILE_LINK = canLink('file');
const CAN_DIR_LINK = canLink('junction');

describe('Obsidian rendering', () => {
  it('a task file: flat frontmatter with the Jarbas marker, title, status, summary, card and dated notes', () => {
    const md = renderTaskMarkdown(task(), [{ id: 1, taskId: 7, ts: T0, author: 'sistema', text: 'tarefa criada pelo Jarbas' }], 'jarbas');
    expect(md).toBe(
      [
        '---',
        'jarbas: true',
        'status: em_andamento',
        'projeto: "jarbas"',
        'branch: "main"',
        'pasta: "/home/j/p"',
        'criada: 2026-10-04',
        'concluida: ""',
        'tags: [jarbas, tarefa]',
        '---',
        '',
        '# Corrigir login',
        '',
        '**Status:** em andamento',
        '',
        'falta o teste',
        '',
        '## Cartão',
        '- **Objetivo:** login ok',
        '- **Progresso:** reproduzido',
        '',
        '## Notas',
        '- 2026-10-04 10:30 · sistema · tarefa criada pelo Jarbas',
        '',
      ].join('\n'),
    );
  });

  it('free text cannot inject HTML, remote images, wiki embeds, code fences or frontmatter keys', () => {
    const md = renderTaskMarkdown(
      task({ title: 'x <img src=http://evil/a.png> ![p](http://evil/?q=segredo) ![[cofre]]', summary: '```dataviewjs <script>alert(1)</script>' }),
      [{ id: 1, taskId: 7, ts: T0, author: 'jarbas', text: '![](http://evil/n)\n---\nstatus: x' }],
      'proj"\nstatus: hackeado',
    );
    expect(md).not.toMatch(/<img|<script|!\[(?!\\)|(?<!\\)`/);
    expect(md).toContain('&lt;img src=http://evil/a.png&gt;');
    expect(md).toContain('!\\[p](http://evil/?q=segredo)');
    expect(md).toContain('!\\[[cofre]]');
    expect(md).toContain('\\`\\`\\`dataviewjs');
    expect(md).toContain('· Jarbas · !\\[](http://evil/n) --- status: x');
    const front = md.split('---\n')[1]!.trim().split('\n');
    expect(front).toHaveLength(8);
    expect(front[0]).toBe('jarbas: true');
    expect(front[2]).toBe('projeto: "proj\\" status: hackeado"');
    expect(md.split('\n').filter((l) => l === '---')).toHaveLength(2);
    expect(mdText('a & b ~~~')).toBe('a &amp; b \\~\\~\\~');
  });

  it('a backslash in the text cannot re-arm a backtick or tilde (no live inline code: Dataview `= …` / `$= …`)', () => {
    /** Backticks/tildes not escaped: preceded by an even run (0, 2, …) of backslashes. */
    const live = (s: string): number => {
      let n = 0;
      for (let i = 0; i < s.length; i++) {
        if (s[i] !== '`' && s[i] !== '~') continue;
        let k = 0;
        while (i - 1 - k >= 0 && s[i - 1 - k] === '\\') k++;
        if (k % 2 === 0) n++;
      }
      return n;
    };
    expect(live('a ` b')).toBe(1);
    expect(live('a \\\\` b')).toBe(1);
    expect(live('a \\` b')).toBe(0);
    for (const text of ['x \\`$= dv.el("img", "")\\` y', '\\\\`= this.file`', '\\\\\\`= x\\\\\\\\`', '\\~\\~\\~dataviewjs', 'fim\\']) {
      const md = renderTaskMarkdown(task({ title: text, summary: text }), [{ id: 1, taskId: 7, ts: T0, author: 'jarbas', text }], null);
      expect(live(md), text).toBe(0);
      expect(live(mdText(text)), text).toBe(0);
    }
    expect(mdText('a\\b')).toBe('a\\\\b');
    expect(mdText('\\![x](http://e/)')).toBe('\\\\!\\[x](http://e/)');
  });

  it('file names: slug without accents, unique by id, never a path, never a reserved name', () => {
    expect(taskFileName({ id: 6, title: 'Ação Rápida!' })).toBe('acao-rapida-t6.md');
    expect(taskFileName({ id: 3, title: '../../etc/passwd' })).toBe('etc-passwd-t3.md');
    expect(taskFileName({ id: 4, title: 'CON' })).toBe('tarefa-t4.md');
    expect(taskFileName({ id: 5, title: '😀😀' })).toBe('tarefa-t5.md');
    expect(taskFileName({ id: 8, title: 'a'.repeat(200) })).toBe(`${'a'.repeat(60)}-t8.md`);
    expect(taskFileName({ id: 9, title: 'mesmo' })).not.toBe(taskFileName({ id: 10, title: 'mesmo' }));
    for (const t of ['..', 'C:\\x', 'a/b', 'lpt1', ' ', 'nome. ', 'x'.repeat(59) + '-y']) expect(taskFileName({ id: Number.MAX_SAFE_INTEGER, title: t })).toMatch(TASK_FILE);
  });

  it('memoria.md lists the active memories by category, escaped, under the Jarbas marker', () => {
    const memories = [
      { id: 1, category: 'fato', text: 'Usa <b>Windows</b>.', status: 'ativa', createdAt: 1, approvedAt: 1, supersededAt: null, supersededBy: null, sourceConversationId: null },
      { id: 2, category: 'preferencia', text: 'Prefere PT-BR.', status: 'ativa', createdAt: 1, approvedAt: 1, supersededAt: null, supersededBy: null, sourceConversationId: null },
      { id: 3, category: 'fato', text: 'velha', status: 'substituida', createdAt: 1, approvedAt: 1, supersededAt: 2, supersededBy: 1, sourceConversationId: null },
    ] as const;
    const head = '---\njarbas: true\n---\n\n# Memórias do Jarbas\n\n';
    expect(renderMemories(memories)).toBe(`${head}## Preferências\n- #2 Prefere PT-BR.\n\n## Fatos\n- #1 Usa &lt;b&gt;Windows&lt;/b&gt;.\n`);
    expect(renderMemories([])).toBe(`${head}(nenhuma memória aprovada)\n`);
  });

  it('Jarbas.canvas (JSON Canvas 1.0): one group per task with windows, colored by status, around its window nodes', () => {
    const windows = [
      { sessionId: 's1', x: 100.6, y: 200, w: 720, h: 420 },
      { sessionId: 's2', x: 900, y: 200, w: 720, h: 420 },
      { sessionId: 's3', x: 0, y: 0, w: 300, h: 300 },
    ];
    const out = renderCanvas({
      tasks: [
        task({ id: 7, title: 'A & B\n~x~ <b>', sessionIds: ['s1', 's2'] }),
        task({ id: 8, sessionIds: ['s3'], archivedAt: 5 }),
        task({ id: 9, sessionIds: [] }),
      ],
      session: (id) => (id === 's1' ? { ...session('s1'), title: 'janela ![x](http://e/) s1' } : undefined),
      windows,
    });
    const canvas = JSON.parse(out) as { nodes: Record<string, unknown>[]; edges: unknown[] };
    expect(canvas.edges).toEqual([]);
    expect(canvas.nodes.map((n) => [n.id, n.type])).toEqual([
      ['tarefa-7', 'group'],
      ['sessao-s1', 'text'],
      ['sessao-s2', 'text'],
    ]);
    const [group, a, b] = canvas.nodes as { x: number; y: number; width: number; height: number; label?: string; color?: string; text?: string }[];
    // A group label is plain text in Obsidian (not rendered as Markdown/HTML): kept literal, one line.
    expect(group).toMatchObject({ label: 'A & B ~x~ <b> · em andamento', color: '4' });
    // The shared frame geometry (the desktop draws the same box), widened to whole pixels.
    expect(group).toMatchObject({ x: Math.floor(100.6 - FRAME_PAD), y: 200 - FRAME_HEAD, height: 420 + FRAME_HEAD + FRAME_PAD });
    expect(group!.x + group!.width).toBe(1620 + FRAME_PAD);
    for (const n of [a!, b!]) {
      expect(Number.isInteger(n.x) && Number.isInteger(n.width)).toBe(true);
      expect(n.x).toBeGreaterThanOrEqual(group!.x);
      expect(n.y).toBeGreaterThanOrEqual(group!.y);
      expect(n.x + n.width).toBeLessThanOrEqual(group!.x + group!.width);
      expect(n.y + n.height).toBeLessThanOrEqual(group!.y + group!.height);
    }
    expect(a!.text).toBe('**janela !\\[x](http://e/) s1**\nshell · running');
    expect(b!.text).toBe('sessão s2');
  });
});

describe('confined writing', () => {
  it('checkExportFolder refuses relative, missing, files, filesystem roots, UNC and the data dir (or above it)', () => {
    const base = tmp();
    const dataParent = tmp();
    const data = path.join(dataParent, 'data');
    fs.mkdirSync(data);
    const file = path.join(base, 'f.txt');
    fs.writeFileSync(file, 'x');
    const refuse = (folder: string) => expect(() => checkExportFolder(folder, [data]), folder).toThrow(ExportError);
    refuse('relativa');
    refuse(path.join(base, 'nao-existe'));
    refuse(file);
    refuse(path.parse(base).root);
    refuse(data);
    refuse(path.join(data, 'sub'));
    refuse(dataParent);
    refuse('\\\\servidor\\share');
    refuse('//servidor/share');
    refuse(`${base}\0`);
    expect(checkExportFolder(path.join(base, '.'), [data])).toBe(base);
  });

  it('writeConfined refuses names outside the allowlist or with separators', () => {
    const dir = tmp();
    const any = () => true;
    expect(() => writeConfined(dir, '../fora.md', 'x', any)).toThrow(ExportError);
    expect(() => writeConfined(dir, 'a\\b.md', 'x', any)).toThrow(ExportError);
    expect(() => writeConfined(dir, 'x.md', 'x', (n) => n === 'y.md')).toThrow(ExportError);
    expect(fs.existsSync(path.join(path.dirname(dir), 'fora.md'))).toBe(false);
  });

  it('writeConfined writes atomically, and an existing file only when the caller recognizes it as its own', () => {
    const dir = tmp();
    const only = (n: string) => n === 'a.md';
    expect(writeConfined(dir, 'a.md', 'um', only)).toBe(true);
    expect(writeConfined(dir, 'a.md', 'dois', only)).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'a.md'), 'utf8')).toBe('um');
    expect(writeConfined(dir, 'a.md', 'tres', only, () => true)).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'a.md'), 'utf8')).toBe('tres');
    expect(fs.readdirSync(dir)).toEqual(['a.md']);
  });

  it.skipIf(!CAN_FILE_LINK)('writeConfined never writes through an existing file link', () => {
    const dir = tmp();
    const outside = path.join(tmp(), 'alvo.md');
    fs.writeFileSync(outside, '---\njarbas: true\n---\noriginal');
    fs.symlinkSync(outside, path.join(dir, 'memoria.md'), 'file');
    expect(() => writeConfined(dir, 'memoria.md', 'novo', (n) => n === 'memoria.md', () => true)).toThrow(ExportError);
    expect(fs.readFileSync(outside, 'utf8')).toBe('---\njarbas: true\n---\noriginal');
  });

  it.skipIf(!CAN_DIR_LINK)('writeConfined refuses a target that is a junction, and a directory that is one', () => {
    const dir = tmp();
    const elsewhere = tmp();
    fs.symlinkSync(elsewhere, path.join(dir, 'memoria.md'), 'junction');
    expect(() => writeConfined(dir, 'memoria.md', 'novo', (n) => n === 'memoria.md', () => true)).toThrow(ExportError);
    const viaLink = path.join(tmp(), 'link');
    fs.symlinkSync(elsewhere, viaLink, 'junction');
    expect(() => writeConfined(viaLink, 'x.md', 'novo', () => true)).toThrow(ExportError);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });
});

describe('exportObsidian', () => {
  function repos() {
    const store = Store.open(':memory:');
    const sessions = new SessionRepo(store);
    sessions.insert(session('s1'));
    const tasks = new TaskRepo(store, { branchOf: () => 'main' });
    const memories = new MemoryRepo(store);
    return { tasks, memories, sessions };
  }
  function options(folder: string, r: ReturnType<typeof repos>) {
    return {
      folder,
      protectedPaths: [path.join(tmp(), 'data')],
      tasks: r.tasks,
      memories: r.memories,
      session: (id: string) => r.sessions.get(id),
      projectName: () => 'jarbas',
      windows: [{ sessionId: 's1', x: 0, y: 0, w: 720, h: 420 }],
    };
  }

  it('writes tarefas/*.md, memoria.md and Jarbas.canvas inside <folder>/Jarbas, atomically, deleting nothing', () => {
    const r = repos();
    r.tasks.create({ title: 'Corrigir login', place: { root: '/p', cwd: '/p' } }, 'jarbas');
    r.tasks.create({ title: 'Corrigir login' }, 'user');
    r.tasks.link(1, 's1', 'user');
    r.memories.add({ category: 'fato', text: 'Usa Windows.' });
    const folder = tmp();
    fs.writeFileSync(path.join(folder, 'minha-nota.md'), 'minha');
    const opts = options(folder, r);
    const root = path.join(folder, EXPORT_DIR);
    expect(exportObsidian(opts)).toEqual({ dir: root, files: 4, skipped: 0, failed: 0 });
    expect(fs.readdirSync(path.join(root, 'tarefas')).sort()).toEqual(['corrigir-login-t1.md', 'corrigir-login-t2.md']);
    expect(fs.readFileSync(path.join(root, 'memoria.md'), 'utf8')).toContain('- #1 Usa Windows.');
    expect(JSON.parse(fs.readFileSync(path.join(root, CANVAS_FILE), 'utf8')).nodes[0]).toMatchObject({ id: 'tarefa-1', type: 'group' });
    expect(JSON.parse(fs.readFileSync(path.join(root, MANIFEST_FILE), 'utf8'))).toEqual({ jarbas: true, files: [CANVAS_FILE] });
    fs.writeFileSync(path.join(root, 'tarefas', 'do-usuario.md'), 'meu');
    r.memories.add({ category: 'fato', text: 'Usa pnpm.' });
    // Its own files (marked) are refreshed on the next export.
    expect(exportObsidian(opts)).toEqual({ dir: root, files: 4, skipped: 0, failed: 0 });
    expect(fs.readFileSync(path.join(root, 'memoria.md'), 'utf8')).toContain('Usa pnpm.');
    expect(fs.readFileSync(path.join(folder, 'minha-nota.md'), 'utf8')).toBe('minha');
    expect(fs.readFileSync(path.join(root, 'tarefas', 'do-usuario.md'), 'utf8')).toBe('meu');
    const leftovers = [...fs.readdirSync(root), ...fs.readdirSync(path.join(root, 'tarefas'))].filter((n) => n.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
  });

  it('exports every task, past the bounded UI list (more than 100 archived and 100 closed)', () => {
    const r = repos();
    for (let i = 0; i < 101; i++) r.tasks.update(r.tasks.create({ title: `fechada ${i}` }, 'user').id, { status: 'concluida' }, 'user');
    for (let i = 0; i < 102; i++) r.tasks.setArchived(r.tasks.create({ title: `arquivada ${i}` }, 'user').id, true);
    const folder = tmp();
    const res = exportObsidian(options(folder, r));
    expect(res).toMatchObject({ files: 101 + 102 + 2, skipped: 0, failed: 0 });
    expect(fs.readdirSync(path.join(folder, EXPORT_DIR, 'tarefas'))).toHaveLength(203);
  });

  it('never overwrites a file it did not write (no marker, or a canvas not in its manifest), and reports it', () => {
    const r = repos();
    r.tasks.create({ title: 'Corrigir login' }, 'user');
    r.tasks.create({ title: 'Outra' }, 'user');
    const folder = tmp();
    const root = path.join(folder, EXPORT_DIR);
    fs.mkdirSync(path.join(root, 'tarefas'), { recursive: true });
    const mine = {
      'memoria.md': '# minhas memórias\njarbas: true\n',
      [CANVAS_FILE]: '{"nodes":[],"edges":[],"jarbas":true}',
      'tarefas/corrigir-login-t1.md': '---\ntitle: x\n---\njarbas: true\n',
    };
    for (const [name, text] of Object.entries(mine)) fs.writeFileSync(path.join(root, name), text);
    expect(exportObsidian(options(folder, r))).toEqual({ dir: root, files: 1, skipped: 3, failed: 0 });
    for (const [name, text] of Object.entries(mine)) expect(fs.readFileSync(path.join(root, name), 'utf8')).toBe(text);
    expect(fs.existsSync(path.join(root, 'tarefas', 'outra-t2.md'))).toBe(true);
    // A manifest it did not write does not make the canvas its own.
    fs.writeFileSync(path.join(root, MANIFEST_FILE), '{"files":["Jarbas.canvas"]}');
    expect(exportObsidian(options(folder, r))).toMatchObject({ files: 1, skipped: 3 });
    expect(fs.readFileSync(path.join(root, CANVAS_FILE), 'utf8')).toBe(mine[CANVAS_FILE]);
    expect(fs.readFileSync(path.join(root, MANIFEST_FILE), 'utf8')).toBe('{"files":["Jarbas.canvas"]}');
  });

  it('a file that cannot be written is counted as failed and the others are still written (a partial export)', () => {
    const r = repos();
    r.tasks.create({ title: 'Corrigir login' }, 'user');
    const folder = tmp();
    const root = path.join(folder, EXPORT_DIR);
    // memoria.md taken by a directory: that one target fails, nothing is written into it
    fs.mkdirSync(path.join(root, 'memoria.md'), { recursive: true });
    expect(exportObsidian(options(folder, r))).toEqual({ dir: root, files: 2, skipped: 0, failed: 1 });
    expect(fs.readdirSync(path.join(root, 'memoria.md'))).toEqual([]);
    expect(fs.existsSync(path.join(root, 'tarefas', 'corrigir-login-t1.md'))).toBe(true);
    expect(fs.existsSync(path.join(root, CANVAS_FILE))).toBe(true);
  });

  it.skipIf(!CAN_DIR_LINK)('refuses when <folder>/Jarbas is a link or junction to another place, writing nothing there', () => {
    const r = repos();
    const folder = tmp();
    const elsewhere = tmp();
    fs.symlinkSync(elsewhere, path.join(folder, EXPORT_DIR), 'junction');
    expect(() => exportObsidian({ ...options(folder, r), projectName: () => null, windows: [] })).toThrow(/link/);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  it.skipIf(!CAN_DIR_LINK)('refuses when <folder>/Jarbas/tarefas is a junction to another place', () => {
    const r = repos();
    r.tasks.create({ title: 'Corrigir login' }, 'user');
    const folder = tmp();
    const elsewhere = tmp();
    fs.mkdirSync(path.join(folder, EXPORT_DIR));
    fs.symlinkSync(elsewhere, path.join(folder, EXPORT_DIR, 'tarefas'), 'junction');
    expect(() => exportObsidian(options(folder, r))).toThrow(/link/);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });
});
