import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { toolLabel } from '../../src/renderer/state/tool-labels';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const wiki = fs.readFileSync(path.join(REPO, 'docs', 'wiki', 'visao.md'), 'utf8');

describe('wiki: the camera page tells the truth about "olhar"', () => {
  it('names the second switch, says the image leaves the PC (to the AI provider) and that nothing is saved', () => {
    expect(wiki).toContain('Deixar o Jarbas olhar pela câmera');
    expect(wiki).toMatch(/uma imagem por pedido/i);
    expect(wiki).toMatch(/provedor de IA/i);
    expect(wiki).toMatch(/sai (do|deste) (computador|PC)/i);
    expect(wiki).toMatch(/não guarda a imagem/i);
    expect(wiki).toMatch(/conversa do cérebro/i);
    expect(wiki).toMatch(/histórico do Claude Code neste computador/i);
    expect(wiki).toMatch(/duas chaves/i);
    expect(wiki).toMatch(/desligada por padrão/i);
  });

  it('no longer says an image is never sent anywhere', () => {
    expect(wiki).not.toMatch(/nem enviada a lugar nenhum/i);
    expect(wiki).not.toMatch(/nada é salvo/i);
    expect(wiki).not.toMatch(/não vai para disco/i);
    expect(wiki).not.toMatch(/\*\*A câmera grava ou envia imagens\?\*\* Não\./);
  });
});

describe('the chat shows a friendly line for the tool', () => {
  it('camera_olhar reads "olhando pela câmera…"', () => {
    expect(toolLabel('camera_olhar')).toBe('olhando pela câmera…');
  });
});
