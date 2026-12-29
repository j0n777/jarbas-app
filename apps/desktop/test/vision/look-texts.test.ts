import { describe, expect, it } from 'vitest';
import { cameraConfirmDetail, lookConfirmDetail } from '../../src/main/vision/texts';

describe('native confirmation texts', () => {
  it('turning the camera on says "olhar pela câmera" is also on only when it is', () => {
    const plain = cameraConfirmDetail(false);
    const withLook = cameraConfirmDetail(true);
    expect(plain).not.toMatch(/olhar pela câmera/i);
    expect(withLook).toMatch(/olhar pela câmera/i);
    expect(withLook).toMatch(/também está ligad/i);
    expect(withLook.startsWith(plain)).toBe(true);
  });

  it('the "olhar" confirmation is truthful: not saved by Jarbas, but part of the brain conversation kept by Claude Code here and sent to the AI provider', () => {
    const t = lookConfirmDetail();
    expect(t).toMatch(/provedor de IA/);
    expect(t).toMatch(/junto com a conversa/);
    expect(t).toMatch(/não guarda a imagem/);
    expect(t).toMatch(/histórico do Claude Code neste computador/);
    expect(t).not.toMatch(/não é salva em lugar nenhum/);
  });
});
