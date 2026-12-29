// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COMPOSE_COPIED_NOTE, COMPOSE_EVENT, type ComposeActions, boxCompose, clipboardCompose, takeComposeHandoff } from '../../src/renderer/commands/compose';
import { COMMAND_EXAMPLES } from '../../src/renderer/commands/model';
import { CommandsDialog } from '../../src/renderer/dialogs/Commands';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  takeComposeHandoff();
});

const fake = (mode: ComposeActions['mode'], ok = true): ComposeActions & { use: ReturnType<typeof vi.fn> } => ({ mode, use: vi.fn(async () => ok) });

describe('CommandsDialog (Menu → Sistema → O que pedir)', () => {
  it('lists every example by theme, each with its own "Usar"', () => {
    render(<CommandsDialog compose={fake('box')} onClose={vi.fn()} />);
    expect(screen.getByRole('dialog', { name: 'O que pedir' })).toBeTruthy();
    expect(screen.getAllByRole('region')).toHaveLength(6);
    expect(screen.getAllByRole('button', { name: /^Usar: / })).toHaveLength(COMMAND_EXAMPLES.length);
    expect(within(screen.getByRole('region', { name: 'Computador' })).getByText('Qual é o espaço livre no disco C?')).toBeTruthy();
  });

  it('the search box narrows the list (accents ignored) and says when nothing matches', () => {
    render(<CommandsDialog compose={fake('box')} onClose={vi.fn()} />);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Buscar um pedido' }), { target: { value: 'MUSICA' } });
    expect(screen.getAllByRole('region').map((r) => r.getAttribute('aria-label'))).toEqual(['Música e volume']);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'zzzz' } });
    expect(screen.getByText('Nenhum pedido encontrado.')).toBeTruthy();
  });

  it('with a message box: "Usar" hands the exact text over and closes the dialog (so the box can take the focus); nothing is sent', async () => {
    const compose = fake('box');
    const onClose = vi.fn();
    render(<CommandsDialog compose={compose} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Usar: Lista as minhas tarefas' }));
    await act(async () => {});
    expect(compose.use).toHaveBeenCalledExactlyOnceWith('Lista as minhas tarefas');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('with no box (system mode): "Usar" copies, keeps the dialog open and says why', async () => {
    const compose = fake('clipboard');
    const onClose = vi.fn();
    render(<CommandsDialog compose={compose} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Usar: Qual é o meu IP?' }));
    await act(async () => {});
    expect(compose.use).toHaveBeenCalledWith('Qual é o meu IP?');
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toBe(COMPOSE_COPIED_NOTE);
  });

  it('a failed hand-over keeps the dialog and says so', async () => {
    const onClose = vi.fn();
    render(<CommandsDialog compose={fake('box', false)} onClose={onClose} />);
    fireEvent.click(screen.getAllByRole('button', { name: /^Usar: / })[0]!);
    await act(async () => {});
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toContain('Não consegui');
  });
});

describe('compose: the two ways "Usar" reaches the user', () => {
  it('boxCompose fires one window event with the text (after the caller closed its dialog), marks the focus hand-off and never touches anything else', async () => {
    vi.useFakeTimers();
    const got = vi.fn();
    window.addEventListener(COMPOSE_EVENT, (e) => got((e as CustomEvent<string>).detail));
    await boxCompose.use('Lista as minhas tarefas');
    expect(got).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0);
    expect(got).toHaveBeenCalledExactlyOnceWith('Lista as minhas tarefas');
    expect(takeComposeHandoff()).toBe(true);
    expect(takeComposeHandoff()).toBe(false);
  });

  it('refuses an empty text and cuts a huge one', async () => {
    vi.useFakeTimers();
    const got = vi.fn();
    window.addEventListener(COMPOSE_EVENT, (e) => got((e as CustomEvent<string>).detail));
    expect(await boxCompose.use('   ')).toBe(false);
    await boxCompose.use('x'.repeat(5000));
    vi.advanceTimersByTime(0);
    expect(got.mock.calls[0]![0]).toHaveLength(2000);
  });

  it('clipboardCompose writes the text to the clipboard; it answers false when nothing can copy', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    expect(await clipboardCompose.use('Qual é o meu IP?')).toBe(true);
    expect(writeText).toHaveBeenCalledWith('Qual é o meu IP?');
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(async () => Promise.reject(new Error('x'))) }, configurable: true });
    expect(await clipboardCompose.use('x')).toBe(false); // jsdom has no execCommand either
  });
});
