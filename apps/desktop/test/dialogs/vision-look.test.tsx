// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CameraIndicator } from '../../src/renderer/voice/CameraIndicator';
import { voiceActions } from '../../src/renderer/voice/actions';
import { VisionSection } from '../../src/renderer/voice/VisionSection';
import type { JarbasApi } from '../../src/shared/ipc';
import type { VisionState } from '../../src/shared/vision-ipc';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const LABEL = 'Deixar o Jarbas olhar pela câmera';
const render1 = (state: VisionState | undefined, onSetLook = vi.fn()) => {
  render(<VisionSection state={state} onSet={vi.fn()} onSetLook={onSetLook} disabled={false} />);
  return { onSetLook, box: () => screen.getByRole('checkbox', { name: LABEL }) as HTMLInputElement };
};

describe('Voz dialog: "Deixar o Jarbas olhar pela câmera"', () => {
  it('sits next to the camera switch, is off by default and is disabled while the camera opt-in is off', () => {
    const { box } = render1({ enabled: false, camera: 'off' });
    expect(screen.getByRole('checkbox', { name: 'Ligar câmera' })).toBeTruthy();
    expect(box().checked).toBe(false);
    expect(box().disabled).toBe(true);
  });

  it('shows what main reports (never an optimistic value) and sends the click when the camera is on', () => {
    const { box, onSetLook } = render1({ enabled: true, camera: 'on' });
    expect(box().disabled).toBe(false);
    fireEvent.click(box());
    expect(onSetLook).toHaveBeenCalledWith(true);
    // main has not confirmed: still unchecked
    expect(box().checked).toBe(false);
    cleanup();
    const on = render1({ enabled: true, camera: 'on', look: true });
    expect(on.box().checked).toBe(true);
    fireEvent.click(on.box());
    expect(on.onSetLook).toHaveBeenCalledWith(false);
  });

  it('explains in one line: one image per request, only when you ask, goes to the AI provider with the conversation, nothing is saved', () => {
    render1({ enabled: true, camera: 'on' });
    const hint = screen.getByText(/uma imagem por pedido/i);
    expect(hint.textContent).toMatch(/só quando você pedir/i);
    expect(hint.textContent).toMatch(/provedor de IA/i);
    expect(hint.textContent).toMatch(/não guarda a imagem/i);
    expect(hint.textContent).toMatch(/conversa do cérebro/i);
    expect(hint.textContent).toMatch(/histórico do Claude Code neste computador/i);
    expect(hint.textContent).not.toMatch(/nada é salvo/i);
  });

  it('the old privacy sentence no longer claims that nothing is ever sent', () => {
    render1({ enabled: true, camera: 'on' });
    expect(document.body.textContent).not.toMatch(/nenhuma imagem é salva/i);
    expect(document.body.textContent).not.toMatch(/nada é salvo/i);
    expect(document.body.textContent).toMatch(/a detecção não guarda nem envia imagem/i);
  });
});

describe('the action that sends the switch', () => {
  it('voiceActions.setVisionLook sends the strict message', () => {
    const send = vi.fn();
    voiceActions({ send } as unknown as JarbasApi).setVisionLook?.(true);
    expect(send).toHaveBeenCalledWith({ type: 'vision_look_set', enabled: true });
  });
});

describe('the visible notice when Jarbas looked', () => {
  it('the look notice (its own field) shows in the indicator, and a gesture notice takes the slot only while it lasts', () => {
    vi.useFakeTimers();
    const look = { id: 1, text: 'Jarbas olhou pela câmera às 14:32', at: 1 };
    const r = render(<CameraIndicator vision={{ enabled: true, camera: 'on', look: true, lookNotice: look }} onOpen={() => {}} />);
    expect(screen.getByRole('status').textContent).toContain('Jarbas olhou pela câmera às 14:32');
    r.rerender(<CameraIndicator vision={{ enabled: true, camera: 'on', look: true, lookNotice: look, notice: { id: 2, text: 'Gesto não confirma isso; use o clique' } }} onOpen={() => {}} />);
    expect(screen.getByRole('status').textContent).toContain('Gesto não confirma');
    act(() => void vi.advanceTimersByTime(6100));
    expect(screen.getByRole('status').textContent).toContain('Jarbas olhou pela câmera às 14:32');
  });

  it('the camera indicator shows main\'s notice text for a few seconds', () => {
    vi.useFakeTimers();
    render(<CameraIndicator vision={{ enabled: true, camera: 'on', look: true, notice: { id: 1, text: 'Jarbas olhou pela câmera às 14:32' } }} onOpen={() => {}} />);
    expect(screen.getByRole('status').textContent).toContain('Jarbas olhou pela câmera às 14:32');
    act(() => void vi.advanceTimersByTime(6100));
    expect(screen.getByRole('status').textContent).toContain('Câmera ligada');
  });
});
