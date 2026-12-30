import { describe, expect, it } from 'vitest';
import { spokenCardAnswer } from '../src/commands';
import { cardPhrase } from '../src/tts';

describe('spokenCardAnswer: the closed list, the whole utterance', () => {
  it.each(['sim', 'Sim.', 'autorizo', 'sim autorizo', 'Sim, autorizo.', 'pode', 'pode sim', 'Pode, sim!', 'pode fazer', 'permito', 'permite', 'aprovo', 'aprovado', 'libera', 'confirmo', 'confirma', 'manda ver'])(
    '%j is a yes',
    (t) => expect(spokenCardAnswer(t)).toEqual({ yes: true, form: 'bare' }),
  );
  it.each(['não', 'Não.', 'nao autorizo', 'não autorizo', 'não pode', 'nega', 'nego', 'recuso', 'recusa', 'não permito', 'não aprovo', 'negado'])('%j is a no', (t) =>
    expect(spokenCardAnswer(t)).toEqual({ yes: false, form: 'bare' }),
  );
  it.each([
    ['autorizo o pedido 3', true, 3, 'phrase'],
    ['Autorizo o pedido três.', true, 3, 'phrase'],
    ['confirmo 3', true, 3, 'phrase'],
    ['autorizo o pedido 57', true, 57, 'phrase'],
    ['autorizo o três', true, 3, 'numbered'],
    ['autorizo 3', true, 3, 'numbered'],
    ['confirmo o pedido 3', true, 3, 'numbered'],
    ['não autorizo o três', false, 3, 'numbered'],
    ['não autorizo o pedido 3', false, 3, 'numbered'],
    ['recuso 3', false, 3, 'numbered'],
  ] as const)('%j carries its number', (t, yes, n, form) => expect(spokenCardAnswer(t)).toEqual({ yes, n, form }));
  it.each([
    'sim mas', 'sim, mas não', 'não sei', 'não, autorizo', 'pode não', 'acho que sim', 'sim sim', 'sim pode apagar', 'autoriza ou não', 'autoriza', 'autorizo tudo', 'sempre permite', 'permite sempre', 'cancela', 'para',
    'sim, autorizo o pedido 3', 'autorizo o pedido', 'autorizo o pedido 0', 'autorizo o pedido 10000', 'autorizo o pedido 3 sempre', 'confirmo 3 destrutivo', 'autorizo o pedido 3 e o 4', 'sim\u00a0', 'sіm', 'ｓｉｍ',
    'Jarbas pede: pedido 3: Claude Code quer rodar um comando; autoriza ou não?', '',
  ])('%j is neither', (t) => expect(spokenCardAnswer(t)).toBeUndefined());
});

describe('cardPhrase with the phrase required', () => {
  const card = (unknown?: true) => ({ id: 'c', number: 3, spoken: { agent: 'claude' as const, asks: 'usar uma ferramenta externa', voice: 'phrase' as const, ...(unknown ? { unknown } : {}) } });
  it('says a tool nobody knows is unknown, not that it destroys', () => {
    expect(cardPhrase(card(true))).toContain('Não sei o que essa ferramenta faz: para autorizar diga autorizo o pedido 3');
    expect(cardPhrase(card(true))).not.toContain('destrutivo');
    expect(cardPhrase(card())).toContain('É destrutivo');
  });
});
