// @vitest-environment jsdom
import type { McpState, McpTestResult } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionActions } from '../../src/renderer/connections/actions';
import { ConnectionsDialog } from '../../src/renderer/dialogs/Connections';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

const server = (over: Partial<McpState['servers'][number]> = {}): McpState['servers'][number] => ({
  id: 'spotify',
  transport: 'stdio',
  command: 'C:\\x\\node.exe',
  args: ['s.js'],
  enabled: false,
  allowedTools: [],
  secrets: { API_TOKEN: 'vazio' },
  state: 'desativado',
  createdAt: 1,
  ...over,
});
const state = (servers = [server()], over: Partial<McpState> = {}): McpState => ({ supported: true, servers, ...over });

function setup(initial: McpState = state(), test: McpTestResult = { tools: [{ name: 'list_items', description: 'Lista' }, { name: 'delete_item', description: 'Apaga' }], truncated: false }) {
  const actions: ConnectionActions = {
    list: vi.fn(async () => initial),
    add: vi.fn(async () => initial),
    update: vi.fn(async () => initial),
    remove: vi.fn(async () => state([])),
    setSecret: vi.fn(async () => initial),
    test: vi.fn(async () => test),
  };
  const onClose = vi.fn();
  render(<ConnectionsDialog actions={actions} onClose={onClose} trustedOnly={false} />);
  return { actions, onClose };
}

describe('ConnectionsDialog', () => {
  it('lists the connections with their state; secrets show only definido/vazio', async () => {
    setup(state([server({ secrets: { API_TOKEN: 'definido' }, enabled: true, state: 'pronto' })]));
    await flush();
    expect(screen.getByText('spotify')).toBeTruthy();
    expect(screen.getByText('pronta')).toBeTruthy();
    expect(screen.getByText(/API_TOKEN \(definido\)/)).toBeTruthy();
    const input = screen.getByLabelText('Segredo API_TOKEN') as HTMLInputElement;
    expect(input.type).toBe('password');
    expect(input.value).toBe('');
  });

  it('a secret goes out once through the password field and the field is cleared', async () => {
    const { actions } = setup();
    await flush();
    const input = screen.getByLabelText('Segredo API_TOKEN') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'sk-123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar' }));
    await flush();
    expect(actions.setSecret).toHaveBeenCalledWith('spotify', 'API_TOKEN', 'sk-123');
    expect((screen.getByLabelText('Segredo API_TOKEN') as HTMLInputElement).value).toBe('');
    expect(document.body.textContent).not.toContain('sk-123');
  });

  it('Testar shows the tools; "sempre permitir" is a per-tool toggle and the read-only ones can be marked together', async () => {
    const { actions } = setup();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Testar' }));
    await flush();
    expect(screen.getByText('Apaga')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: /delete_item/ }));
    await flush();
    expect(actions.update).toHaveBeenLastCalledWith('spotify', { allowedTools: ['delete_item'] });
    fireEvent.click(screen.getByRole('button', { name: 'Marcar só as de leitura' }));
    await flush();
    expect(actions.update).toHaveBeenLastCalledWith('spotify', { allowedTools: ['list_items'] });
  });

  it('enable/disable and a removal that needs a second click', async () => {
    const { actions } = setup();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Ativar' }));
    await flush();
    expect(actions.update).toHaveBeenCalledWith('spotify', { enabled: true });
    fireEvent.click(screen.getByRole('button', { name: 'Remover' }));
    expect(actions.remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar remoção' }), { detail: 0 }); // a keyboard "click" does not remove
    expect(actions.remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar remoção' }), { detail: 1 });
    await flush();
    expect(actions.remove).toHaveBeenCalledWith('spotify');
  });

  it('the removal confirmation ignores a synthetic (untrusted) click', async () => {
    const actions: ConnectionActions = { list: vi.fn(async () => state()), add: vi.fn(), update: vi.fn(), remove: vi.fn(async () => state([])), setSecret: vi.fn(), test: vi.fn() };
    render(<ConnectionsDialog actions={actions} onClose={() => {}} />);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Remover' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar remoção' }));
    await flush();
    expect(actions.remove).not.toHaveBeenCalled();
  });

  it('explains why connections are unavailable when the CLI cannot gate them', async () => {
    setup(state([server({ state: 'indisponivel' })], { supported: false, reason: 'Seu Claude está desatualizado' }));
    await flush();
    expect(screen.getByRole('note').textContent).toBe('Seu Claude está desatualizado');
    expect(screen.getByText(/--permission-prompt-tool/).closest('details')!.open).toBe(false);
    expect(screen.getByText('indisponível neste Claude')).toBeTruthy();
  });

  it('adds a connection with the program, one argument per line and the secret names; only presets with a real program are listed (no Spotify)', async () => {
    const { actions } = setup(state([]));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Adicionar conexão' }));
    expect(screen.queryByRole('option', { name: 'Spotify' })).toBeNull();
    expect(screen.getByRole('option', { name: 'Google Agenda e Gmail (só leitura)' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/^Nome \(/), { target: { value: 'agenda' } });
    fireEvent.change(screen.getByLabelText(/^Programa/), { target: { value: 'C:\\x\\node.exe' } });
    fireEvent.change(screen.getByLabelText(/^Opções/), { target: { value: 'a.js\n--flag' } });
    fireEvent.change(screen.getByLabelText(/^Nomes das variáveis/), { target: { value: 'TOKEN, OTHER' } });
    fireEvent.click(screen.getByRole('button', { name: 'Adicionar' }));
    await flush();
    expect(actions.add).toHaveBeenCalledWith({ name: 'agenda', transport: 'stdio', command: 'C:\\x\\node.exe', args: ['a.js', '--flag'], envNames: ['TOKEN', 'OTHER'] });
  });

  it('one screen: Adicionar tests the new connection at once, pre-marks the read-only tools as "sempre permitir" and leaves "Ativar" to the user', async () => {
    const added = state([server({ id: 'agenda' })]);
    const actions: ConnectionActions = {
      list: vi.fn(async () => state([])),
      add: vi.fn(async () => added),
      update: vi.fn(async (_id: string, patch) => state([server({ id: 'agenda', ...('allowedTools' in patch ? { allowedTools: patch.allowedTools ?? [] } : {}) })])),
      remove: vi.fn(),
      setSecret: vi.fn(),
      test: vi.fn(async () => ({ tools: [{ name: 'list_items', description: 'Lista' }, { name: 'delete_item', description: 'Apaga' }, { name: 'get_event', description: 'Lê' }], truncated: false })),
    };
    render(<ConnectionsDialog actions={actions} onClose={() => {}} trustedOnly={false} />);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Adicionar conexão' }));
    fireEvent.change(screen.getByLabelText(/^Nome \(/), { target: { value: 'agenda' } });
    fireEvent.change(screen.getByLabelText(/^Programa/), { target: { value: 'node' } });
    fireEvent.click(screen.getByRole('button', { name: 'Adicionar' }));
    await flush();
    await flush();
    expect(actions.test).toHaveBeenCalledWith('agenda');
    expect(actions.update).toHaveBeenCalledTimes(1);
    expect(actions.update).toHaveBeenCalledWith('agenda', { allowedTools: ['list_items', 'get_event'] });
    expect(screen.getByText('Apaga')).toBeTruthy();
    expect((screen.getByRole('checkbox', { name: /delete_item/ }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole('checkbox', { name: /list_items/ }) as HTMLInputElement).checked).toBe(true);
    // nothing was turned on by itself
    expect(actions.update).not.toHaveBeenCalledWith('agenda', { enabled: true });
    expect(screen.getByRole('button', { name: 'Ativar' })).toBeTruthy();
  });

  it('marking tools never locks the dialog: other buttons stay usable while the update is in flight, and quick marks lose nothing', async () => {
    let release!: (v: McpState) => void;
    const initial = state([server({ secrets: {}, allowedTools: ['list_items'] })]);
    const actions: ConnectionActions = {
      list: vi.fn(async () => initial),
      add: vi.fn(),
      update: vi.fn(() => new Promise<McpState>((r) => (release = r))),
      remove: vi.fn(),
      setSecret: vi.fn(),
      test: vi.fn(async () => ({ tools: [{ name: 'list_items', description: '' }, { name: 'delete_item', description: '' }, { name: 'get_event', description: '' }], truncated: false })),
    };
    render(<ConnectionsDialog actions={actions} onClose={() => {}} trustedOnly={false} />);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Testar' }));
    await flush();
    fireEvent.click(screen.getByRole('checkbox', { name: /delete_item/ }));
    await flush();
    // in flight: the checkbox shows the mark at once, nothing else is disabled
    expect((screen.getByRole('checkbox', { name: /delete_item/ }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('checkbox', { name: /get_event/ }) as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByRole('button', { name: 'Fechar' }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole('button', { name: 'Adicionar conexão' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole('checkbox', { name: /get_event/ }));
    release(initial);
    await flush();
    await flush();
    expect(actions.update).toHaveBeenLastCalledWith('spotify', { allowedTools: ['list_items', 'delete_item', 'get_event'] });
  });

  it('the dialog uses the shared dialog buttons (jdlg-btn)', async () => {
    setup();
    await flush();
    const plain = [...document.querySelectorAll('button')].filter((b) => !b.className.includes('jdlg-btn') && !b.hasAttribute('data-modal-close'));
    expect(plain.map((b) => b.textContent)).toEqual([]);
  });

  it('erasing a secret takes two real clicks', async () => {
    const { actions } = setup(state([server({ secrets: { API_TOKEN: 'definido' } })]));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Apagar' }));
    expect(actions.setSecret).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar: apagar' }), { detail: 0 });
    expect(actions.setSecret).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar: apagar' }), { detail: 1 });
    await flush();
    expect(actions.setSecret).toHaveBeenCalledWith('spotify', 'API_TOKEN', '');
  });

  it('the whole command is on screen while adding and before "Ativar"; it closes once the connection is on', async () => {
    const long = 'x'.repeat(500);
    setup(state([server({ args: [long] }), server({ id: 'ligada', enabled: true, state: 'pronto', secrets: {} })]));
    await flush();
    const [off, on] = screen.getAllByText('Detalhes').map((x) => x.closest('details')!);
    expect(off!.open).toBe(true);
    expect(off!.textContent).toContain(`C:\\x\\node.exe ${long}`);
    expect(on!.open).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Adicionar conexão' }));
    fireEvent.change(screen.getByLabelText(/^Modelo/), { target: { value: 'google-agenda' } });
    expect(screen.getByText('uvx workspace-mcp==2.8.0 --tools gmail calendar --read-only')).toBeTruthy();
    expect(screen.getByText('Avançado').closest('details')!.open).toBe(false);
  });

  it('the Google preset fills the read-only workspace-mcp launch and its two secret names', async () => {
    const { actions } = setup(state([]));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Adicionar conexão' }));
    fireEvent.change(screen.getByLabelText(/^Modelo/), { target: { value: 'google-agenda' } });
    fireEvent.click(screen.getByRole('button', { name: 'Adicionar' }));
    await flush();
    expect(actions.add).toHaveBeenCalledWith(
      expect.objectContaining({
        transport: 'stdio',
        command: 'uvx',
        args: ['workspace-mcp==2.8.0', '--tools', 'gmail', 'calendar', '--read-only'],
        envNames: ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET'],
      }),
    );
  });

  it('shows a refusal from the daemon as an alert', async () => {
    const { actions } = setup();
    await flush();
    (actions.update as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('conexão não encontrada'));
    fireEvent.click(screen.getByRole('button', { name: 'Ativar' }));
    await flush();
    expect(screen.getByRole('alert').textContent).toContain('conexão não encontrada');
  });
});
