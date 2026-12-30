import { describe, expect, it } from 'vitest';
import { confirmBody, correctNames, spokenBare, spokenCardAnswer, spokenConfirm, spokenPermit } from '../src';

describe('correctNames', () => {
  it.each([
    ['Gerbas, que horas são?', 'Jarbas, que horas são?'],
    ['Abre o cloud code na pasta do projeto.', 'Abre o Claude Code na pasta do projeto.'],
    ['Abre o cloud COD na pasta.', 'Abre o Claude Code na pasta.'],
    ['Faz o commit e abre um pool request.', 'Faz o commit e abre um pull request.'],
    ['Manda o Codex revisar o pool Recast.', 'Manda o Codex revisar o pull request.'],
    ['Recusa o pedido do Kodes.', 'Recusa o pedido do Codex.'],
    ['Manda o Hermis pesquisar.', 'Manda o Hermes pesquisar.'],
    ['Começa uma sessão nova no Open Code.', 'Começa uma sessão nova no opencode.'],
    ['Roda o PNPN teste.', 'Roda o pnpm teste.'],
  ])('%s', (heard, fixed) => expect(correctNames(heard)).toBe(fixed));

  it.each([
    'A casa tem dez jardas de fundo.',
    'Vamos nadar na pool do hotel.',
    'O cloud storage está cheio.',
    'Os codecs de vídeo mudaram.',
    'Kodesa não é um nome conhecido.',
    'O cloud pode corrigir isso.',
    'Sim, autorizo.',
    'Confirmo três.',
    'Recuso dois.',
    'Não.',
  ])('leaves ordinary text alone: %s', (text) => expect(correctNames(text)).toBe(text));

  it('never changes how an utterance reads as an answer to an approval', () => {
    const reading = (t: string) => {
      const b = confirmBody(t);
      return JSON.stringify([spokenCardAnswer(b), spokenConfirm(b), spokenBare(b), spokenPermit(b)]);
    };
    for (const heard of ['Gerbas confirmo 2.', 'Gervas, sim.', 'Gerbas, permite', 'Jerbas autorizo o pedido 3', 'Gerbas, não.', 'Ei Gerbas, recuso dois']) {
      expect(reading(correctNames(heard))).toBe(reading(heard));
    }
  });
});
