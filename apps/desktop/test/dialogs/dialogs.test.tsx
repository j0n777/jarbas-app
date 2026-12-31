// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWindowGeometry } from '../../src/renderer/canvas/geometry';
import { Dialogs } from '../../src/renderer/dialogs/Dialogs';
import { NewSessionDialog, type NewSessionProps } from '../../src/renderer/dialogs/NewSession';
import { ProjectRulesDialog, type ProjectRulesProps } from '../../src/renderer/dialogs/ProjectRules';
import { RegisterProjectDialog, type RegisterProjectProps } from '../../src/renderer/dialogs/RegisterProject';
import { RULES_WARNING } from '../../src/renderer/dialogs/validate';
import type { RequestInput, Rpc } from '../../src/renderer/rpc';
import { Store } from '../../src/renderer/state/store';
import type { ProjectView, SessionView } from '../../src/renderer/state/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const P1: ProjectView = { root: 'c:\\work\\app', displayRoot: 'C:\\Work\\App', realRoot: 'C:\\Work\\App', name: 'app', createdAt: 1 };
const P2: ProjectView = { root: 'c:\\work\\api', displayRoot: 'C:\\Work\\Api', realRoot: 'C:\\Work\\Api', name: 'api', createdAt: 2 };

type Handler = (req: RequestInput) => unknown;
function fakeRpc(handler: Handler = () => null, pick: () => Promise<string | undefined> = async () => undefined) {
  const calls: RequestInput[] = [];
  const rpc: Rpc & { pickFolder: ReturnType<typeof vi.fn> } = {
    request: vi.fn(async (req: RequestInput) => {
      calls.push(req);
      return handler(req);
    }),
    pickFolder: vi.fn(pick),
    dispose: () => {},
  };
  const of = (type: string) => calls.filter((c) => c.type === type);
  return { rpc, calls, of };
}
const flush = () => act(async () => {});
const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
};

afterEach(() => cleanup());

const session = (over: Partial<SessionView>): SessionView => ({
  id: 's1',
  nodeId: 'n',
  role: 'worker',
  status: 'running',
  createdAt: 1,
  updatedAt: 1,
  kind: 'pty',
  preset: 'shell',
  projectRoot: P1.root,
  title: 't',
  askingUser: false,
  ...over,
});

// ---------------------------------------------------------------------------------------------------------------

describe('Nova sessão', () => {
  afterEach(() => localStorage.clear()); // the last used project
  function setup(over: Partial<NewSessionProps> = {}, handler?: Handler) {
    const f = fakeRpc(
      handler ??
        ((req) => {
          if (req.type === 'list_projects') return [P1, P2];
          if (req.type === 'spawn_session') return session({ id: 'new', preset: req.spec.preset, title: req.spec.title });
          return null;
        }),
    );
    const props: NewSessionProps = { projects: [P1, P2], sessions: {}, rpc: f.rpc, dispatch: vi.fn(), onClose: vi.fn(), windows: true, ...over };
    const r = render(<NewSessionDialog {...props} />);
    const dialog = () => screen.getByRole('dialog', { name: 'Nova sessão' });
    const title = () => screen.getByLabelText('Título') as HTMLInputElement;
    const prompt = () => screen.getByLabelText(/O que fazer/) as HTMLTextAreaElement;
    const project = () => screen.getByLabelText('Projeto') as HTMLSelectElement;
    const create = () => screen.getByRole('button', { name: 'Criar sessão' }) as HTMLButtonElement;
    return { ...r, ...f, props, dialog, title, prompt, project, create };
  }

  it('is a modal dialog with the registered projects and the presets', async () => {
    const t = setup();
    await flush();
    expect(t.dialog().getAttribute('aria-modal')).toBe('true');
    expect([...t.project().options].map((o) => o.textContent)).toEqual([expect.stringContaining('app'), expect.stringContaining('api')]);
    for (const name of ['Claude Code', 'Shell', 'Codex', 'Hermes', 'Gemini CLI', 'Antigravity']) expect(screen.getByRole('radio', { name: new RegExp(name) })).toBeTruthy();
  });

  it('spawns a Gemini CLI session like any other preset', async () => {
    const t = setup();
    await flush();
    fireEvent.click(screen.getByRole('radio', { name: /Gemini CLI/ }));
    expect(t.title().value).toMatch(/Gemini CLI.*app/);
    fireEvent.click(t.create());
    await flush();
    expect(t.of('spawn_session')[0]).toMatchObject({ spec: { preset: 'gemini', projectRoot: P1.realRoot } });
  });

  it('Antigravity gets its initial prompt as an argument: it is bounded to 8000 characters', async () => {
    const t = setup();
    await flush();
    fireEvent.click(screen.getByRole('radio', { name: /Antigravity/ }));
    fireEvent.change(t.prompt(), { target: { value: 'x'.repeat(8001) } });
    fireEvent.click(t.create());
    await flush();
    expect(screen.getByText(/Antigravity pode ter no máximo 8000/)).toBeTruthy();
    expect(t.of('spawn_session')).toHaveLength(0);
    fireEvent.change(t.prompt(), { target: { value: 'x'.repeat(8000) } });
    fireEvent.click(t.create());
    await flush();
    expect(t.of('spawn_session')[0]).toMatchObject({ spec: { preset: 'antigravity' } });
  });

  it('says the title is the user\'s only when the field was edited', async () => {
    const t = setup();
    await flush();
    fireEvent.click(t.create());
    await flush();
    expect(t.of('spawn_session')[0]).not.toHaveProperty('titleTyped');
    t.unmount();
    const u = setup();
    await flush();
    fireEvent.change(u.title(), { target: { value: 'Meu título' } });
    fireEvent.click(u.create());
    await flush();
    expect(u.of('spawn_session')[0]).toMatchObject({ titleTyped: true, spec: { title: 'Meu título' } });
  });

  describe('ramo isolado', () => {
    const G1: ProjectView = { ...P1, git: true };
    const checkbox = () => screen.queryByRole('checkbox', { name: /Ramo isolado \(worktree\)/}) as HTMLInputElement | null;

    it('is offered only for a git project, and starts off', async () => {
      const t = setup({ projects: [G1, P2] });
      await flush();
      expect(checkbox()).not.toBeNull();
      expect(checkbox()!.checked).toBe(false);
      fireEvent.change(t.project(), { target: { value: P2.root } });
      expect(checkbox()).toBeNull();
    });

    it('the checkbox row uses the dialog check-row class (left aligned, normal case)', async () => {
      setup({ projects: [G1, P2] });
      await flush();
      expect(checkbox()!.closest('label')!.classList.contains('jdlg-check')).toBe(true);
    });

    const handler = (req: RequestInput) => (req.type === 'spawn_session' ? session({ id: 'new', preset: req.spec.preset, title: req.spec.title }) : req.type === 'list_projects' ? [G1, P2] : null);

    it('unticked sends nothing extra', async () => {
      const t = setup({ projects: [G1, P2] }, handler);
      await flush();
      fireEvent.click(t.create());
      await flush();
      expect((t.of('spawn_session')[0] as { spec: Record<string, unknown> }).spec).not.toHaveProperty('isolate');
    });

    it('sends isolate: true when ticked', async () => {
      const t = setup({ projects: [G1, P2] }, handler);
      await flush();
      fireEvent.click(checkbox()!);
      fireEvent.click(t.create());
      await flush();
      expect(t.of('spawn_session')[0]).toMatchObject({ spec: { projectRoot: G1.realRoot, isolate: true } });
    });

    it('a ticked box is not sent for a project that is not git', async () => {
      const t = setup({ projects: [G1, P2] }, (req) => (req.type === 'spawn_session' ? session({ id: 'new', preset: req.spec.preset, title: req.spec.title }) : req.type === 'list_projects' ? [G1, P2] : null));
      await flush();
      fireEvent.click(checkbox()!);
      fireEvent.change(t.project(), { target: { value: P2.root } });
      fireEvent.click(t.create());
      await flush();
      expect((t.of('spawn_session')[0] as { spec: Record<string, unknown> }).spec).not.toHaveProperty('isolate');
    });

    it('shows the daemon refusal (PT-BR) when the branch cannot be created', async () => {
      const t = setup({ projects: [G1] }, (req) => {
        if (req.type === 'list_projects') return [G1];
        if (req.type === 'spawn_session') throw new Error('o repositório ainda não tem nenhum commit: faça o primeiro commit e peça de novo');
        return null;
      });
      await flush();
      fireEvent.click(checkbox()!);
      fireEvent.click(t.create());
      await flush();
      expect(screen.getByRole('alert').textContent).toMatch(/nenhum commit/);
    });
  });

  it('refreshes the project list when it opens', async () => {
    const t = setup();
    await flush();
    expect(t.of('list_projects')).toHaveLength(1);
    expect(t.props.dispatch).toHaveBeenCalledWith({ type: 'ui:projects_loaded', projects: [P1, P2] });
  });

  it('spawns with the canonical root of the chosen project, never a typed path', async () => {
    const t = setup();
    await flush();
    fireEvent.change(t.project(), { target: { value: P2.root } });
    fireEvent.click(screen.getByRole('radio', { name: /Shell/ }));
    fireEvent.change(t.title(), { target: { value: '  build  ' } });
    fireEvent.click(t.create());
    await flush();
    expect(t.of('spawn_session')).toEqual([{ type: 'spawn_session', titleTyped: true, spec: { kind: 'pty', preset: 'shell', projectRoot: P2.realRoot, title: 'build' } }]);
    expect(t.props.onClose).toHaveBeenCalled();
  });

  it('prefills the title and sends the initial prompt when given', async () => {
    const t = setup();
    await flush();
    expect(t.title().value).toMatch(/Claude.*app/);
    fireEvent.change(t.prompt(), { target: { value: 'rode os testes e corrija' } });
    fireEvent.click(t.create());
    await flush();
    expect(t.of('spawn_session')[0]).toMatchObject({ spec: { preset: 'claude', projectRoot: P1.realRoot, initialPrompt: 'rode os testes e corrija' } });
  });

  it('without a project from the caller, preselects the one used last', async () => {
    localStorage.setItem('jarbas.lastProject', P2.root);
    const t = setup();
    await flush();
    expect(t.project().value).toBe(P2.root);
  });

  it('shows Claude Code and Shell first; the other types, the title and the branch are folded away', async () => {
    setup({ projects: [{ ...P1, git: true }] });
    await flush();
    const folded = (el: HTMLElement) => el.closest('details')?.querySelector('summary')?.textContent;
    expect(folded(screen.getByRole('radio', { name: /Claude Code/ }))).toBeUndefined();
    expect(folded(screen.getByRole('radio', { name: /Shell/ }))).toBeUndefined();
    for (const name of ['Codex', 'Hermes', 'Gemini CLI', 'Antigravity']) expect(folded(screen.getByRole('radio', { name: new RegExp(name) }))).toBe('Outros');
    expect(folded(screen.getByLabelText('Título'))).toBe('Mais opções');
    expect(folded(screen.getByRole('checkbox', { name: /Ramo isolado/ }))).toBe('Mais opções');
  });

  it('says why a Claude prompt would be refused while it is typed; Enter creates the session (Shift+Enter does not)', async () => {
    const t = setup();
    await flush();
    fireEvent.change(t.prompt(), { target: { value: 'diga "oi"' } });
    expect(screen.getByRole('alert').textContent).toBe('Tire aspas, % e !.');
    fireEvent.change(t.prompt(), { target: { value: 'rode os testes' } });
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.keyDown(t.prompt(), { key: 'Enter', shiftKey: true });
    expect(t.of('spawn_session')).toHaveLength(0);
    fireEvent.keyDown(t.prompt(), { key: 'Enter' });
    await flush();
    expect(t.of('spawn_session')).toHaveLength(1);
  });

  it('preselects the project given by the caller', async () => {
    const t = setup({ projectRoot: P2.root });
    await flush();
    expect(t.project().value).toBe(P2.root);
  });

  it('validates the title in PT-BR', async () => {
    const t = setup();
    await flush();
    fireEvent.change(t.title(), { target: { value: '   ' } });
    fireEvent.click(t.create());
    await flush();
    expect(screen.getByText('Dê um título à sessão.')).toBeTruthy();
    expect(t.of('spawn_session')).toHaveLength(0);
  });

  it.each([
    ['diga "oi"', /aspas/],
    ['-p x', /começar com "-"/],
    ['/init', /!, \/, # ou @/],
    ['linha 1\nlinha 2', /quebra de linha/],
  ])('refuses a claude prompt the daemon would refuse (%j)', async (p, re) => {
    const t = setup();
    await flush();
    fireEvent.change(t.prompt(), { target: { value: p } });
    fireEvent.click(t.create());
    await flush();
    expect(screen.getByRole('alert').textContent).toMatch(re);
    expect(t.of('spawn_session')).toHaveLength(0);
  });

  it('a validation message goes away once the preset or prompt changes', async () => {
    const t = setup();
    await flush();
    fireEvent.change(t.prompt(), { target: { value: '/init' } });
    fireEvent.click(t.create());
    await flush();
    expect(screen.getByRole('alert')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: /Shell/ }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('the same text is fine for a shell', async () => {
    const t = setup();
    await flush();
    fireEvent.click(screen.getByRole('radio', { name: /Shell/ }));
    fireEvent.change(t.prompt(), { target: { value: 'echo "oi"' } });
    fireEvent.click(t.create());
    await flush();
    expect(t.of('spawn_session')[0]).toMatchObject({ spec: { preset: 'shell', initialPrompt: 'echo "oi"' } });
  });

  it('shows the daemon reason when the spawn is refused, and stays open', async () => {
    const t = setup({}, (req) => {
      if (req.type === 'list_projects') return [P1, P2];
      throw new Error('prompt inicial recusado para a linha de comando do claude (contém aspas)');
    });
    await flush();
    fireEvent.click(t.create());
    await flush();
    expect(screen.getByRole('alert').textContent).toMatch(/Não foi possível criar a sessão: prompt inicial recusado/);
    expect(t.props.onClose).not.toHaveBeenCalled();
    expect(t.create().disabled).toBe(false);
  });

  it('a session that failed to start shows its error (e.g. claude unavailable)', async () => {
    const t = setup({}, (req) => {
      if (req.type === 'list_projects') return [P1, P2];
      return session({ id: 'bad', status: 'error', preset: 'claude' });
    });
    await flush();
    fireEvent.click(t.create());
    await flush();
    t.rerender(
      <NewSessionDialog
        {...t.props}
        sessions={{ bad: session({ id: 'bad', status: 'error', preset: 'claude', lastError: 'claude indisponível na inicialização: claude não encontrado' }) }}
      />,
    );
    expect(screen.getByRole('alert').textContent).toMatch(/Claude Code não estava disponível/);
    expect(t.props.onClose).not.toHaveBeenCalled();
  });

  it('while creating: buttons disabled and Esc does not close', async () => {
    const d = deferred<unknown>();
    const t = setup({}, (req) => (req.type === 'list_projects' ? [P1, P2] : d.promise));
    await flush();
    fireEvent.click(t.create());
    await flush();
    expect(t.create().disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Cancelar' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(t.dialog(), { key: 'Escape' });
    expect(t.props.onClose).not.toHaveBeenCalled();
    await act(async () => d.resolve(session({ id: 'x' })));
    expect(t.props.onClose).toHaveBeenCalled();
  });

  it('Esc closes when idle', async () => {
    const t = setup();
    await flush();
    fireEvent.keyDown(t.dialog(), { key: 'Escape' });
    expect(t.props.onClose).toHaveBeenCalled();
  });

  it('focus stays inside when the focused control disappears (projects arrive after opening)', async () => {
    const t = setup({ projects: [] }, (req) => (req.type === 'list_projects' ? [] : null));
    await flush();
    expect(document.activeElement?.textContent).toBe('Registrar projeto');
    t.rerender(<NewSessionDialog {...t.props} projects={[P1]} />);
    expect(t.dialog().contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(t.props.onClose).toHaveBeenCalled();
  });

  it('without projects it offers to register one', async () => {
    const t = setup({ projects: [] }, (req) => (req.type === 'list_projects' ? [] : null));
    await flush();
    expect(screen.getByText(/Nenhum projeto registrado/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Registrar projeto' }));
    expect(t.props.dispatch).toHaveBeenCalledWith({ type: 'ui:open_dialog', kind: 'register_project' });
    expect(t.of('spawn_session')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('Registrar projeto', () => {
  function setup(handler?: Handler, pick: () => Promise<string | undefined> = async () => 'C:\\work\\novo') {
    const f = fakeRpc(
      handler ??
        ((req) => {
          if (req.type === 'register_project') return { root: 'c:\\work\\novo', displayRoot: 'C:\\work\\novo', realRoot: 'C:\\work\\novo', name: req.name, createdAt: 3 };
          if (req.type === 'list_projects') return [P1];
          return null;
        }),
      pick,
    );
    const props: RegisterProjectProps = { rpc: f.rpc, projects: [], dispatch: vi.fn(), onClose: vi.fn() };
    const r = render(<RegisterProjectDialog {...props} />);
    const name = () => screen.getByLabelText('Nome') as HTMLInputElement;
    const choose = () => screen.getByRole('button', { name: /Escolher pasta/ });
    const register = () => screen.getByRole('button', { name: 'Registrar' }) as HTMLButtonElement;
    return { ...r, ...f, props, name, choose, register };
  }

  it('picks the folder through main and proposes its name', async () => {
    const t = setup();
    fireEvent.click(t.choose());
    await flush();
    expect(t.rpc.pickFolder).toHaveBeenCalledTimes(1);
    expect(screen.getByText('C:\\work\\novo')).toBeTruthy();
    expect(t.name().value).toBe('novo');
  });

  it('the name and "Registrar" wait for a folder: a cancelled picker changes nothing', async () => {
    const t = setup(undefined, async () => undefined);
    fireEvent.click(t.choose());
    await flush();
    expect(screen.queryByLabelText('Nome')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Registrar' })).toBeNull();
    expect(t.of('register_project')).toHaveLength(0);
  });

  it('with projects it opens on the list: name, folder (whole path in the tooltip), "Nova sessão" and "Regras"; "Adicionar projeto" shows the form and comes back', async () => {
    const t = setup((req) => (req.type === 'list_projects' ? [P1, P2] : null));
    t.rerender(<RegisterProjectDialog {...t.props} projects={[P1, P2]} />);
    expect(screen.getByRole('dialog', { name: 'Projetos' })).toBeTruthy();
    const list = screen.getByRole('list', { name: 'Projetos' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(within(list).getByTitle(P1.displayRoot)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: `Nova sessão em ${P1.name}` }));
    expect(t.props.dispatch).toHaveBeenCalledWith({ type: 'ui:open_dialog', kind: 'new_session', projectRoot: P1.root });
    fireEvent.click(screen.getByRole('button', { name: `Regras de ${P2.name}` }));
    expect(t.props.dispatch).toHaveBeenCalledWith({ type: 'ui:open_dialog', kind: 'project_rules', projectRoot: P2.root });
    expect(screen.queryByRole('button', { name: /Remover|Apagar/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Adicionar projeto' }));
    expect(screen.getByRole('dialog', { name: 'Registrar projeto' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '← Voltar' }));
    expect(screen.getByRole('dialog', { name: 'Projetos' })).toBeTruthy();
  });

  it('validates the name', async () => {
    const t = setup();
    fireEvent.click(t.choose());
    await flush();
    fireEvent.change(t.name(), { target: { value: ' ' } });
    fireEvent.click(t.register());
    await flush();
    expect(screen.getByRole('alert').textContent).toBe('Dê um nome ao projeto.');
  });

  it('registers the picked path, refreshes the list and offers the next steps', async () => {
    const t = setup();
    fireEvent.click(t.choose());
    await flush();
    fireEvent.change(t.name(), { target: { value: 'Novo App' } });
    fireEvent.click(t.register());
    await flush();
    expect(t.of('register_project')).toEqual([{ type: 'register_project', root: 'C:\\work\\novo', name: 'Novo App' }]);
    expect(t.of('list_projects')).toHaveLength(2); // on open (the list view) and after registering
    expect(t.props.dispatch).toHaveBeenCalledWith({ type: 'ui:projects_loaded', projects: [P1] });
    expect(screen.getByText(/Projeto registrado/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Nova sessão neste projeto' }));
    expect(t.props.dispatch).toHaveBeenCalledWith({ type: 'ui:open_dialog', kind: 'new_session', projectRoot: 'c:\\work\\novo' });
    fireEvent.click(screen.getByRole('button', { name: 'Regras do projeto' }));
    expect(t.props.dispatch).toHaveBeenCalledWith({ type: 'ui:open_dialog', kind: 'project_rules', projectRoot: 'c:\\work\\novo' });
  });

  it.each([
    ['projectRoot must not be a filesystem root: D:\\', /raiz do disco/],
    ['projectRoot must not contain or be inside the Jarbas data directory: C:\\x', /dados do Jarbas/],
  ])('shows the daemon refusal in PT-BR (%s)', async (err, re) => {
    const t = setup((req) => {
      if (req.type === 'register_project') throw new Error(err);
      return [];
    });
    fireEvent.click(t.choose());
    await flush();
    fireEvent.click(t.register());
    await flush();
    expect(screen.getByRole('alert').textContent).toMatch(re);
    expect(t.register().disabled).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('Regras do projeto', () => {
  function setup(over: Partial<ProjectRulesProps> = {}, handler?: Handler) {
    const f = fakeRpc(
      handler ??
        ((req) => {
          if (req.type === 'get_rules') return { allowCommands: req.projectRoot === P1.root ? ['pnpm test', 'git status'] : ['<b>x</b>', 'a\u202Eb'] };
          return null;
        }),
    );
    const props: ProjectRulesProps = { projects: [P1, P2], rpc: f.rpc, onClose: vi.fn(), ...over };
    const r = render(<ProjectRulesDialog {...props} />);
    const list = () => screen.getByRole('list', { name: 'Comandos liberados' });
    const add = () => screen.getByLabelText('Novo comando') as HTMLInputElement;
    const save = () => screen.getByRole('button', { name: 'Salvar' }) as HTMLButtonElement;
    return { ...r, ...f, props, list, add, save };
  }

  it('shows the fixed warning verbatim', async () => {
    setup();
    await flush();
    expect(RULES_WARNING).toBe('Liberar testes ou build, junto com a edição no projeto, é o mesmo que deixar rodar código sem perguntar.');
    expect(screen.getByText(RULES_WARNING)).toBeTruthy();
  });

  it('loads the rules of the project and shows each command exactly, in monospace', async () => {
    const t = setup();
    await flush();
    expect(t.of('get_rules')).toEqual([{ type: 'get_rules', projectRoot: P1.root }]);
    const codes = [...t.list().querySelectorAll('code')].map((c) => c.textContent);
    expect(codes).toEqual(['pnpm test', 'git status']);
  });

  it('switching project loads its rules; markup and bidi stay visible text', async () => {
    const t = setup();
    await flush();
    fireEvent.change(screen.getByLabelText('Projeto'), { target: { value: P2.root } });
    await flush();
    expect(t.of('get_rules').at(-1)).toEqual({ type: 'get_rules', projectRoot: P2.root });
    const codes = [...t.list().querySelectorAll('code')];
    expect(codes.map((c) => c.textContent)).toEqual(['<b>x</b>', 'a⟨U+202E⟩b']);
    expect(t.list().querySelector('b')).toBeNull();
  });

  it('removes a command and saves the rest', async () => {
    const t = setup();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Remover pnpm test' }));
    expect([...t.list().querySelectorAll('code')].map((c) => c.textContent)).toEqual(['git status']);
    fireEvent.click(t.save());
    await flush();
    expect(t.of('set_rules')).toEqual([{ type: 'set_rules', projectRoot: P1.root, allowCommands: ['git status'] }]);
    expect(t.props.onClose).toHaveBeenCalled();
  });

  it('adds a command (validated) and saves it', async () => {
    const t = setup();
    await flush();
    fireEvent.change(t.add(), { target: { value: 'pnpm test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Adicionar' }));
    expect(screen.getByRole('alert').textContent).toMatch(/já está/);
    fireEvent.change(t.add(), { target: { value: '  cat README.md  ' } });
    fireEvent.keyDown(t.add(), { key: 'Enter' });
    expect(t.add().value).toBe('');
    fireEvent.click(t.save());
    await flush();
    expect(t.of('set_rules')[0]).toEqual({ type: 'set_rules', projectRoot: P1.root, allowCommands: ['pnpm test', 'git status', 'cat README.md'] });
  });

  it('a single token or an interpreter/package runner needs an explicit "Liberar mesmo assim"', async () => {
    const t = setup();
    await flush();
    fireEvent.change(t.add(), { target: { value: 'npx' } });
    expect(screen.getByText(/isto libera qualquer subcomando de npx — equivale a execução de código/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Adicionar' }));
    expect(screen.getByRole('alert').textContent).toMatch(/Liberar mesmo assim/);
    expect([...t.list().querySelectorAll('code')].map((c) => c.textContent)).toEqual(['pnpm test', 'git status']);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Liberar mesmo assim' }));
    fireEvent.click(screen.getByRole('button', { name: 'Adicionar' }));
    expect([...t.list().querySelectorAll('code')].map((c) => c.textContent)).toEqual(['pnpm test', 'git status', 'npx']);
    // the confirmation does not carry over to the next command
    fireEvent.change(t.add(), { target: { value: 'python -c x' } });
    expect((screen.getByRole('checkbox', { name: 'Liberar mesmo assim' }) as HTMLInputElement).checked).toBe(false);
  });

  it('after Remover the focus goes to the next Remover, then the add field', async () => {
    const t = setup();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Remover pnpm test' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Remover git status' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remover git status' }));
    expect(document.activeElement).toBe(t.add());
  });

  it('focus goes to the previous Remover when the last one is removed', async () => {
    setup();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Remover git status' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Remover pnpm test' }));
  });

  it('switching project with unsaved changes asks first', async () => {
    const t = setup();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Remover pnpm test' }));
    const select = screen.getByLabelText('Projeto') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: P2.root } });
    await flush();
    expect(screen.getByText(/alterações não salvas/)).toBeTruthy();
    expect(t.of('get_rules')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Continuar editando' }));
    expect(select.value).toBe(P1.root);
    expect([...t.list().querySelectorAll('code')].map((c) => c.textContent)).toEqual(['git status']);
    fireEvent.change(select, { target: { value: P2.root } });
    fireEvent.click(screen.getByRole('button', { name: 'Descartar e trocar' }));
    await flush();
    expect(t.of('get_rules').at(-1)).toEqual({ type: 'get_rules', projectRoot: P2.root });
    expect(select.value).toBe(P2.root);
  });

  it('Esc without changes closes at once; with unsaved changes it asks "Descartar as alterações?" first (Cancelar too)', async () => {
    const t = setup();
    await flush();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(t.props.onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Descartar as alterações?')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Remover pnpm test' }));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(t.props.onClose).toHaveBeenCalledTimes(1); // asked instead of closing
    expect(screen.getByRole('group', { name: 'Descartar as alterações?' })).toBeTruthy();
    // the safe answer has the focus; a second Esc is "continuar editando" and keeps the edit
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Continuar editando' }));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByText('Descartar as alterações?')).toBeNull();
    expect(t.props.onClose).toHaveBeenCalledTimes(1);
    expect([...t.list().querySelectorAll('code')].map((c) => c.textContent)).toEqual(['git status']);

    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    expect(screen.getByRole('group', { name: 'Descartar as alterações?' })).toBeTruthy();
    expect(t.props.onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Descartar' }));
    expect(t.props.onClose).toHaveBeenCalledTimes(2);
    expect(t.of('set_rules')).toEqual([]); // nothing saved
  });

  it('only one question at a time: switching project while "Descartar as alterações?" is open replaces it with the switch question', async () => {
    const t = setup();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Remover pnpm test' }));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.getByText('Descartar as alterações?')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Projeto'), { target: { value: P2.root } });
    expect(screen.queryByText('Descartar as alterações?')).toBeNull();
    expect(screen.getByRole('group', { name: 'Alterações não salvas' })).toBeTruthy(); // only the switch question
    expect(t.props.onClose).not.toHaveBeenCalled();
  });

  it('switching project without changes does not ask', async () => {
    const t = setup();
    await flush();
    fireEvent.change(screen.getByLabelText('Projeto'), { target: { value: P2.root } });
    await flush();
    expect(screen.queryByText(/alterações não salvas/)).toBeNull();
    expect(t.of('get_rules').at(-1)).toEqual({ type: 'get_rules', projectRoot: P2.root });
  });

  it('a failed load disables saving and shows why', async () => {
    const t = setup({}, (req) => {
      if (req.type === 'get_rules') throw new Error('sem conexão com o Jarbas');
      return null;
    });
    await flush();
    expect(screen.getByRole('alert').textContent).toMatch(/sem conexão/);
    expect(t.add().disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Salvar' })).toBeNull();
  });

  it('a failed save keeps the dialog open with the error', async () => {
    const t = setup({}, (req) => {
      if (req.type === 'get_rules') return { allowCommands: [] };
      throw new Error('falhou');
    });
    await flush();
    fireEvent.change(t.add(), { target: { value: 'ls -la' } });
    fireEvent.click(t.save());
    await flush();
    expect(screen.getByRole('alert').textContent).toMatch(/Não foi possível salvar: falhou/);
    expect(t.props.onClose).not.toHaveBeenCalled();
  });

  it('a command typed and not added yet is saved by "Salvar"; a refused one stops the save and stays in the field', async () => {
    const t = setup();
    await flush();
    expect(screen.queryByRole('button', { name: 'Salvar' })).toBeNull();
    fireEvent.change(t.add(), { target: { value: 'pnpm test' } }); // already in the list: refused
    fireEvent.click(t.save());
    await flush();
    expect(t.of('set_rules')).toEqual([]);
    expect(t.add().value).toBe('pnpm test');
    fireEvent.change(t.add(), { target: { value: 'ls -la' } });
    fireEvent.click(t.save());
    await flush();
    expect(t.of('set_rules')).toEqual([{ type: 'set_rules', projectRoot: P1.root, allowCommands: ['pnpm test', 'git status', 'ls -la'] }]);
  });

  it('preselects the given project', async () => {
    const t = setup({ projectRoot: P2.root });
    await flush();
    expect(t.of('get_rules')).toEqual([{ type: 'get_rules', projectRoot: P2.root }]);
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('focusables', () => {
  it('skips disabled controls, controls in a disabled fieldset and unchecked radios of a group with a checked one', async () => {
    const { focusables } = await import('../../src/renderer/dialogs/Modal');
    const root = document.createElement('div');
    root.innerHTML =
      '<button id="a">a</button><button id="b" disabled>b</button>' +
      '<fieldset disabled><input id="c"></fieldset>' +
      '<input type="radio" name="g" id="r1"><input type="radio" name="g" id="r2" checked><input type="radio" name="g" id="r3">' +
      '<input type="radio" name="h" id="h1"><input type="radio" name="h" id="h2">' +
      '<input id="d">';
    document.body.appendChild(root);
    expect(focusables(root).map((e) => e.id)).toEqual(['a', 'r2', 'h1', 'd']);
    root.remove();
  });
});

describe('Dialogs host (Ctrl+N, focus trap, focus return)', () => {
  function setup() {
    const store = new Store(() => {});
    const f = fakeRpc((req) => {
      if (req.type === 'list_projects') return [P1];
      if (req.type === 'get_rules') return { allowCommands: [] };
      return null;
    });
    const outside = document.createElement('button');
    outside.textContent = 'fora';
    document.body.appendChild(outside);
    const r = render(<Dialogs store={store} rpc={f.rpc} geometry={createWindowGeometry()} />);
    act(() => store.dispatch({ type: 'conn', state: 'open' }));
    act(() => store.dispatch({ type: 'ui:projects_loaded', projects: [P1] }));
    return { ...r, ...f, store, outside };
  }
  afterEach(() => {
    for (const b of document.querySelectorAll('body > button')) b.remove();
  });

  const ctrlN = () => act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true, cancelable: true })));

  it('Ctrl+N opens Nova sessão', async () => {
    const t = setup();
    ctrlN();
    await flush();
    expect(t.store.getState().dialog).toEqual({ kind: 'new_session' });
    expect(screen.getByRole('dialog', { name: 'Nova sessão' })).toBeTruthy();
  });

  it('Ctrl+N does nothing while disconnected or while a modal is open', async () => {
    const t = setup();
    act(() => t.store.dispatch({ type: 'conn', state: 'pairing' }));
    ctrlN();
    expect(t.store.getState().dialog).toBeUndefined();
    act(() => t.store.dispatch({ type: 'conn', state: 'open' }));
    act(() => t.store.dispatch({ type: 'ui:open_dialog', kind: 'register_project' }));
    ctrlN();
    expect(t.store.getState().dialog).toEqual({ kind: 'register_project' });
  });

  it('renders the dialog for each kind', async () => {
    const t = setup();
    act(() => t.store.dispatch({ type: 'ui:open_dialog', kind: 'register_project' }));
    expect(screen.getByRole('dialog', { name: 'Projetos' })).toBeTruthy();
    act(() => t.store.dispatch({ type: 'ui:open_dialog', kind: 'project_rules', projectRoot: P1.root }));
    await flush();
    expect(screen.getByRole('dialog', { name: 'Regras do projeto' })).toBeTruthy();
    expect(t.of('get_rules')).toEqual([{ type: 'get_rules', projectRoot: P1.root }]);
  });

  it('focus goes into the dialog, Tab is trapped, Esc closes and focus returns', async () => {
    const t = setup();
    t.outside.focus();
    act(() => t.store.dispatch({ type: 'ui:open_dialog', kind: 'register_project' }));
    await flush();
    const dialog = screen.getByRole('dialog', { name: 'Projetos' });
    expect(dialog.contains(document.activeElement)).toBe(true);
    const focusables = [...dialog.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])')];
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    last.focus();
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);
    // focus pulled from outside comes back in
    act(() => t.outside.focus());
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await flush();
    expect(t.store.getState().dialog).toBeUndefined();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(t.outside);
  });

  it('switching from one dialog to another still returns focus to the original element', async () => {
    const t = setup();
    t.outside.focus();
    act(() => t.store.dispatch({ type: 'ui:open_dialog', kind: 'new_session' }));
    await flush();
    act(() => t.store.dispatch({ type: 'ui:open_dialog', kind: 'register_project' }));
    await flush();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Fechar' }));
    await flush();
    expect(document.activeElement).toBe(t.outside);
  });
});
