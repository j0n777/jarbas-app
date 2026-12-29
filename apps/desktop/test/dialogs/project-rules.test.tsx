// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectRulesDialog, type ProjectRulesProps } from '../../src/renderer/dialogs/ProjectRules';
import type { RequestInput, Rpc } from '../../src/renderer/rpc';
import type { ProjectView } from '../../src/renderer/state/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const P1: ProjectView = { root: 'c:\\work\\app', displayRoot: 'C:\\Work\\App', realRoot: 'C:\\Work\\App', name: 'app', createdAt: 1 };

const T1 = new Date(2026, 10, 5, 14, 7).getTime();
const T2 = new Date(2026, 9, 21, 9, 30).getTime();
const learned = [
  { id: 'aaaa', kind: 'command_exact', value: 'pnpm test --filter api', createdAt: T1, origin: 'card' },
  { id: 'bbbb', kind: 'command_prefix', value: 'git status', createdAt: T2, origin: 'suggestion' },
  { id: 'cccc', kind: 'tool_domain', value: 'docs.python.org', createdAt: T2, origin: 'card' },
  { id: 'dddd', kind: 'mcp_tool', value: 'mcp__srv__lookup\u202e', createdAt: T2, origin: 'card' },
];

type Handler = (req: RequestInput) => unknown;
function fakeRpc(handler: Handler) {
  const calls: RequestInput[] = [];
  const rpc: Rpc = {
    request: vi.fn(async (req: RequestInput) => {
      calls.push(req);
      return handler(req);
    }),
    pickFolder: vi.fn(async () => undefined),
    dispose: () => {},
  };
  return { rpc, calls, of: (type: string) => calls.filter((c) => c.type === type) };
}
const flush = () => act(async () => {});
afterEach(() => cleanup());

function setup(over: { style?: string; handler?: Handler } = {}) {
  let rules = { allowCommands: ['pnpm lint'], learned: [...learned] };
  const f = fakeRpc(
    over.handler ??
      ((req) => {
        if (req.type === 'get_rules') return rules;
        if (req.type === 'get_permission_style') return over.style ?? 'balanced';
        if (req.type === 'set_permission_style') return req.style;
        if (req.type === 'remove_learned_rule') {
          rules = { ...rules, learned: rules.learned.filter((r) => r.id !== req.ruleId) };
          return rules;
        }
        return null;
      }),
  );
  const props: ProjectRulesProps = { projects: [P1], rpc: f.rpc, onClose: vi.fn() };
  const r = render(<ProjectRulesDialog {...props} />);
  return { ...r, ...f, props };
}
const pad = (n: number) => String(n).padStart(2, '0');
const fmt = (t: number) => {
  const d = new Date(t);
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

describe('Projetos -> Regras: regras aprendidas', () => {
  it('lists each learned rule with its kind, exact value, date and origin', async () => {
    setup();
    await flush();
    const list = screen.getByRole('list', { name: 'Regras aprendidas' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(4);
    expect(rows[0]!.textContent).toContain('comando exato');
    expect(rows[0]!.querySelector('code')!.textContent).toBe('pnpm test --filter api');
    expect(rows[0]!.textContent).toContain(fmt(T1));
    expect(rows[0]!.textContent).toContain('pelo cartão');
    expect(rows[1]!.textContent).toContain('comando com argumentos simples');
    expect(rows[1]!.textContent).toContain('pela sugestão');
    expect(rows[2]!.textContent).toContain('site');
    expect(rows[3]!.textContent).toContain('ferramenta MCP');
    // invisible characters are shown, never acted on
    expect(rows[3]!.querySelector('code')!.textContent).toBe('mcp__srv__lookup⟨U+202E⟩');
  });

  it('Remover sends remove_learned_rule with the project and the rule id, and the row goes away', async () => {
    const t = setup();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Remover regra aprendida pnpm test --filter api' }));
    await flush();
    expect(t.of('remove_learned_rule')).toEqual([{ type: 'remove_learned_rule', projectRoot: P1.root, ruleId: 'aaaa' }]);
    const rows = within(screen.getByRole('list', { name: 'Regras aprendidas' })).getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(rows.some((r) => r.textContent?.includes('pnpm test --filter api'))).toBe(false);
  });

  it('a failed removal keeps the row and says so', async () => {
    const t = setup({
      handler: (req) => {
        if (req.type === 'get_rules') return { allowCommands: [], learned };
        if (req.type === 'get_permission_style') return 'balanced';
        if (req.type === 'remove_learned_rule') throw new Error('regra não encontrada');
        return null;
      },
    });
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Remover regra aprendida git status' }));
    await flush();
    expect(t.of('remove_learned_rule')).toHaveLength(1);
    expect(within(screen.getByRole('list', { name: 'Regras aprendidas' })).getAllByRole('listitem')).toHaveLength(4);
    expect(screen.getByRole('alert').textContent).toMatch(/regra não encontrada/);
  });

  it('saving the manual list never sends the learned ones', async () => {
    const t = setup();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Remover pnpm lint' }));
    fireEvent.click(screen.getByRole('button', { name: 'Salvar' }));
    await flush();
    const sent = t.of('set_rules');
    expect(sent).toEqual([{ type: 'set_rules', projectRoot: P1.root, allowCommands: [] }]);
    expect(JSON.stringify(sent)).not.toContain('learned');
    expect(JSON.stringify(sent)).not.toContain('pnpm test');
  });

  it('removing a learned rule is not an unsaved change: Esc still closes at once', async () => {
    const t = setup();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Remover regra aprendida git status' }));
    await flush();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Fechar' })); // nothing unsaved: "Fechar", not "Cancelar"
    expect(t.props.onClose).toHaveBeenCalled();
  });

  it('Esc with an unsaved change asks first; "Descartar" closes', async () => {
    const t = setup();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Remover pnpm lint' }));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(t.props.onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Descartar' }));
    expect(t.props.onClose).toHaveBeenCalled();
  });

  it('an older daemon answer without learned rules still loads (rules written before)', async () => {
    setup({ handler: (req) => (req.type === 'get_rules' ? { allowCommands: ['pnpm test'] } : null) });
    await flush();
    expect(screen.getByText('Nenhuma regra aprendida ainda.')).toBeTruthy();
    expect(screen.getByRole('list', { name: 'Comandos liberados' }).textContent).toContain('pnpm test');
  });
});

describe('Projetos -> Regras: estilo de uso', () => {
  it('shows the saved style and the fixed sentence about autonomy', async () => {
    setup({ style: 'auto' });
    await flush();
    const select = screen.getByLabelText('Estilo de uso') as HTMLSelectElement;
    expect(select.value).toBe('auto');
    expect(screen.getByText('O estilo não muda o nível de autonomia.')).toBeTruthy();
    expect([...select.options].map((o) => o.textContent)).toEqual(['Eu decido, ele me avisa', 'Equilibrado (recomendado)', 'Mais automático']);
  });

  it('changing it sends set_permission_style and never set_autonomy', async () => {
    const t = setup();
    await flush();
    fireEvent.change(screen.getByLabelText('Estilo de uso'), { target: { value: 'decide' } });
    await flush();
    expect(t.of('set_permission_style')).toEqual([{ type: 'set_permission_style', style: 'decide' }]);
    expect(t.of('set_autonomy')).toEqual([]);
    expect((screen.getByLabelText('Estilo de uso') as HTMLSelectElement).value).toBe('decide');
  });

  it('a failed change goes back to the saved style and shows the error', async () => {
    setup({
      handler: (req) => {
        if (req.type === 'get_rules') return { allowCommands: [], learned: [] };
        if (req.type === 'get_permission_style') return 'balanced';
        if (req.type === 'set_permission_style') throw new Error('indisponível');
        return null;
      },
    });
    await flush();
    fireEvent.change(screen.getByLabelText('Estilo de uso'), { target: { value: 'auto' } });
    await flush();
    expect((screen.getByLabelText('Estilo de uso') as HTMLSelectElement).value).toBe('balanced');
    expect(screen.getByRole('alert').textContent).toMatch(/indisponível/);
  });
});
