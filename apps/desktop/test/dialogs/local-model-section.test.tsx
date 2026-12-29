// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { brainActions } from '../../src/renderer/brain/actions';
import { BrainDialog } from '../../src/renderer/dialogs/Brain';
import { LOADING_MODEL, LocalModelSection, NO_MODEL_FITS, UNFILTERED_WARNING, hardwareLine, useLocalModelView } from '../../src/renderer/dialogs/LocalModel';
import { createLocalModelPrefs, type LocalModelPrefs } from '../../src/renderer/local-model/prefs';
import type { Rpc } from '../../src/renderer/rpc';
import type { JarbasApi, LocalModelView, MainToRenderer, RendererToMain } from '../../src/shared/ipc';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

const GB = 1024 ** 3;
const card = (over: Partial<LocalModelView['cards'][number]> = {}): LocalModelView['cards'][number] => ({
  tag: 'rapido', id: 'qwen3.5-4b-q4km', label: 'Qwen3.5 4B (Q4_K_M)', params: '4B', modelBytes: 2.6 * GB, runtimeBytes: 0.7 * GB, fit: 'gpu', reason: 'Mais leve e rápido: usa cerca de 3,0 GB e cabe na placa de vídeo junto com a voz.', unfiltered: false, host: 'huggingface.co', installed: false, ...over,
});
const view = (over: Partial<LocalModelView> = {}): LocalModelView => ({
  hardware: { gpu: 'GTX 1080', vramTotalMb: 8192, vramFreeMb: 7000, ramTotalMb: 16384, ramFreeMb: 9000 },
  cards: [card(), card({ tag: 'equilibrado', id: 'qwen3.5-9b-q4km', label: 'Qwen3.5 9B', modelBytes: 5.3 * GB, fit: 'gpu_sem_voz' }), card({ tag: 'qualidade', id: 'gemma-4-12b-q4_0', label: 'Gemma 4 12B (QAT)', modelBytes: 6.5 * GB, fit: 'cpu' })],
  server: 'stopped',
  includeUnfiltered: false,
  refreshing: false,
  ...over,
});

function fakePrefs(initial: LocalModelView | undefined) {
  let current = initial;
  const subs = new Set<() => void>();
  const prefs: LocalModelPrefs = {
    getView: () => current,
    subscribe: (cb) => (subs.add(cb), () => subs.delete(cb)),
    refresh: vi.fn(),
    download: vi.fn(),
    cancel: vi.fn(),
    remove: vi.fn(),
    use: vi.fn(),
    setUnfiltered: vi.fn(),
  };
  return {
    prefs,
    push: (v: LocalModelView) => {
      current = v;
      act(() => subs.forEach((cb) => cb()));
    },
  };
}
function Host({ prefs }: { prefs: LocalModelPrefs }) {
  const v = useLocalModelView(prefs);
  return <LocalModelSection prefs={prefs} view={v} />;
}
const mount = (v: LocalModelView | undefined) => {
  const f = fakePrefs(v);
  render(<Host prefs={f.prefs} />);
  return f;
};
const cards = () => screen.getAllByRole('listitem').filter((li) => li.getAttribute('data-ui') === 'local-card');
const btn = (root: HTMLElement | undefined, name: string | RegExp) => within(root ?? document.body).getByRole('button', { name });

describe('Modelo local: the section', () => {
  it('asks main to read the hardware when it opens and says so while waiting', () => {
    const { prefs } = mount(undefined);
    expect(prefs.refresh).toHaveBeenCalledTimes(1);
    expect(screen.getByText('lendo o hardware…')).toBeTruthy();
    expect(screen.getByText('Modelo local', { selector: 'summary' })).toBeTruthy();
  });

  it('shows the hardware line: placa, memória de vídeo (livre de total) e RAM', () => {
    mount(view());
    expect(screen.getByText('Placa: GTX 1080 · memória de vídeo: 6,8 GB livres de 8,0 GB · memória (RAM): 16,0 GB')).toBeTruthy();
    expect(hardwareLine({ ramTotalMb: 8192, ramFreeMb: 4000 })).toBe('Placa de vídeo: não encontrada · memória (RAM): 8,0 GB');
    expect(hardwareLine({ gpu: 'Intel UHD', ramTotalMb: 8192, ramFreeMb: 4000 })).toBe('Placa: Intel UHD · memória de vídeo: não informada · memória (RAM): 8,0 GB');
  });

  it('up to three cards: rápido / equilibrado / qualidade, name, size, where it runs and the reason', () => {
    mount(view());
    const [a, b, c] = cards();
    expect(a!.textContent).toContain('Rápido');
    expect(a!.textContent).toContain('Qwen3.5 4B (Q4_K_M) · 2,6 GB');
    expect(a!.textContent).toContain('Roda na placa junto com a voz.');
    expect(a!.textContent).toContain('Mais leve e rápido: usa cerca de 3,0 GB');
    expect(b!.textContent).toContain('Equilibrado');
    expect(b!.textContent).toContain('Roda na placa, com a voz na CPU.');
    expect(c!.textContent).toContain('Qualidade');
    expect(c!.textContent).toContain('Roda só na CPU, mais lento.');
  });

  it('no model fits: says so, with the hardware still shown', () => {
    mount(view({ cards: [] }));
    expect(screen.getByText(NO_MODEL_FITS)).toBeTruthy();
    expect(NO_MODEL_FITS).toBe('nenhum modelo cabe nesta máquina');
    expect(screen.getByText(/Placa: GTX 1080/)).toBeTruthy();
  });

  it('Baixar asks ONE confirmation naming model, source host and size (and the runtime while it is missing); only then it downloads', () => {
    const { prefs } = mount(view());
    const first = cards()[0]!;
    fireEvent.click(btn(first, 'Baixar'));
    expect(prefs.download).not.toHaveBeenCalled();
    expect(within(first).getByText('Qwen3.5 4B (Q4_K_M) · huggingface.co · 2,6 GB + motor llama.cpp · github.com · 0,7 GB')).toBeTruthy();
    fireEvent.click(btn(first, 'Voltar'));
    expect(prefs.download).not.toHaveBeenCalled();
    expect(within(first).queryByText(/huggingface\.co/)).toBeNull();
    fireEvent.click(btn(first, 'Baixar'));
    fireEvent.click(btn(first, 'Confirmar download'));
    expect(prefs.download).toHaveBeenCalledTimes(1);
    expect(prefs.download).toHaveBeenCalledWith('qwen3.5-4b-q4km');
  });

  it('with the runtime already installed the confirmation names the model only', () => {
    mount(view({ cards: [card({ runtimeBytes: 0 })] }));
    fireEvent.click(btn(cards()[0]!, 'Baixar'));
    expect(screen.getByText('Qwen3.5 4B (Q4_K_M) · huggingface.co · 2,6 GB')).toBeTruthy();
  });

  it('downloading: progress and Cancelar on that card; the others cannot start another download', () => {
    const { prefs } = mount(view({ download: { id: 'qwen3.5-4b-q4km', receivedBytes: 1 * GB, totalBytes: 3.3 * GB } }));
    const [a, b] = cards();
    expect(within(a!).getByRole('progressbar', { name: 'Progresso do download' })).toBeTruthy();
    expect(within(a!).getByText('Baixando: 30% (1,0 GB de 3,3 GB)')).toBeTruthy();
    fireEvent.click(btn(a, 'Cancelar'));
    expect(prefs.cancel).toHaveBeenCalledTimes(1);
    expect((btn(b, 'Baixar') as HTMLButtonElement).disabled).toBe(true);
  });

  it('follows main: the progress moves with each state, and an installed card offers Usar and Remover', () => {
    const f = mount(view({ download: { id: 'qwen3.5-4b-q4km', receivedBytes: 0, totalBytes: 3.3 * GB } }));
    f.push(view({ download: { id: 'qwen3.5-4b-q4km', receivedBytes: 3.3 * GB, totalBytes: 3.3 * GB } }));
    expect(screen.getByText('Baixando: 100% (3,3 GB de 3,3 GB)')).toBeTruthy();
    f.push(view({ cards: [card({ installed: true, runtimeBytes: 0 })] }));
    const a = cards()[0]!;
    fireEvent.click(btn(a, 'Usar'));
    expect(f.prefs.use).toHaveBeenCalledWith('qwen3.5-4b-q4km');
    fireEvent.click(btn(a, 'Remover'));
    expect(f.prefs.remove).toHaveBeenCalledWith('qwen3.5-4b-q4km');
  });

  it('server starting: the waiting line, nothing else can be started', () => {
    mount(view({ cards: [card({ installed: true, runtimeBytes: 0 })], server: 'starting', modelId: 'qwen3.5-4b-q4km' }));
    expect(screen.getByText('carregando o modelo…, pode levar até 2 minutos')).toBeTruthy();
    expect(LOADING_MODEL).toBe('carregando o modelo…, pode levar até 2 minutos');
    expect((btn(cards()[0], 'Usar') as HTMLButtonElement).disabled).toBe(true);
  });

  it('in use: "Em uso agora." and Remover is off', () => {
    mount(view({ cards: [card({ installed: true, runtimeBytes: 0 })], server: 'ready', modelId: 'qwen3.5-4b-q4km', brainModelId: 'qwen3.5-4b-q4km' }));
    const a = cards()[0]!;
    expect(within(a).getByText('Em uso agora.')).toBeTruthy();
    expect(within(a).queryByRole('button', { name: 'Usar' })).toBeNull();
    expect((btn(a, 'Remover') as HTMLButtonElement).disabled).toBe(true);
  });

  it('failed: the detail and "tentar de novo", which uses the same model', () => {
    const { prefs } = mount(view({ cards: [card({ installed: true, runtimeBytes: 0 })], server: 'failed', modelId: 'qwen3.5-4b-q4km', serverDetail: 'O modelo não carregou em 180 s.\nggml_cuda_init: failed' }));
    const box = screen.getByRole('alert', {}) as HTMLElement;
    expect(box.textContent).toContain('O modelo local não iniciou.');
    expect(box.textContent).toContain('O modelo não carregou em 180 s.');
    expect(box.textContent).toContain('ggml_cuda_init: failed');
    fireEvent.click(btn(box, 'tentar de novo'));
    expect(prefs.use).toHaveBeenCalledWith('qwen3.5-4b-q4km');
  });

  it('an error line from main (disk, hash, ...) is shown', () => {
    mount(view({ error: 'Espaço insuficiente em disco: o download precisa de 4,0 GB livres e há 1,0 GB.' }));
    expect(screen.getByText('Espaço insuficiente em disco: o download precisa de 4,0 GB livres e há 1,0 GB.')).toBeTruthy();
  });

  it('"mostrar modelos sem filtro": the checkbox sends a boolean; the warning line is always there; an unfiltered card is marked', () => {
    const { prefs } = mount(view({ cards: [card({ unfiltered: true, label: 'Huihui Qwen3.5 4B sem filtro' })] }));
    expect(screen.getByText(UNFILTERED_WARNING)).toBeTruthy();
    expect(UNFILTERED_WARNING).toBe('modelos sem filtro respondem sem as recusas do original; os cartões e cliques do Jarbas continuam valendo');
    expect(cards()[0]!.textContent).toContain('sem filtro');
    const box = screen.getByRole('checkbox', { name: /mostrar modelos sem filtro/ }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    expect(prefs.setUnfiltered).toHaveBeenCalledWith(true);
  });

  it('a hostile model name is shown as text only (control characters removed)', () => {
    mount(view({ cards: [card({ label: 'Mod\u001b[31melo\u0007 <img src=x onerror=alert(1)>' })] }));
    const a = cards()[0]!;
    expect(a.querySelector('img')).toBeNull();
    expect(a.textContent).not.toContain('\u001b');
  });
});

describe('createLocalModelPrefs: only ids and booleans cross to main', () => {
  it('follows local_model_state and sends the six messages', () => {
    const sent: RendererToMain[] = [];
    const listeners = new Set<(m: MainToRenderer) => void>();
    const api = { send: (m: RendererToMain) => void sent.push(m), on: (cb: (m: MainToRenderer) => void) => (listeners.add(cb), () => listeners.delete(cb)) } as unknown as JarbasApi;
    const p = createLocalModelPrefs(api);
    const seen = vi.fn();
    p.subscribe(seen);
    expect(p.getView()).toBeUndefined();
    const v = view();
    listeners.forEach((cb) => cb({ type: 'local_model_state', state: v }));
    listeners.forEach((cb) => cb({ type: 'conn', state: 'open' } as MainToRenderer));
    expect(p.getView()).toBe(v);
    expect(seen).toHaveBeenCalledTimes(1);
    p.refresh();
    p.download('a');
    p.cancel();
    p.remove('b');
    p.use('c');
    p.setUnfiltered(true);
    expect(sent).toEqual([
      { type: 'local_model_refresh' },
      { type: 'local_model_download', id: 'a' },
      { type: 'local_model_cancel' },
      { type: 'local_model_remove', id: 'b' },
      { type: 'local_model_use', id: 'c' },
      { type: 'local_model_unfiltered', on: true },
    ]);
  });
});

// ---- inside the Cérebro dialog ----
type Req = Record<string, any> & { type: string };
function brainDialog(opts: { customUrl?: string; profile?: 'compact' | 'full'; provider?: string; withLocal?: boolean } = {}) {
  const state = { provider: opts.provider ?? 'claude', customUrl: opts.customUrl ?? '', profile: opts.profile as string | undefined, model: opts.provider === 'custom' ? 'jarbas-local' : '' };
  const settings = () => ({
    provider: state.provider,
    customUrl: state.customUrl,
    ...(state.profile ? { profile: state.profile } : {}),
    apis: ['openrouter', 'openai', 'gemini', 'opencode-zen', 'opencode-go', 'custom'].map((p) => ({ provider: p, model: p === 'custom' ? state.model : '', keySet: false })),
  });
  const request = vi.fn(async (req: Req) => {
    switch (req.type) {
      case 'get_brain_model':
        return 'sonnet';
      case 'get_brain_settings':
        return settings();
      case 'set_brain_settings':
        if (req.profile !== undefined) state.profile = req.profile;
        return settings();
      case 'get_router_settings':
        throw new Error('sem roteador');
      default:
        throw new Error(`unexpected ${req.type}`);
    }
  });
  const rpc = { request, pickFolder: vi.fn(), dispose: vi.fn() } as unknown as Rpc;
  const f = fakePrefs(view());
  render(<BrainDialog actions={brainActions(rpc)} onClose={vi.fn()} {...(opts.withLocal === false ? {} : { localModel: f.prefs })} />);
  return { request, state, ...f };
}

describe('Cérebro dialog with the Modelo local section', () => {
  const box = () => screen.getByText('Modelo local', { selector: 'summary' }).closest('details')!;

  it('"Modelo local" starts closed when nothing is going on there', async () => {
    brainDialog();
    await flush();
    expect(box().open).toBe(false);
  });

  it('shows the section when the host wires it, and not otherwise', async () => {
    brainDialog();
    await flush();
    expect(screen.getByText('Modelo local', { selector: 'summary' })).toBeTruthy();
    cleanup();
    brainDialog({ withLocal: false });
    await flush();
    expect(screen.queryByText('Modelo local', { selector: 'summary' })).toBeNull();
  });

  it('"Modo" shows only with Personalizado on a local address, and sets the profile', async () => {
    const t = brainDialog({ provider: 'custom', customUrl: 'http://127.0.0.1:8090/v1' });
    await flush();
    const sel = screen.getByRole('combobox', { name: 'Modo' }) as HTMLSelectElement;
    expect([...sel.options].map((o) => o.text)).toEqual(['Leve (rápido, só conversa e leitura)', 'Completo (tudo, lento em modelo pequeno)']);
    expect(sel.value).toBe('compact');
    fireEvent.change(sel, { target: { value: 'full' } });
    await flush();
    expect(t.request).toHaveBeenCalledWith({ type: 'set_brain_settings', profile: 'full' });
    expect((screen.getByRole('combobox', { name: 'Modo' }) as HTMLSelectElement).value).toBe('full');
  });

  it('"Modo" is hidden for a remote address and for other providers', async () => {
    brainDialog({ provider: 'custom', customUrl: 'https://api.example.com/v1' });
    await flush();
    expect(screen.queryByRole('combobox', { name: 'Modo' })).toBeNull();
    cleanup();
    brainDialog({ provider: 'claude', customUrl: 'http://127.0.0.1:8090/v1' });
    await flush();
    expect(screen.queryByRole('combobox', { name: 'Modo' })).toBeNull();
  });

  it('when main makes the local model the brain, the dialog reads the brain again ("Ativo agora")', async () => {
    const t = brainDialog();
    await flush();
    expect(document.querySelector('[data-ui="brain-active"]')?.textContent).toContain('Claude (assinatura)');
    t.state.provider = 'custom';
    t.state.model = 'jarbas-local';
    t.state.customUrl = 'http://127.0.0.1:41234/v1';
    t.push(view({ server: 'ready', modelId: 'qwen3.5-4b-q4km', brainModelId: 'qwen3.5-4b-q4km', cards: [card({ installed: true, runtimeBytes: 0 })] }));
    await flush();
    expect(document.querySelector('[data-ui="brain-active"]')?.textContent).toBe('Ativo agora: Personalizado · jarbas-local');
  });
});
