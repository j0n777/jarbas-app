// @vitest-environment jsdom
import type { BrainSettings, RouterSettings } from '@jarbas/protocol';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrainActions } from '../../src/renderer/brain/actions';
import { BRAIN_DESTINATION_UNKNOWN, brainDestination } from '../../src/renderer/brain/privacy';
import { FirstRunDialog } from '../../src/renderer/dialogs/FirstRun';
import type { ExternalActions } from '../../src/renderer/external/actions';
import type { OnboardingActions } from '../../src/renderer/first-run/actions';
import { initialState } from '../../src/renderer/state/reducers';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const settings = (provider: BrainSettings['provider']): BrainSettings => ({ provider, apis: [], customUrl: '' });
const router = (over: Partial<RouterSettings> = {}): RouterSettings => ({ enabled: false, keySet: false, threshold: 0.8, quickModel: '', dailyCapUsd: 1, spentTodayUsd: 0, decisions: [], ...over });

describe('brainDestination: where the conversation with the active brain goes', () => {
  it('Claude: the Anthropic, through the user\'s subscription', () => {
    expect(brainDestination(settings('claude'))).toBe('a Anthropic, pela sua assinatura do Claude');
  });
  it('an API brain: that provider; a custom one: the address the user set', () => {
    expect(brainDestination(settings('openai'))).toContain('OpenAI');
    expect(brainDestination(settings('gemini'))).toContain('Gemini');
    expect(brainDestination(settings('custom'))).toBe('o endereço de API que você configurou');
    expect(brainDestination(settings('openai'))).not.toContain('Anthropic');
  });
  it('Jev on (with its key): the OpenRouter is named too; off, or without a key, it is not', () => {
    expect(brainDestination(settings('claude'), router({ enabled: true, keySet: true }))).toContain('OpenRouter');
    expect(brainDestination(settings('claude'), router({ enabled: true, keySet: false }))).not.toContain('OpenRouter');
    expect(brainDestination(settings('claude'), router({ enabled: false, keySet: true }))).not.toContain('OpenRouter');
    expect(brainDestination(settings('openrouter'), router({ enabled: true, keySet: true }))).not.toContain('Jev');
  });
  it('unknown settings: the generic text, which never claims that nothing leaves the machine', () => {
    expect(brainDestination(undefined)).toBe(BRAIN_DESTINATION_UNKNOWN);
    expect(BRAIN_DESTINATION_UNKNOWN).not.toMatch(/nada sai/i);
  });
});

const brainActions = (provider: BrainSettings['provider'], r: RouterSettings = router()) =>
  ({ settings: vi.fn(() => Promise.resolve(settings(provider))), routerSettings: vi.fn(() => Promise.resolve(r)) }) as unknown as BrainActions;

describe('the dialogs say where the conversation goes, for the active brain', () => {
  it('the welcome: Claude → Anthropic; an API provider → that provider', async () => {
    const onboarding = { firstRun: vi.fn(), getName: vi.fn(async () => '') } as unknown as OnboardingActions;
    const external = {} as ExternalActions;
    const view = render(<FirstRunDialog state={{ ...initialState, firstRun: 'pending' }} onboarding={onboarding} external={external} onClose={vi.fn()} brain={brainActions('claude')} trustedOnly={false} />);
    await act(async () => {});
    expect(screen.getByRole('dialog').textContent).toContain('vai para a Anthropic, pela sua assinatura do Claude');
    expect(screen.getByRole('dialog').textContent).not.toMatch(/nada sai desta máquina/i);
    view.unmount();
    render(<FirstRunDialog state={{ ...initialState, firstRun: 'pending' }} onboarding={onboarding} external={external} onClose={vi.fn()} brain={brainActions('openai')} trustedOnly={false} />);
    await act(async () => {});
    expect(screen.getByRole('dialog').textContent).toContain('OpenAI');
    expect(screen.getByRole('dialog').textContent).not.toContain('Anthropic');
  });
});
