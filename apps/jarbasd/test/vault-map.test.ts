import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, VaultIndexRepo } from '@jarbas/core';
import { VAULT_MAP_MAX } from '@jarbas/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAP_BEGIN, MAP_END, MAP_FILE, relativeDay, renderAutoBlock, updateMap } from '../src/vault-map';
import { openVault } from '../src/vault-fs';
import { VaultService } from '../src/vault-service';

const dirs: string[] = [];
const stores: Store[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmpBase(): string {
  const root = process.platform === 'win32' && fs.existsSync('E:\\') ? 'E:\\jarbas-test-tmp' : os.tmpdir();
  fs.mkdirSync(root, { recursive: true });
  const d = fs.mkdtempSync(path.join(root, 'vault-map-'));
  dirs.push(d);
  return d;
}
const put = (root: string, rel: string, text: string) => {
  const f = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
};
const NOW = new Date(2026, 10, 23, 12).getTime();
const DAY = 86_400_000;

function setup(opts: { scope?: 'jarbas' | 'vault'; debounce?: number } = {}) {
  const base = tmpBase();
  const root = path.join(base, 'vault');
  fs.mkdirSync(root);
  const store = Store.open(':memory:');
  stores.push(store);
  const index = new VaultIndexRepo(store);
  const audits: { action: string; detail: Record<string, unknown> }[] = [];
  const svc = new VaultService({ store, index, protectedPaths: [path.join(base, 'data')], now: () => NOW, audit: (_a, action, detail) => audits.push({ action, detail }), ...(opts.debounce !== undefined ? { mapDebounceMs: opts.debounce } : {}) });
  svc.setSettings({ folder: root, ...(opts.scope ? { scope: opts.scope } : {}) });
  const mapFile = path.join(root, 'Jarbas', MAP_FILE);
  return { base, root, store, index, svc, audits, mapFile };
}
const note = (path: string, over: Partial<Parameters<VaultIndexRepo['upsert']>[0]> = {}) => ({ path, title: path, mtime: NOW - DAY, size: 10, tainted: false, area: 'wiki', body: 'texto', ...over });

describe('renderAutoBlock', () => {
  it('lists how to use the tools, the counts per folder, the topics with one line each and the recent notes; relative dates', () => {
    const { index } = setup();
    index.upsert(note('Jarbas/wiki/b.md', { title: 'Beta', body: '---\njarbas: true\nresumo: "Resumo do beta."\n---\ncorpo' }));
    index.upsert(note('Jarbas/wiki/a.md', { title: 'Alfa', body: '# Alfa\n\nPrimeira frase do alfa. Segunda frase.' }));
    index.upsert(note('Jarbas/outputs/r.md', { title: 'Relatório', area: 'outputs', mtime: NOW }));
    index.upsert(note('Jarbas/reflexoes/x.md', { title: 'Reflexão', area: 'reflexoes', mtime: NOW - 3 * DAY }));
    index.upsert(note('Diario/d.md', { title: 'Dia secreto', area: 'fora' }));
    const out = renderAutoBlock(index, { scope: 'vault' }, NOW, VAULT_MAP_MAX);
    expect(out.startsWith(MAP_BEGIN)).toBe(true);
    expect(out.endsWith(MAP_END)).toBe(true);
    expect(out).toContain('buscar_nota');
    expect(out).toContain('ler_nota');
    expect(out).toContain('wiki 2');
    expect(out).toContain('outputs 1');
    expect(out).toContain('- Alfa — Primeira frase do alfa.');
    expect(out).toContain('- Beta — Resumo do beta.');
    expect(out.indexOf('- Alfa')).toBeLessThan(out.indexOf('- Beta'));
    expect(out).toContain('- Relatório (outputs, hoje)');
    expect(out).toContain('- Reflexão (reflexoes, há 3 dias)');
    expect(out).toContain('Diario 1');
    expect(out).not.toContain('Dia secreto');
  });

  it('with the Jarbas-only scope nothing outside Jarbas/ appears: no folder names, no counts', () => {
    const { index } = setup();
    index.upsert(note('Diario/d.md', { title: 'Dia secreto', area: 'fora' }));
    index.upsert(note('Jarbas/wiki/a.md', { title: 'Alfa' }));
    const out = renderAutoBlock(index, { scope: 'jarbas' }, NOW, VAULT_MAP_MAX);
    expect(out).not.toContain('Diario');
    expect(out).not.toContain('Fora de Jarbas');
    expect(out).not.toContain('secreto');
  });

  it('is deterministic: the same index, settings and day give the same text', () => {
    const { index } = setup();
    for (let i = 0; i < 30; i++) index.upsert(note(`Jarbas/wiki/n${i}.md`, { title: `Nota ${i}` }));
    const a = renderAutoBlock(index, { scope: 'vault' }, NOW, VAULT_MAP_MAX);
    expect(renderAutoBlock(index, { scope: 'vault' }, NOW + 3_600_000, VAULT_MAP_MAX)).toBe(a);
    expect(renderAutoBlock(index, { scope: 'vault' }, NOW, VAULT_MAP_MAX)).toBe(a);
    expect(relativeDay(NOW, NOW - 40_000)).toBe('hoje');
    expect(relativeDay(NOW, NOW - DAY)).toBe('ontem');
    expect(relativeDay(NOW, NOW - 5 * DAY)).toBe('há 5 dias');
  });

  it('never passes 6000 characters with 500 notes and huge titles (and at most 40 topics, 10 recent)', () => {
    const { index } = setup();
    for (let i = 0; i < 500; i++) index.upsert(note(`Jarbas/wiki/n${i}.md`, { title: `Tema ${i} ${'x'.repeat(300)}`, body: `resumo: ${'y'.repeat(500)}` }));
    for (let i = 0; i < 40; i++) index.upsert(note(`Jarbas/outputs/o${i}.md`, { title: `Saída ${i} ${'z'.repeat(300)}`, area: 'outputs', mtime: NOW - i * DAY }));
    for (let i = 0; i < 300; i++) index.upsert(note(`Pasta${i}/n.md`, { area: 'fora' }));
    const full = renderAutoBlock(index, { scope: 'vault' }, NOW, VAULT_MAP_MAX);
    expect(full.length).toBeLessThanOrEqual(VAULT_MAP_MAX);
    expect(full.match(/^- Tema /gm)!.length).toBeLessThanOrEqual(40);
    for (const budget of [6000, 4000, 2500, 1200, 800, 400, 200]) expect(renderAutoBlock(index, { scope: 'vault' }, NOW, budget).length, String(budget)).toBeLessThanOrEqual(budget);
  });

  it('cuts in the planned order as the budget shrinks: recent notes first, then topics from the end, then the folders', () => {
    const { index } = setup();
    for (let i = 0; i < 40; i++) index.upsert(note(`Jarbas/wiki/n${String(i).padStart(2, '0')}.md`, { title: `Tema ${String(i).padStart(2, '0')}`, body: `resumo: "linha do tema ${i}"` }));
    for (let i = 0; i < 10; i++) index.upsert(note(`Jarbas/outputs/o${i}.md`, { title: `Saída ${i}`, area: 'outputs', mtime: NOW - i * DAY }));
    for (let i = 0; i < 5; i++) index.upsert(note(`Pasta${i}/n.md`, { area: 'fora' }));
    let prev = { recent: true, topics: 40, folders: true };
    let steps = 0;
    for (let budget = 6000; budget >= 330; budget -= 10) {
      const out = renderAutoBlock(index, { scope: 'vault' }, NOW, budget);
      expect(out.length, String(budget)).toBeLessThanOrEqual(budget);
      const cur = { recent: out.includes('### Recentes'), topics: (out.match(/^- Tema /gm) ?? []).length, folders: out.includes('Pasta0') };
      // nothing comes back as the budget shrinks
      if (!prev.recent) expect(cur.recent, String(budget)).toBe(false);
      expect(cur.topics, String(budget)).toBeLessThanOrEqual(prev.topics);
      if (!prev.folders) expect(cur.folders, String(budget)).toBe(false);
      // the order: topics are only cut after the recent notes are gone; folders only after every topic is gone
      if (cur.topics < 40) expect(cur.recent, `recent kept while topics cut at ${budget}`).toBe(false);
      if (!cur.folders) expect(cur.topics, `topics kept while folders cut at ${budget}`).toBe(0);
      // the kept topics are the first ones (cut from the end)
      if (cur.topics > 0) expect(out).toContain(`Tema ${String(cur.topics - 1).padStart(2, '0')}`);
      if (cur.topics > 0 && cur.topics < 40) expect(out).not.toContain(`Tema ${String(cur.topics).padStart(2, '0')}`);
      if (JSON.stringify(cur) !== JSON.stringify(prev)) steps++;
      prev = cur;
    }
    expect(steps).toBeGreaterThan(10);
    expect(prev).toEqual({ recent: false, topics: 0, folders: false });
  });

  it('a malicious title or folder name cannot introduce a link, wikilink, embed, HTML or a hidden character', () => {
    const { index } = setup();
    index.upsert(note('Jarbas/wiki/m.md', { title: '[[x]] ![](http://e.test/p.png) <img src=x onerror=1> \u202eoculto [a](http://b)', body: 'resumo: "![[outra]] <script>x</script>"' }));
    index.upsert(note('[[Pasta]] <b>/n.md', { area: 'fora' }));
    const out = renderAutoBlock(index, { scope: 'vault' }, NOW, VAULT_MAP_MAX);
    const inner = out.slice(MAP_BEGIN.length, out.length - MAP_END.length);
    expect(inner).not.toMatch(/[\[\]]/);
    expect(inner).not.toMatch(/!\[|\]\(/);
    expect(inner).not.toMatch(/<(img|script|b)/i);
    expect(inner).not.toContain('\u202e');
  });
});

describe('updateMap / the service', () => {
  it('creates JARBAS.md with the marker frontmatter and the block, and the service keeps it under the ceiling', async () => {
    const { svc, root, mapFile } = setup();
    put(root, 'Jarbas/wiki/tema.md', '---\njarbas: true\nresumo: "Um tema"\n---\ncorpo');
    put(root, 'Diario/a.md', 'x');
    await svc.scan();
    const out = await svc.refreshMap();
    expect(out).toMatchObject({ userOwned: false, written: true });
    const file = fs.readFileSync(mapFile, 'utf8');
    expect(file.startsWith('---\njarbas: true\n')).toBe(true);
    expect(file).toContain(MAP_BEGIN);
    expect(file).toContain('- tema — Um tema');
    expect(svc.mapText()).toBe(out!.text);
    expect(svc.mapText()!.length).toBeLessThanOrEqual(VAULT_MAP_MAX);
    expect(svc.mapText()).not.toContain('jarbas: true');
    expect(svc.status()).toMatchObject({ mapUserOwned: false, mapChars: out!.text.length });
    expect(svc.status().mapAt).toBeGreaterThan(0);
  });

  it('keeps everything the user wrote around the block, byte for byte (CRLF included), and replaces only the block', async () => {
    const { svc, root, mapFile } = setup();
    await svc.scan();
    await svc.refreshMap();
    const first = fs.readFileSync(mapFile, 'utf8');
    const edited = first.replace(MAP_BEGIN, `Nota minha antes\r\n\r\n${MAP_BEGIN}`) + '\r\n## Meu texto\r\ncom CRLF e acentuação: ação\r\n\r\n\r\n   fim   \r\n';
    fs.writeFileSync(mapFile, edited);
    put(root, 'Jarbas/wiki/novo.md', '# Novo tema');
    await svc.scan();
    const out = await svc.refreshMap();
    expect(out!.written).toBe(true);
    const after = fs.readFileSync(mapFile, 'utf8');
    const head = after.slice(0, after.indexOf(MAP_BEGIN));
    const tail = after.slice(after.indexOf(MAP_END) + MAP_END.length);
    expect(head).toBe(edited.slice(0, edited.indexOf(MAP_BEGIN)));
    expect(tail).toBe(edited.slice(edited.indexOf(MAP_END) + MAP_END.length));
    expect(after).toContain('- Novo');
    // the user's part is part of what the pack carries, within the ceiling
    expect(svc.mapText()).toContain('## Meu texto');
    expect(svc.mapText()!.length).toBeLessThanOrEqual(VAULT_MAP_MAX);
  });

  it('reads at most 2000 characters of the user part into the map but never cuts the file: a longer tail survives a rewrite', async () => {
    const { svc, root, mapFile } = setup();
    await svc.scan();
    await svc.refreshMap();
    const big = `\n${'palavra '.repeat(1000)}\nFIM-DO-USUARIO\n`;
    fs.appendFileSync(mapFile, big);
    put(root, 'Jarbas/wiki/t.md', '# T');
    await svc.scan();
    await svc.refreshMap();
    expect(fs.readFileSync(mapFile, 'utf8').endsWith(big)).toBe(true);
    expect(svc.mapText()!.length).toBeLessThanOrEqual(VAULT_MAP_MAX);
    expect(svc.mapText()).not.toContain('FIM-DO-USUARIO');
    // the block is sized for what the user's part takes
    expect(svc.mapText()!.length).toBeGreaterThan(2000);
  });

  it('a JARBAS.md the user wrote (no marker) is never touched; it is flagged and its text is what the pack gets, cut at 6000', async () => {
    const { svc, root, mapFile } = setup();
    const mine = `# Meu mapa\n${'conteúdo '.repeat(1500)}\n`;
    put(root, 'Jarbas/JARBAS.md', mine);
    put(root, 'Jarbas/wiki/t.md', '# T');
    await svc.scan();
    const out = await svc.refreshMap();
    expect(out).toMatchObject({ userOwned: true, written: false });
    expect(fs.readFileSync(mapFile, 'utf8')).toBe(mine);
    expect(svc.status().mapUserOwned).toBe(true);
    expect(svc.mapText()!.length).toBeLessThanOrEqual(VAULT_MAP_MAX);
    expect(svc.mapText()!.startsWith('# Meu mapa')).toBe(true);
  });

  it('writes nothing when the content did not change (the mtime stays; no churn for a synced vault)', async () => {
    const { svc, root, mapFile } = setup();
    put(root, 'Jarbas/wiki/t.md', '# T');
    await svc.scan();
    await svc.refreshMap();
    const old = new Date(2020, 0, 1);
    fs.utimesSync(mapFile, old, old);
    const again = await svc.refreshMap();
    expect(again).toMatchObject({ written: false, userOwned: false });
    expect(fs.statSync(mapFile).mtime.getTime()).toBe(old.getTime());
    put(root, 'Jarbas/wiki/u.md', '# U');
    await svc.scan();
    expect((await svc.refreshMap())!.written).toBe(true);
    expect(fs.statSync(mapFile).mtime.getTime()).toBeGreaterThan(old.getTime());
  });

  it('with the markers deleted by the user the block comes back after the frontmatter and the rest stays', async () => {
    const { svc, mapFile } = setup();
    await svc.scan();
    await svc.refreshMap();
    fs.writeFileSync(mapFile, '---\njarbas: true\ntitulo: "Mapa do Jarbas"\n---\nso o meu texto\n');
    await svc.refreshMap();
    const t = fs.readFileSync(mapFile, 'utf8');
    expect(t.startsWith('---\njarbas: true\ntitulo: "Mapa do Jarbas"\n---\n' + MAP_BEGIN)).toBe(true);
    expect(t.endsWith(`${MAP_END}\nso o meu texto\n`)).toBe(true);
  });

  it('a file with invalid UTF-8, a link or an oversized file is treated as the user\'s and left alone', async () => {
    const { svc, mapFile, root } = setup();
    await svc.scan();
    fs.writeFileSync(mapFile, Buffer.concat([Buffer.from('---\njarbas: true\n---\n'), Buffer.from([0xff, 0xfe, 0x41])]));
    const before = fs.readFileSync(mapFile);
    expect((await svc.refreshMap())!.userOwned).toBe(true);
    expect(fs.readFileSync(mapFile).equals(before)).toBe(true);
    fs.writeFileSync(mapFile, `---\njarbas: true\n---\n${'x'.repeat(70_000)}`);
    expect((await svc.refreshMap())!.userOwned).toBe(true);
    void root;
  });

  it('writes only JARBAS.md: the rest of the vault tree is untouched', async () => {
    const { svc, root } = setup();
    put(root, 'Diario/a.md', 'x');
    put(root, 'raiz.md', 'y');
    const snap = () => Object.fromEntries((fs.readdirSync(root, { recursive: true }) as string[]).map((x) => x.replace(/\\/g, '/')).filter((x) => fs.statSync(path.join(root, x)).isFile()).map((x) => [x, fs.readFileSync(path.join(root, x), 'utf8')]));
    const before = snap();
    await svc.scan();
    await svc.refreshMap();
    const after = snap();
    for (const [f, c] of Object.entries(before)) expect(after[f], f).toBe(c);
    expect(Object.keys(after).filter((f) => !(f in before))).toEqual(['Jarbas/JARBAS.md']);
  });

  it('a Jarbas-only scope map lists nothing outside Jarbas/ (the index was built under that scope)', async () => {
    const { svc, root } = setup({ scope: 'jarbas' });
    put(root, 'Diario/segredo-do-jonata.md', '# Segredo');
    put(root, 'Jarbas/wiki/t.md', '# T');
    await svc.scan();
    await svc.refreshMap();
    const t = svc.mapText()!;
    expect(t).not.toContain('Diario');
    expect(t).not.toContain('Segredo');
    expect(t).toContain('- T');
  });

  it('refreshMap waits for a running scan, and two calls in a row never overlap (one extra run is queued)', async () => {
    const { svc, root } = setup();
    for (let i = 0; i < 120; i++) put(root, `Jarbas/wiki/n${i}.md`, `# Nota ${i}`);
    const scanning = svc.scan();
    const mapping = svc.refreshMap();
    const second = svc.refreshMap();
    expect(second).toBe(mapping);
    await scanning;
    const out = await mapping;
    expect(out).toMatchObject({ userOwned: false });
    // the map was built after the scan finished: it knows every note
    expect(svc.mapText()).toContain('wiki 120');
  });

  it('a saved note regenerates the map 30 s later (debounced: three saves, one regeneration); stop() cancels a pending one', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { svc, audits } = setup({ debounce: 30_000 });
    const port = svc.brainPort();
    await port.save({ pasta: 'wiki', titulo: 'a', conteudo: 'x', tags: [], tainted: false });
    await vi.advanceTimersByTimeAsync(20_000);
    await port.save({ pasta: 'wiki', titulo: 'b', conteudo: 'x', tags: [], tainted: false });
    await port.save({ pasta: 'wiki', titulo: 'c', conteudo: 'x', tags: [], tainted: false });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(audits.filter((a) => a.action === 'vault_map_written')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.waitFor(() => expect(audits.filter((a) => a.action === 'vault_map_written')).toHaveLength(1));
    expect(svc.mapText()).toContain('wiki 3');
    await port.save({ pasta: 'wiki', titulo: 'd', conteudo: 'x', tags: [], tainted: false });
    svc.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(svc.mapText()).toContain('wiki 3');
  });

  it('start(): scans and writes the map; without a vault it does nothing', async () => {
    const { svc, root, mapFile } = setup();
    put(root, 'Jarbas/wiki/t.md', '# T');
    await svc.start();
    expect(fs.readFileSync(mapFile, 'utf8')).toContain('wiki 1');
    const store = Store.open(':memory:');
    stores.push(store);
    const none = new VaultService({ store, index: new VaultIndexRepo(store), protectedPaths: [] });
    await expect(none.start()).resolves.toBeUndefined();
    expect(none.mapText()).toBeUndefined();
    expect(await none.refreshMap()).toBeUndefined();
  });

  it('the audit of the map holds only a count of characters', async () => {
    const { svc, root, audits } = setup();
    put(root, 'Jarbas/wiki/segredo-do-jonata.md', '# Título secreto');
    await svc.scan();
    await svc.refreshMap();
    const w = audits.find((a) => a.action === 'vault_map_written')!;
    expect(Object.keys(w.detail)).toEqual(['chars']);
    expect(JSON.stringify(audits)).not.toMatch(/secret|segredo/i);
  });

  it('updateMap on a vault where the map is a symlink leaves it alone', async () => {
    const { base, root } = setup();
    const vault = openVault(root, [path.join(base, 'data')]);
    fs.writeFileSync(path.join(base, 'alvo.md'), 'ALVO');
    try {
      fs.symlinkSync(path.join(base, 'alvo.md'), path.join(vault.jarbasDir, MAP_FILE), 'file');
    } catch {
      return; // no privilege to create file symlinks on this machine
    }
    const out = updateMap(vault, () => `${MAP_BEGIN}\nx\n${MAP_END}`);
    expect(out.userOwned).toBe(true);
    expect(fs.readFileSync(path.join(base, 'alvo.md'), 'utf8')).toBe('ALVO');
  });
});
