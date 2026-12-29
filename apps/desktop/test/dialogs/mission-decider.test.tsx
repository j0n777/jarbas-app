// @vitest-environment jsdom
import type { BridgesState, MissionDecider } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DECIDER_COMMON, DECIDER_TEXT, MissionDeciderField, type MissionDeciderFieldProps } from '../../src/renderer/dialogs/MissionDecider';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

const hermes = (available: boolean, reason?: string): NonNullable<MissionDeciderFieldProps['hermes']> => ({
  state: vi.fn(async () => ({ hermes: { available, ...(reason ? { reason } : {}) } }) as unknown as BridgesState),
  profiles: vi.fn(async () => [
    { name: 'trabalho', label: 'Trabalho' },
    { name: 'default', label: 'Padrão' },
  ]),
});
async function setup(decider: MissionDecider | undefined, h = hermes(true)) {
  const onSet = vi.fn(async () => undefined);
  render(<MissionDeciderField decider={decider} onSet={onSet} hermes={h} trustedOnly={false} />);
  await flush();
  return onSet;
}
const choice = (name: string) => screen.getByRole('button', { name: `Quem decide: ${name}` }) as HTMLButtonElement;
const profile = () => screen.getByRole('combobox', { name: 'Perfil do Hermes' }) as HTMLSelectElement;

describe('MissionDeciderField', () => {
  it('is automatic by default, explains each choice and lists the Hermes profiles', async () => {
    await setup(undefined);
    expect(choice('Automático').getAttribute('aria-pressed')).toBe('true');
    expect(profile().value).toBe('default');
    for (const text of [...Object.values(DECIDER_TEXT), DECIDER_COMMON]) expect(screen.getByRole('group').textContent).toContain(text);
  });

  it('only a real mouse click chooses; Hermes goes with the picked profile', async () => {
    const onSet = await setup(undefined);
    fireEvent.change(profile(), { target: { value: 'trabalho' } });
    fireEvent.click(choice('Hermes'), { detail: 0 });
    expect(onSet).not.toHaveBeenCalled();
    fireEvent.click(choice('Hermes'), { detail: 1 });
    await flush();
    expect(onSet).toHaveBeenLastCalledWith({ kind: 'hermes', profile: 'trabalho' });
    fireEvent.click(choice('Claude'), { detail: 1 });
    await flush();
    expect(onSet).toHaveBeenLastCalledWith({ kind: 'claude' });
  });

  it('another profile is applied by its own click; back to automatic sends null', async () => {
    const onSet = await setup({ kind: 'hermes', profile: 'default' });
    expect(screen.queryByRole('button', { name: 'Usar este perfil' })).toBeNull();
    fireEvent.change(profile(), { target: { value: 'trabalho' } });
    expect(onSet).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Usar este perfil' }), { detail: 1 });
    await flush();
    expect(onSet).toHaveBeenLastCalledWith({ kind: 'hermes', profile: 'trabalho' });
    fireEvent.click(choice('Automático'), { detail: 1 });
    await flush();
    expect(onSet).toHaveBeenLastCalledWith(null);
  });

  it('shows why Hermes is unavailable and does not offer it', async () => {
    const h = hermes(false, 'o comando hermes não foi achado');
    await setup(undefined, h);
    expect(choice('Hermes').disabled).toBe(true);
    expect(screen.getByRole('status').textContent).toContain('o comando hermes não foi achado');
    expect(h.profiles).not.toHaveBeenCalled();
    expect(screen.queryByRole('combobox')).toBeNull();
  });
});
