// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { brainActions } from '../../src/renderer/brain/actions';
import { BrainDialog, ROUTER_PRIVACY_NOTICE } from '../../src/renderer/dialogs/Brain';
import type { Rpc } from '../../src/renderer/rpc';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

const IDS = ['openrouter', 'openai', 'gemini', 'opencode-zen', 'opencode-go', 'custom'] as const;
type Req = Record<string, any> & { type: string };

interface RouterState {
  enabled: boolean;
  keySet: boolean;
  threshold: number;
  quickModel: string;
  dailyCapUsd: number;
  spentTodayUsd: number;
  decisions: { tier?: string; action?: string; risk: string; outcome: string; reason?: string; at: number }[];
}

function setup(over: Partial<RouterState> = {}, routerFails?: string) {
  const router: RouterState = { enabled: false, keySet: true, threshold: 0.8, quickModel: '', dailyCapUsd: 0.1, spentTodayUsd: 0.0123, decisions: [], ...over };
  const request = vi.fn(async (req: Req) => {
    switch (req.type) {
      case 'get_brain_model':
        return 'sonnet';
      case 'get_brain_settings':
        return { provider: 'claude', customUrl: '', apis: IDS.map((p) => ({ provider: p, model: '', keySet: false })) };
      case 'brain_test':
        return { ok: true, models: ['vendor/cheap:free', 'vendor/other'], modelKnown: false };
      case 'get_router_settings':
        if (routerFails) throw new Error(routerFails);
        return { ...router };
      case 'set_router_settings': {
        const { type: _t, ...patch } = req;
        if (patch.threshold !== undefined && (patch.threshold < 0.5 || patch.threshold > 0.99)) throw new Error('limiar fora da faixa (0,5 a 0,99)');
        if (patch.dailyCapUsd !== undefined && patch.dailyCapUsd > 100) throw new Error('teto fora da faixa');
        Object.assign(router, patch);
        return { ...router };
      }
      default:
        throw new Error(`unexpected ${req.type}`);
    }
  });
  const rpc = { request, pickFolder: vi.fn(), dispose: vi.fn() } as unknown as Rpc;
  render(<BrainDialog actions={brainActions(rpc)} onClose={vi.fn()} />);
  return { request, router };
}
const sets = (request: ReturnType<typeof setup>['request']) => request.mock.calls.map((c) => c[0]).filter((r) => r.type === 'set_router_settings');

describe('BrainDialog: Roteador (Jev)', () => {
  it('shows the section off by default, with the privacy line, the quick-model hint and today spend', async () => {
    setup();
    await flush();
    expect(screen.getByText('Roteador (Jev)', { selector: 'summary' }).closest('details')!.open).toBe(false);
    expect((screen.getByLabelText(/Ligar o roteador/) as HTMLInputElement).checked).toBe(false);
    expect(screen.getByText(ROUTER_PRIVACY_NOTICE)).toBeTruthy();
    expect(ROUTER_PRIVACY_NOTICE).toContain('enviado ao OpenRouter');
    expect((screen.getByLabelText('Modelo rápido') as HTMLInputElement).value).toBe('');
    expect(screen.getByText('sem modelo rápido: perguntas simples vão para o cérebro')).toBeTruthy();
    expect(screen.getByText(/Gasto de hoje: US\$ 0,0123/)).toBeTruthy();
  });

  it('the section opens by itself when the router is on', async () => {
    setup({ enabled: true });
    await flush();
    expect(screen.getByText('Roteador (Jev)', { selector: 'summary' }).closest('details')!.open).toBe(true);
  });

  it('turning it on sends only {enabled: true}', async () => {
    const { request } = setup();
    await flush();
    fireEvent.click(screen.getByLabelText(/Ligar o roteador/));
    await flush();
    expect(sets(request)).toEqual([{ type: 'set_router_settings', enabled: true }]);
    expect((screen.getByLabelText(/Ligar o roteador/) as HTMLInputElement).checked).toBe(true);
  });

  it('without an OpenRouter key it cannot be turned on, and says why', async () => {
    const { request } = setup({ keySet: false });
    await flush();
    expect((screen.getByLabelText(/Ligar o roteador/) as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText(/Precisa da chave do OpenRouter/)).toBeTruthy();
    expect(sets(request)).toEqual([]);
  });

  it('the threshold is three presets (Equilibrado 0,8 is the default), not a free number', async () => {
    const { request } = setup();
    await flush();
    const th = screen.getByLabelText('Confiança para agir') as HTMLSelectElement;
    expect([...th.options].map((o) => o.text)).toEqual(['Cauteloso (0,9)', 'Equilibrado (0,8) · padrão', 'Solto (0,7)']);
    expect(th.value).toBe('0.8');
    fireEvent.change(th, { target: { value: '0.7' } });
    await flush();
    expect(sets(request)).toEqual([{ type: 'set_router_settings', threshold: 0.7 }]);
    expect((screen.getByLabelText('Confiança para agir') as HTMLSelectElement).value).toBe('0.7');
  });

  it('a stored value that is not a preset is shown as Personalizado instead of being lost', async () => {
    setup({ threshold: 0.85 });
    await flush();
    const th = screen.getByLabelText('Confiança para agir') as HTMLSelectElement;
    expect(th.value).toBe('0.85');
    expect([...th.options].map((o) => o.text)).toContain('Personalizado (0,85)');
  });

  it('with no quick model it offers the OpenRouter list and picking one saves it (and the hint goes away)', async () => {
    const { request } = setup();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Escolher da lista do OpenRouter' }));
    await flush();
    const list = screen.getByLabelText('Modelos do OpenRouter') as HTMLSelectElement;
    expect([...list.options].map((o) => o.text)).toEqual(['escolha um modelo…', 'vendor/cheap:free', 'vendor/other']);
    fireEvent.change(list, { target: { value: 'vendor/cheap:free' } });
    await flush();
    expect(sets(request)).toEqual([{ type: 'set_router_settings', quickModel: 'vendor/cheap:free' }]);
    expect(screen.queryByText('sem modelo rápido: perguntas simples vão para o cérebro')).toBeNull();
  });

  it('quick model and daily cap save on leaving the field; a refusal shows the daemon text and restores the field', async () => {
    const { request } = setup();
    await flush();
    const q = screen.getByLabelText('Modelo rápido') as HTMLInputElement;
    fireEvent.change(q, { target: { value: ' vendor/cheap:free ' } });
    fireEvent.blur(q);
    await flush();
    const cap = screen.getByLabelText(/Teto por dia/) as HTMLInputElement;
    fireEvent.change(cap, { target: { value: '0.25' } });
    fireEvent.blur(cap);
    await flush();
    expect(sets(request)).toEqual([
      { type: 'set_router_settings', quickModel: 'vendor/cheap:free' },
      { type: 'set_router_settings', dailyCapUsd: 0.25 },
    ]);
    fireEvent.change(cap, { target: { value: '500' } });
    fireEvent.blur(cap);
    await flush();
    expect(screen.getByRole('alert').textContent).toContain('teto fora da faixa');
    expect((screen.getByLabelText(/Teto por dia/) as HTMLInputElement).value).toBe('0.25');
  });

  it('lists the last decisions as codes, newest first', async () => {
    setup({
      decisions: [
        { tier: 'rapido', risk: 'baixo', outcome: 'quick', at: 1 },
        { tier: 'trabalho', action: 'computador', risk: 'alto', outcome: 'brain', reason: 'low_confidence', at: 2 },
      ],
    });
    await flush();
    const items = screen.getAllByRole('listitem').map((li) => li.textContent);
    expect(items).toEqual(['trabalho / computador / risco alto / cérebro (low_confidence)', 'rapido / - / risco baixo / resposta rápida']);
  });

  it('a daemon without the router simply shows no section', async () => {
    setup({}, 'roteador indisponível');
    await flush();
    expect(screen.queryByText('Roteador (Jev)', { selector: 'summary' })).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Provedor' })).toBeTruthy();
  });
});
