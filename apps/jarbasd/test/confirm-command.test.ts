import { describe, expect, it } from 'vitest';
import { parseConfirmCommand } from '../src/confirm-command';

describe('parseConfirmCommand', () => {
  it.each([
    ['confirmo 7', { approve: true, id: 7, destructive: false }],
    ['Confirmo #7', { approve: true, id: 7, destructive: false }],
    ['  RECUSO   12  ', { approve: false, id: 12, destructive: false }],
    ['cônfirmo 3', { approve: true, id: 3, destructive: false }],
    ['recusó 9999', { approve: false, id: 9999, destructive: false }],
    ['confirmo 7 destrutivo', { approve: true, id: 7, destructive: true }],
    ['CONFIRMO #7 DESTRUTIVO', { approve: true, id: 7, destructive: true }],
    ['recuso 7 destrutivo', { approve: false, id: 7, destructive: true }],
    ['permite', { approve: true, id: 0, destructive: false, permit: true }],
    ['  Permite. ', { approve: true, id: 0, destructive: false, permit: true }],
    ['sim', { approve: true, id: 0, destructive: false, bare: true }],
    ['Sim!', { approve: true, id: 0, destructive: false, bare: true }],
    ['pode', { approve: true, id: 0, destructive: false, bare: true }],
    ['Confirma.', { approve: true, id: 0, destructive: false, bare: true }],
    ['confirmo', { approve: true, id: 0, destructive: false, bare: true }],
    ['manda ver', { approve: true, id: 0, destructive: false, bare: true }],
    ['não', { approve: false, id: 0, destructive: false, bare: true }],
    ['Recusa', { approve: false, id: 0, destructive: false, bare: true }],
    ['cancela', { approve: false, id: 0, destructive: false, bare: true }],
  ])('%j', (text, want) => {
    expect(parseConfirmCommand(text)).toEqual(want);
  });

  it.each([
    'confirmo 0',
    'confirmo 12345',
    'confirmo 7 por favor',
    'confirmo 7 destrutivo agora',
    'eu confirmo 7',
    'confirmo -7',
    'confirmo #',
    'confirmo\n7x',
    'confirmo ７',
    '​confirmo 7',
    'confirmo 7​',
    `confirmo ${'1'.repeat(100)}`,
    'confirmo 7 destrutiva',
    'permite 7',
    'sim senhor',
    'sim, pode',
    'pode parar',
    'sempre sim',
    'sim 7',
    'sіm', // Cyrillic і
    'manda  ver  agora',
    'permite tudo',
    'sempre permite',
    'permite destrutivo',
    'permite​',
    'pеrmite', // Cyrillic е
    // look-alike letters (Task 14 final wave): Cyrillic о/с/е/у, Greek ο/ρ — never folded into the Latin verb
    'cоnfirmo 7',
    'сonfirmo 7',
    'rеcuso 7',
    'recуso 7',
    'confirmο 7',
    'confiρmo 7',
    'confirmo 7 dеstrutivo',
  ])('ignores %j (it goes to the brain as a normal message)', (text) => {
    expect(parseConfirmCommand(text)).toBeUndefined();
  });

  it('stays linear on long hostile input', () => {
    const t = performance.now();
    for (let i = 0; i < 1000; i++) parseConfirmCommand(`confirmo ${' '.repeat(50)}`);
    expect(performance.now() - t).toBeLessThan(200);
  });
});
