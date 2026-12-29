// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { brainActions } from '../../src/renderer/brain/actions';
import { API_BRAIN_NOTICE, BRAIN_INVALID_NOTICE, BrainDialog } from '../../src/renderer/dialogs/Brain';
import type { Rpc } from '../../src/renderer/rpc';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

const KEY = 'sk-dialog-SECRET-0123456789';
const IDS = ['openrouter', 'openai', 'gemini', 'opencode-zen', 'opencode-go', 'custom'] as const;

type Req = Record<string, any> & { type: string };

/** A tiny daemon: settings in memory, the answers shaped like the real ones (never a key value). */
function setup(over: { provider?: string; keys?: string[]; models?: Record<string, string>; handler?: (req: Req) => unknown | Promise<unknown> } = {}) {
  const state = {
    provider: over.provider ?? 'claude',
    customUrl: '',
    claudeModel: 'sonnet',
    models: { ...(over.models ?? {}) } as Record<string, string>,
    keys: new Set<string>(over.keys ?? []),
  };
  const view = () => ({
    provider: state.provider,
    customUrl: state.customUrl,
    apis: IDS.map((p) => ({ provider: p, model: state.models[p] ?? '', keySet: state.keys.has(p) })),
  });
  const request = vi.fn(async (req: Req) => {
    const custom = await over.handler?.(req);
    if (custom !== undefined) return custom;
    switch (req.type) {
      case 'get_brain_model':
        return state.claudeModel;
      case 'set_brain_model':
        state.claudeModel = req.model;
        return state.claudeModel;
      case 'get_brain_settings':
        return view();
      case 'set_brain_settings':
        if (req.provider !== undefined) state.provider = req.provider;
        if (req.apiModel !== undefined) state.models[req.apiModel.provider] = req.apiModel.model;
        if (req.customUrl !== undefined) state.customUrl = req.customUrl;
        return view();
      case 'brain_set_key':
        if (req.value === '') state.keys.delete(req.provider);
        else state.keys.add(req.provider);
        return view();
      case 'brain_test':
        return { ok: true, models: ['m-a', 'm-b'], modelKnown: false, toolsSupported: false };
      default:
        throw new Error(`unexpected ${req.type}`);
    }
  });
  const rpc = { request, pickFolder: vi.fn(), dispose: vi.fn() } as unknown as Rpc;
  render(<BrainDialog actions={brainActions(rpc)} onClose={vi.fn()} />);
  return { request, state };
}
const providerSelect = () => screen.getByRole('combobox', { name: 'Provedor' }) as HTMLSelectElement;
const keyInput = () => screen.getByLabelText('Chave da API') as HTMLInputElement;
const calls = (request: ReturnType<typeof setup>['request'], type: string) => request.mock.calls.map((c) => c[0]).filter((r) => r.type === type);

describe('BrainDialog', () => {
  it('lists the providers and starts on what the daemon reports', async () => {
    const { request } = setup({ provider: 'claude' });
    await flush();
    expect(request).toHaveBeenCalledWith({ type: 'get_brain_settings' });
    expect(providerSelect().value).toBe('claude');
    expect([...providerSelect().options].map((o) => o.text)).toEqual(['Claude (assinatura)', 'OpenRouter', 'OpenAI', 'Gemini (API)', 'opencode Zen', 'opencode Go', 'Personalizado']);
  });

  it('Claude: the old model selector, a change sends set_brain_model, and no API text', async () => {
    const { request } = setup({ provider: 'claude' });
    await flush();
    const model = screen.getByRole('combobox', { name: 'Modelo' }) as HTMLSelectElement;
    expect([...model.options].map((o) => o.text)).toEqual(['Sonnet (equilibrado, padrão)', 'Haiku (mais rápido)', 'Opus (mais forte, mais lento)', 'Padrão da assinatura']);
    fireEvent.change(model, { target: { value: 'opus' } });
    await flush();
    expect(request).toHaveBeenCalledWith({ type: 'set_brain_model', model: 'opus' });
    expect((screen.getByRole('combobox', { name: 'Modelo' }) as HTMLSelectElement).value).toBe('opus');
    expect(screen.queryByText(API_BRAIN_NOTICE)).toBeNull();
    expect(screen.queryByLabelText('Chave da API')).toBeNull();
  });

  it('choosing a provider is only a draft: nothing is sent and the active brain stays as it was', async () => {
    const { request } = setup();
    await flush();
    expect(screen.getByRole('status').textContent).toBe('Ativo agora: Claude (assinatura) · Sonnet');
    fireEvent.change(providerSelect(), { target: { value: 'openrouter' } });
    await flush();
    expect(calls(request, 'set_brain_settings')).toEqual([]);
    expect(providerSelect().value).toBe('openrouter');
    expect(screen.getByText('Ativo agora: Claude (assinatura) · Sonnet')).toBeTruthy();
    expect(screen.getByText(API_BRAIN_NOTICE)).toBeTruthy();
    expect(screen.getByText('Endereço: https://openrouter.ai/api/v1')).toBeTruthy();
    expect(screen.queryByLabelText('Endereço')).toBeNull();
  });

  it('"Usar este cérebro" stays off until the draft has a model and a saved key, and says what is missing', async () => {
    const use = () => screen.getByRole('button', { name: 'Usar este cérebro' }) as HTMLButtonElement;
    setup();
    await flush();
    fireEvent.change(providerSelect(), { target: { value: 'openrouter' } });
    await flush();
    expect(use().disabled).toBe(true);
    expect(screen.getByText('Falta escolher o modelo.')).toBeTruthy();
    const model = screen.getByLabelText('Modelo') as HTMLInputElement;
    fireEvent.change(model, { target: { value: 'openai/gpt-x' } });
    fireEvent.blur(model);
    await flush();
    expect(use().disabled).toBe(true);
    expect(screen.getByText('Falta salvar a chave da API.')).toBeTruthy();
    fireEvent.change(keyInput(), { target: { value: KEY } });
    fireEvent.click(screen.getByRole('button', { name: 'Salvar chave' }));
    await flush();
    expect(use().disabled).toBe(false);
    expect(screen.getByText('Pronto para usar.')).toBeTruthy();
  });

  it('"Usar este cérebro" is the only thing that makes the daemon switch, and the Ativo agora line follows', async () => {
    const { request, state } = setup({ keys: ['openrouter'], models: { openrouter: 'openai/gpt-x' } });
    await flush();
    fireEvent.change(providerSelect(), { target: { value: 'openrouter' } });
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Usar este cérebro' }));
    await flush();
    expect(calls(request, 'set_brain_settings')).toEqual([{ type: 'set_brain_settings', provider: 'openrouter' }]);
    expect(state.provider).toBe('openrouter');
    expect(screen.getByText('Ativo agora: OpenRouter · openai/gpt-x')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Usar este cérebro' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('a Personalizado on the own computer needs no key; an https one does', async () => {
    setup({ provider: 'claude', models: { custom: 'llama3' } });
    await flush();
    fireEvent.change(providerSelect(), { target: { value: 'custom' } });
    await flush();
    const url = screen.getByLabelText('Endereço') as HTMLInputElement;
    fireEvent.change(url, { target: { value: 'https://exemplo.com/v1' } });
    fireEvent.blur(url);
    await flush();
    expect((screen.getByRole('button', { name: 'Usar este cérebro' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(url, { target: { value: 'http://localhost:11434/v1' } });
    fireEvent.blur(url);
    await flush();
    expect((screen.getByRole('button', { name: 'Usar este cérebro' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('a Testar with the model empty prefills a model the provider lists (OpenRouter prefers a Sonnet or GPT one) and saves it, without activating', async () => {
    const { request, state } = setup({
      keys: ['openrouter'],
      handler: (req) => (req.type === 'brain_test' ? { ok: true, models: ['a/zzz', 'openai/gpt-4o', 'anthropic/claude-sonnet-4'], modelKnown: false, needsModel: true } : undefined),
    });
    await flush();
    fireEvent.change(providerSelect(), { target: { value: 'openrouter' } });
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Testar' }));
    await flush();
    expect((screen.getByLabelText('Modelo') as HTMLInputElement).value).toBe('anthropic/claude-sonnet-4');
    expect(calls(request, 'set_brain_settings')).toEqual([{ type: 'set_brain_settings', apiModel: { provider: 'openrouter', model: 'anthropic/claude-sonnet-4' } }]);
    expect(state.provider).toBe('claude');
    expect(screen.getByText(/modelo sugerido: anthropic\/claude-sonnet-4/)).toBeTruthy();
  });

  it('a Testar with a model already chosen never replaces it', async () => {
    const { request } = setup({ provider: 'openai', keys: ['openai'], models: { openai: 'gpt-x' } });
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Testar' }));
    await flush();
    expect((screen.getByLabelText('Modelo') as HTMLInputElement).value).toBe('gpt-x');
    expect(calls(request, 'set_brain_settings')).toEqual([]);
  });

  it('shows the notice of a repaired saved config', async () => {
    setup({
      handler: (req) =>
        req.type === 'get_brain_settings'
          ? { provider: 'claude', customUrl: '', apis: IDS.map((p) => ({ provider: p, model: '', keySet: false })), repaired: 'O cérebro voltou para o Claude: faltava o modelo do OpenRouter' }
          : undefined,
    });
    await flush();
    expect(screen.getByText('O cérebro voltou para o Claude: faltava o modelo do OpenRouter')).toBeTruthy();
  });

  it('Ativo agora names the Claude model whole, whatever its label looks like', async () => {
    setup({ handler: (req) => (req.type === 'get_brain_model' ? 'default' : undefined) });
    await flush();
    expect(screen.getByText('Ativo agora: Claude (assinatura) · Padrão da assinatura')).toBeTruthy();
  });

  it('the API notice says that switching providers sends the ongoing conversation to the new one', async () => {
    setup({ provider: 'openai' });
    await flush();
    expect(API_BRAIN_NOTICE).toContain('Ao trocar de provedor de API, a conversa em andamento é enviada ao novo provedor.');
    expect(screen.getByText(API_BRAIN_NOTICE)).toBeTruthy();
  });

  it('a corrupt stored provider is shown as such (no provider selected, the fixed error), and choosing Claude fixes it', async () => {
    let invalid = true;
    const { request } = setup({
      handler: (req) => {
        if (req.type === 'get_brain_settings' || req.type === 'set_brain_settings') {
          if (req.type === 'set_brain_settings') invalid = false;
          return { provider: req.provider ?? 'claude', customUrl: '', apis: IDS.map((p) => ({ provider: p, model: '', keySet: false })), ...(invalid ? { providerInvalid: true } : {}) };
        }
        return undefined;
      },
    });
    await flush();
    expect(providerSelect().value).toBe('');
    expect(screen.getByRole('alert').textContent).toBe(BRAIN_INVALID_NOTICE);
    expect(screen.queryByRole('combobox', { name: 'Modelo' })).toBeNull();
    fireEvent.change(providerSelect(), { target: { value: 'claude' } });
    await flush();
    expect(calls(request, 'set_brain_settings')).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Usar este cérebro' }));
    await flush();
    expect(calls(request, 'set_brain_settings')).toEqual([{ type: 'set_brain_settings', provider: 'claude' }]);
    expect(providerSelect().value).toBe('claude');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('Personalizado has an address field that saves on leaving it', async () => {
    const { request, state } = setup({ provider: 'custom' });
    await flush();
    const url = screen.getByLabelText('Endereço') as HTMLInputElement;
    fireEvent.change(url, { target: { value: 'http://localhost:11434/v1' } });
    fireEvent.blur(url);
    await flush();
    expect(calls(request, 'set_brain_settings')).toEqual([{ type: 'set_brain_settings', customUrl: 'http://localhost:11434/v1' }]);
    expect(state.customUrl).toBe('http://localhost:11434/v1');
  });

  it('the model saves on Enter and on leaving the field, once per change', async () => {
    const { request } = setup({ provider: 'openai' });
    await flush();
    const model = screen.getByLabelText('Modelo') as HTMLInputElement;
    fireEvent.change(model, { target: { value: 'gpt-x' } });
    fireEvent.keyDown(model, { key: 'Enter' });
    await flush();
    fireEvent.blur(model);
    await flush();
    expect(calls(request, 'set_brain_settings')).toEqual([{ type: 'set_brain_settings', apiModel: { provider: 'openai', model: 'gpt-x' } }]);
  });

  it('saving a key sends it once, clears the field and leaves no value on the screen', async () => {
    const { request } = setup({ provider: 'openai' });
    await flush();
    expect(screen.getByText('sem chave')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Salvar chave' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(keyInput(), { target: { value: KEY } });
    fireEvent.click(screen.getByRole('button', { name: 'Salvar chave' }));
    await flush();
    expect(calls(request, 'brain_set_key')).toEqual([{ type: 'brain_set_key', provider: 'openai', value: KEY }]);
    expect(keyInput().value).toBe('');
    expect(screen.getByText('chave definida')).toBeTruthy();
    expect(document.body.innerHTML).not.toContain(KEY);
    expect([...document.querySelectorAll('input')].some((i) => i.value.includes(KEY))).toBe(false);
    expect(keyInput().type).toBe('password');
    expect(keyInput().autocomplete).toBe('off');
  });

  it('Remover chave clears it', async () => {
    const { request } = setup({ provider: 'openai', keys: ['openai'] });
    await flush();
    expect(screen.getByText('chave definida')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remover chave' }));
    await flush();
    expect(calls(request, 'brain_set_key')).toEqual([{ type: 'brain_set_key', provider: 'openai', value: '' }]);
    expect(screen.getByText('sem chave')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Remover chave' })).toBeNull();
  });

  it('Testar is off without a key (except Personalizado); its list fills the model suggestions and its warnings show', async () => {
    const { request } = setup({ provider: 'openai', models: { openai: 'gpt-x' } });
    await flush();
    expect((screen.getByRole('button', { name: 'Testar' }) as HTMLButtonElement).disabled).toBe(true);
    cleanup();

    setup({ provider: 'openai', keys: ['openai'], models: { openai: 'gpt-x' } });
    await flush();
    const testButton = screen.getByRole('button', { name: 'Testar' }) as HTMLButtonElement;
    expect(testButton.disabled).toBe(false);
    fireEvent.click(testButton);
    await flush();
    expect(screen.getByText('ok, 2 modelos')).toBeTruthy();
    expect(screen.getByText('o modelo gpt-x não está na lista')).toBeTruthy();
    expect(screen.getByText('o modelo pode não aceitar ferramentas')).toBeTruthy();
    const options = [...document.querySelectorAll('datalist option')].map((o) => (o as HTMLOptionElement).value);
    expect(options).toEqual(['m-a', 'm-b']);
    void request;
    cleanup();

    setup({ provider: 'custom' });
    await flush();
    expect((screen.getByRole('button', { name: 'Testar' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows the daemon error (sanitized) and keeps the daemon value', async () => {
    setup({
      provider: 'openai',
      handler: (req) => {
        if (req.type === 'brain_set_key') throw new Error('o cofre de segredos do sistema não está disponível; o segredo não foi guardado');
        return undefined;
      },
    });
    await flush();
    fireEvent.change(keyInput(), { target: { value: KEY } });
    fireEvent.click(screen.getByRole('button', { name: 'Salvar chave' }));
    await flush();
    expect(screen.getByRole('alert').textContent).toContain('cofre de segredos');
    expect(screen.getByText('sem chave')).toBeTruthy();
    expect(document.body.innerHTML).not.toContain(KEY);
  });

  it('shows the error when the load fails', async () => {
    setup({
      handler: (req) => {
        if (req.type === 'get_brain_settings') throw new Error('sem daemon');
        return undefined;
      },
    });
    await flush();
    expect(screen.getByRole('alert').textContent).toContain('sem daemon');
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('"Tentar de novo" reads the settings again after a failed load', async () => {
    let fail = true;
    const { request } = setup({
      handler: (req) => {
        if (req.type === 'get_brain_settings' && fail) throw new Error('sem daemon');
        return undefined;
      },
    });
    await flush();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Tentar de novo' }));
    await flush();
    expect(calls(request, 'get_brain_settings')).toHaveLength(2);
    expect(providerSelect().value).toBe('claude');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Tentar de novo' })).toBeNull();
  });

  it('a test that fails says so beside "Testar", and a new test clears it', async () => {
    let fail = true;
    setup({
      provider: 'openai',
      keys: ['openai'],
      models: { openai: 'm-a' },
      handler: (req) => {
        if (req.type === 'brain_test' && fail) throw new Error('não consegui falar com o provedor');
        return undefined;
      },
    });
    await flush();
    const button = screen.getByRole('button', { name: 'Testar' });
    fireEvent.click(button);
    await flush();
    expect(screen.getByRole('alert').textContent).toContain('não consegui falar com o provedor');
    expect(screen.getByRole('alert').closest('.jb-test')).toBe(button.parentElement);
    fail = false;
    fireEvent.click(button);
    await flush();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('ok, 2 modelos')).toBeTruthy();
  });

  it('the API form goes address, key, test, model, use', async () => {
    setup({ provider: 'custom' });
    await flush();
    const order = [screen.getByLabelText('Endereço'), screen.getByLabelText('Chave da API'), screen.getByRole('button', { name: 'Testar' }), screen.getByLabelText('Modelo'), screen.getByRole('button', { name: 'Usar este cérebro' })];
    for (let i = 1; i < order.length; i++) expect(order[i - 1]!.compareDocumentPosition(order[i]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText(API_BRAIN_NOTICE)).toBeTruthy();
  });
});
