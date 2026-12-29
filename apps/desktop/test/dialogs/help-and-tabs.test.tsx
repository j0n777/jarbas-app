// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWindowGeometry } from '../../src/renderer/canvas/geometry';
import { COMPOSE_EVENT } from '../../src/renderer/commands/compose';
import { Dialogs } from '../../src/renderer/dialogs/Dialogs';
import { HelpDialog } from '../../src/renderer/dialogs/Help';
import { MIND_TABS, PROJECT_TABS, tabsFor } from '../../src/renderer/dialogs/tabs';
import { Markdown } from '../../src/renderer/help/markdown';
import { filterHelp, helpPages, parseHelpPage } from '../../src/renderer/help/model';
import type { RequestInput, Rpc } from '../../src/renderer/rpc';
import { Store } from '../../src/renderer/state/store';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const PAGE = `---
id: backup
titulo: Backup e restauração
resumo: Faz uma cópia completa e verificável.
apelidos:
  - copia de seguranca
  - restaurar
onde: Menu → Sistema → Backup
quem: [interface]
---

## O que é

Uma cópia **completa** do que o Jarbas sabe.
`;

describe('help model (the wiki pages as the dialog reads them)', () => {
  it('parses the front matter and the body (CRLF too); a file without id or title is not a page', () => {
    const p = parseHelpPage(PAGE.replace(/\n/g, '\r\n'))!;
    expect(p).toMatchObject({ id: 'backup', titulo: 'Backup e restauração', resumo: 'Faz uma cópia completa e verificável.', onde: 'Menu → Sistema → Backup', apelidos: ['copia de seguranca', 'restaurar'] });
    expect(p.body.startsWith('## O que é')).toBe(true);
    expect(p.body).not.toContain('id: backup');
    expect(parseHelpPage('sem front matter')).toBeUndefined();
    expect(parseHelpPage('---\nresumo: x\n---\ncorpo')).toBeUndefined();
  });

  it('filters by title, summary, nickname or place, ignoring accents and case; every word must match', () => {
    const pages = helpPages({ 'a.md': PAGE, 'README.md': '---\nid: readme\ntitulo: Leia\n---\nx' });
    expect(pages.map((p) => p.id)).toEqual(['backup']);
    expect(filterHelp(pages, '').length).toBe(1);
    expect(filterHelp(pages, 'COPIA seguranca').length).toBe(1);
    expect(filterHelp(pages, 'restauracao').length).toBe(1);
    expect(filterHelp(pages, 'backup voz').length).toBe(0);
  });

  it('the bundled wiki: every docs/wiki page parses, and the dialog would list all of them', () => {
    const dir = path.resolve(__dirname, '../../../../docs/wiki');
    const files = readdirSync(dir).filter((f) => f.endsWith('.md') && f !== 'README.md');
    expect(files.length).toBeGreaterThanOrEqual(30);
    const raw = Object.fromEntries(files.map((f) => [f, readFileSync(path.join(dir, f), 'utf8')]));
    expect(helpPages(raw)).toHaveLength(files.length);
  });
});

describe('HelpDialog (Menu → Sistema → Ajuda e tutorial)', () => {
  const pages = helpPages({ 'a.md': PAGE, 'b.md': PAGE.replace('id: backup', 'id: voz').replace('Backup e restauração', 'Voz').replace('Menu → Sistema → Backup', 'Menu → Voz e autonomia → Voz') });

  it('lists the pages with their summary and place; the tutorial button reopens Primeiros passos', () => {
    const onOpenTutorial = vi.fn();
    render(<HelpDialog pages={pages} onOpenTutorial={onOpenTutorial} onClose={vi.fn()} />);
    const list = screen.getByRole('list', { name: 'Páginas de ajuda' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(within(list).getByText('Menu → Voz e autonomia → Voz')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Abrir o tutorial/ }));
    expect(onOpenTutorial).toHaveBeenCalledTimes(1);
  });

  it('opens a page with its headings and bold, and goes back', () => {
    render(<HelpDialog pages={pages} onOpenTutorial={vi.fn()} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Backup e restauração/ }));
    const body = screen.getByLabelText('Página: Backup e restauração');
    expect(within(body).getByRole('heading', { name: 'O que é' })).toBeTruthy();
    expect(body.querySelector('strong')!.textContent).toBe('completa');
    expect(body.textContent).toContain('Uma cópia completa do que o Jarbas sabe.');
    expect(body.textContent).not.toMatch(/\*\*|##/);
    fireEvent.click(screen.getByRole('button', { name: 'Voltar à lista' }));
    expect(screen.getByRole('list', { name: 'Páginas de ajuda' })).toBeTruthy();
  });

  it('a page is Markdown rendered as elements: nested and numbered lists, code, table; HTML and links stay text', () => {
    const body = ['## Título', '', '1. primeiro com `pnpm dev`', '2. segundo', '   - dentro *itálico*', '', 'Um <img src=x onerror=alert(1)> [site](https://exemplo.com)', 'na mesma linha.', '', '| A | B |', '|---|---|', '| 1 | 2 |'].join('\n');
    render(<HelpDialog pages={helpPages({ 'm.md': `---\nid: m\ntitulo: Markdown\n---\n${body}` })} onOpenTutorial={vi.fn()} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Markdown/ }));
    const page = screen.getByLabelText('Página: Markdown');
    expect(page.querySelectorAll('ol > li')).toHaveLength(2);
    expect(page.querySelector('ol > li ul > li em')!.textContent).toBe('itálico');
    expect(page.querySelector('code')!.textContent).toBe('pnpm dev');
    expect([...page.querySelectorAll('th, td')].map((c) => c.textContent)).toEqual(['A', 'B', '1', '2']);
    expect(page.querySelector('img, a')).toBeNull();
    expect(page.querySelector('p')!.textContent).toBe('Um <img src=x onerror=alert(1)> site (https://exemplo.com) na mesma linha.');
  });

  it('no bundled wiki page leaves Markdown marks on screen', () => {
    for (const p of helpPages(import.meta.glob('../../../../docs/wiki/*.md', { query: '?raw', import: 'default', eager: true }))) {
      const { container, unmount } = render(<Markdown body={p.body} />);
      // code spans may hold anything: look at the rest
      for (const code of container.querySelectorAll('code')) code.remove();
      expect(container.textContent, p.id).not.toMatch(/\*\*|^#|\|---/);
      unmount();
    }
  });

  it('the search narrows the list; no match says so; Esc closes', () => {
    const onClose = vi.fn();
    render(<HelpDialog pages={pages} onOpenTutorial={vi.fn()} onClose={onClose} />);
    fireEvent.change(screen.getByLabelText('Buscar na ajuda'), { target: { value: 'voz' } });
    expect(within(screen.getByRole('list', { name: 'Páginas de ajuda' })).getAllByRole('listitem')).toHaveLength(1);
    fireEvent.change(screen.getByLabelText('Buscar na ajuda'), { target: { value: 'zzz' } });
    expect(screen.getByText('Nenhuma página encontrada.')).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('with the bundled wiki it lists the real pages (the Ajuda dialog needs no network or IPC)', () => {
    render(<HelpDialog onOpenTutorial={vi.fn()} onClose={vi.fn()} />);
    const items = within(screen.getByRole('list', { name: 'Páginas de ajuda' })).getAllByRole('listitem');
    expect(items.length).toBeGreaterThanOrEqual(30);
  });
});

describe('grouped dialogs: Projetos and Memória are tabs of one window', () => {
  function setup(o: { project?: boolean } = {}) {
    const store = new Store(() => {});
    const calls: RequestInput[] = [];
    const rpc: Rpc = {
      request: vi.fn(async (req: RequestInput) => {
        calls.push(req);
        if (req.type === 'list_projects') return [];
        if (req.type === 'get_rules') return { allowCommands: ['pnpm lint'] };
        return null;
      }) as Rpc['request'],
      pickFolder: vi.fn(async () => undefined),
      dispose: () => {},
    };
    render(<Dialogs store={store} rpc={rpc} geometry={createWindowGeometry()} />);
    act(() => store.dispatch({ type: 'conn', state: 'open' }));
    if (o.project) act(() => store.dispatch({ type: 'ui:projects_loaded', projects: [{ root: 'c:\\p', displayRoot: 'C:\\p', realRoot: 'C:\\p', name: 'jarbas', createdAt: 1 }] }));
    return { store };
  }
  const tab = (name: string) => screen.getByRole('tab', { name });

  it('the groups cover the old menu items and nothing else is a tab', () => {
    expect(PROJECT_TABS.map((t) => t.kind)).toEqual(['register_project', 'project_rules']);
    expect(MIND_TABS.map((t) => t.kind)).toEqual(['memories', 'soul', 'vault', 'reflections']);
    expect(tabsFor('tasks')).toBeUndefined();
    expect(tabsFor('soul')).toBe(MIND_TABS);
  });

  it('Projetos: the "Meus projetos" tab is selected; "Regras" switches to the project-rules dialog and back', async () => {
    const t = setup();
    act(() => t.store.dispatch({ type: 'ui:open_dialog', kind: 'register_project' }));
    expect(screen.getByRole('dialog', { name: 'Registrar projeto' })).toBeTruthy();
    expect(screen.getAllByRole('tab').map((x) => x.textContent)).toEqual(['Meus projetos', 'Regras']);
    expect(tab('Meus projetos').getAttribute('aria-selected')).toBe('true');
    fireEvent.click(tab('Regras'));
    await act(async () => {});
    expect(t.store.getState().dialog?.kind).toBe('project_rules');
    expect(screen.getByRole('dialog', { name: 'Regras do projeto' })).toBeTruthy();
    expect(tab('Regras').getAttribute('aria-selected')).toBe('true');
    fireEvent.click(tab('Meus projetos'));
    expect(t.store.getState().dialog?.kind).toBe('register_project');
  });

  it('leaving "Regras" by the other tab with unsaved changes asks first', async () => {
    const t = setup({ project: true });
    act(() => t.store.dispatch({ type: 'ui:open_dialog', kind: 'project_rules' }));
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Remover pnpm lint' }));
    fireEvent.click(tab('Meus projetos'));
    expect(t.store.getState().dialog?.kind).toBe('project_rules');
    expect(screen.getByRole('group', { name: 'Descartar as alterações?' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Continuar editando' }));
    expect(t.store.getState().dialog?.kind).toBe('project_rules');
    fireEvent.click(tab('Meus projetos'));
    fireEvent.click(screen.getByRole('button', { name: 'Descartar' }));
    expect(t.store.getState().dialog?.kind).toBe('register_project');
  });

  it('Memória: Memórias | Alma | Vault | Reflexões, each tab opening its own dialog', async () => {
    const t = setup();
    act(() => t.store.dispatch({ type: 'ui:open_dialog', kind: 'memories' }));
    await act(async () => {});
    expect(screen.getAllByRole('tab').map((x) => x.textContent)).toEqual(['Memórias', 'Alma', 'Vault', 'Reflexões']);
    for (const [label, kind] of [['Alma', 'soul'], ['Vault', 'vault'], ['Reflexões', 'reflections'], ['Memórias', 'memories']] as const) {
      fireEvent.click(tab(label));
      await act(async () => {});
      expect(t.store.getState().dialog?.kind, label).toBe(kind);
      expect(tab(label).getAttribute('aria-selected')).toBe('true');
    }
  });

  it('a dialog on its own has no tab strip, and the help dialog opens from the store', () => {
    const t = setup();
    act(() => t.store.dispatch({ type: 'ui:open_dialog', kind: 'help' }));
    expect(screen.getByRole('dialog', { name: 'Ajuda e tutorial' })).toBeTruthy();
    expect(screen.queryByRole('tablist')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Abrir o tutorial/ }));
    expect(t.store.getState().dialog?.kind).toBe('first_run');
  });

  it('O que pedir opens from the store; "Usar" closes it, tells the window the text and leaves the focus to the message box (the dialog does not give it back)', async () => {
    const t = setup();
    const box = document.createElement('textarea');
    document.body.appendChild(box);
    const was = document.createElement('button');
    document.body.appendChild(was);
    was.focus();
    act(() => t.store.dispatch({ type: 'ui:open_dialog', kind: 'commands' }));
    expect(screen.getByRole('dialog', { name: 'O que pedir' })).toBeTruthy();
    expect(screen.queryByRole('tablist')).toBeNull();
    const got = vi.fn();
    window.addEventListener(COMPOSE_EVENT, (e) => got((e as CustomEvent<string>).detail));
    vi.useFakeTimers();
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Usar: O que tem rodando?' })));
    await act(async () => void vi.advanceTimersByTime(0));
    vi.useRealTimers();
    expect(t.store.getState().dialog).toBeUndefined();
    expect(got).toHaveBeenCalledExactlyOnceWith('O que tem rodando?');
    box.focus(); // what the Dock does on the event
    await act(async () => {});
    expect(document.activeElement).toBe(box);
    box.remove();
    was.remove();
  });
});
