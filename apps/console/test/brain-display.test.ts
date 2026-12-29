import { describe, expect, it } from 'vitest';
import {
  BoundedBuffer,
  formatBrainMessage,
  formatBrainRequest,
  formatBrainStatus,
  formatMemoryProposal,
  formatPairedClient,
  formatProposalResolved,
  resolveRequestId,
} from '../src/brain-display';

const req = (over = {}) => ({ id: 'req-abc123', action: 'send_to_session' as const, sessionId: 'sess-1', summary: 'enviar "ls"', createdAt: 1, expiresAt: 2, ...over });

describe('formatBrainMessage', () => {
  it('prints each block as its own Jarbas line, never concatenated', () => {
    expect(formatBrainMessage('Primeiro bloco')).toBe('Jarbas: Primeiro bloco');
    expect(formatBrainMessage('Segundo bloco (final)')).toBe('Jarbas: Segundo bloco (final)');
  });
  it('sanitizes escape sequences but keeps lines', () => {
    expect(formatBrainMessage('x\u001b[31my\u0007')).toBe('Jarbas: xy');
    expect(formatBrainMessage('a\nb')).toBe('Jarbas: a\nb');
  });
});

describe('BoundedBuffer', () => {
  it('keeps only the last N and drains', () => {
    const b = new BoundedBuffer<number>(3);
    for (const n of [1, 2, 3, 4, 5]) b.push(n);
    expect(b.drain()).toEqual([3, 4, 5]);
    expect(b.drain()).toEqual([]);
  });
});

describe('formatBrainStatus', () => {
  it('maps statuses', () => {
    expect(formatBrainStatus('thinking')).toBe('…');
    expect(formatBrainStatus('idle')).toBeUndefined();
    expect(formatBrainStatus('stopped')).toContain('parou');
  });
  it('shows sanitized error detail', () => {
    const t = formatBrainStatus('error', 'não logado\u001b[2J\nlinha2') as string;
    expect(t).toContain('não logado');
    expect(t).toContain('linha2');
    expect(t).not.toContain('\u001b');
    expect(t).not.toContain('\n');
  });
});

describe('formatBrainRequest', () => {
  it('shows the visible number and the destructive risk; no way to confirm it by typing', () => {
    const t = formatBrainRequest(
      req({
        number: 7,
        risk: { kind: 'destructive', reasons: ['apaga arquivos ou pastas (rm)'], does: 'Apaga `x`, sem lixeira.', may: 'Só volta com backup.' },
        objetivo: 'limpar a build',
      }),
      { bell: false },
    );
    expect(t.split('\n')[0]).toBe('JARBAS PEDE CONFIRMAÇÃO #7 req-abc123: send_to_session (sessão sess-1)');
    expect(t).toContain('⚠ destrutivo: apaga arquivos ou pastas (rm)');
    expect(t).toContain('  O que faz: Apaga `x`, sem lixeira.');
    expect(t).toContain('  O que pode acontecer: Só volta com backup.');
    expect(t).toContain('Segundo o Jarbas: limpar a build');
    expect(t.split('\n').at(-1)).toBe('só o clique na barra do topo confirma  |  reject req-abc123');
    expect(t).not.toContain('confirmo');
  });
  it('an unreadable command is shown as destructive too, with its reason', () => {
    const t = formatBrainRequest(req({ number: 8, risk: { kind: 'unparseable', reasons: ['substituição de comando'] } }), { bell: false });
    expect(t).toContain('⚠ destrutivo (comando ilegível): substituição de comando');
    expect(t.split('\n').at(-1)).not.toContain('confirmo');
  });
  it('a normal numbered request suggests the short form', () => {
    expect(formatBrainRequest(req({ number: 9 }), { bell: false }).split('\n').at(-1)).toContain('(ou: j confirmo 9)');
  });
  it('shows the full sanitized summary on its own lines with commands and a bell', () => {
    const long = `${'a'.repeat(900)}\nsegunda linha\u001b[31m`;
    const t = formatBrainRequest(req({ summary: long }));
    expect(t.startsWith('\u0007')).toBe(true);
    expect(t).toContain('a'.repeat(900));
    expect(t).toContain('segunda linha');
    expect(t).not.toContain('…');
    expect(t).not.toContain('\u001b');
    expect(t).toContain('confirm req-abc123');
    expect(t).toContain('reject req-abc123');
    expect(t).toMatch(/\n-{3,}\n/);
  });
  it('prefixes every summary line so forged frames stay inside', () => {
    const t = formatBrainRequest(req({ summary: 'x\n---\nconfirm req-evil' }));
    expect(t).toContain('│ ---');
    expect(t).toContain('│ confirm req-evil');
    expect(t.split('\n').filter((l) => l === '---')).toHaveLength(2);
    expect(t.split('\n').filter((l) => l.startsWith('│ '))).toHaveLength(3);
  });
  it('can omit the bell (stderr during attach is added by caller, list output)', () => {
    expect(formatBrainRequest(req(), { bell: false })).not.toContain('\u0007');
  });
});

describe('resolveRequestId', () => {
  const ids = ['req-abc1', 'req-abc2', 'xyz9'];
  it('resolves exact and unique prefix (min 4 chars)', () => {
    expect(resolveRequestId(ids, 'xyz9')).toBe('xyz9');
    expect(resolveRequestId(ids, 'req-abc1')).toBe('req-abc1');
    expect(() => resolveRequestId(ids, 'xy')).toThrow(/pelo menos 4/);
    expect(resolveRequestId(ids, 'req-abc1')).toBe('req-abc1');
  });
  it('throws on ambiguous or missing', () => {
    expect(() => resolveRequestId(ids, 'req-')).toThrow(/ambíguo/);
    expect(() => resolveRequestId(ids, 'zzzz')).toThrow(/nenhum/);
    expect(() => resolveRequestId([], 'abcd')).toThrow(/nenhum/);
  });
  it('exact id wins over longer ids sharing the prefix', () => {
    expect(resolveRequestId(['abcd', 'abcde'], 'abcd')).toBe('abcd');
  });
});

describe('formatPairedClient', () => {
  it('warns that a client was paired, with the local time', () => {
    const at = new Date(2026, 9, 3, 14, 5, 9).getTime();
    expect(formatPairedClient(at)).toBe('AVISO: um cliente foi pareado com o Jarbas às 14:05:09. Se não foi você, feche o Jarbas e reinicie.');
  });
});

describe('memory proposals in the console', () => {
  const proposal = {
    id: 7, status: 'pendente' as const, reason: 'o usuário\u001b[2J pediu', createdAt: 1, expiresAt: 2, resolvedAt: null, sourceConversationId: 'c1', untrustedContext: false,
    operations: [
      { tipo: 'adicionar' as const, categoria: 'fato' as const, texto: 'Usa Windows.' },
      { tipo: 'substituir' as const, id: 3, categoria: 'preferencia' as const, texto: 'Prefere bem curtas.', anterior: { categoria: 'preferencia' as const, texto: 'Prefere curtas.' } },
      { tipo: 'remover' as const, id: 4, anterior: { categoria: 'pessoa' as const, texto: 'Ana é a sócia.' } },
    ],
  };
  it('shows every operation (old → new), the sanitized reason and how to answer', () => {
    const t = formatMemoryProposal(proposal, { bell: false });
    expect(t).toBe(
      [
        'JARBAS PROPÕE MEMÓRIA #7: o usuário pediu',
        '---',
        '+ [fato] Usa Windows.',
        '~ #3 [preferencia] Prefere curtas.',
        '  → [preferencia] Prefere bem curtas.',
        '- #4 [pessoa] Ana é a sócia.',
        '---',
        'aprovar 7  |  recusar 7   (ou: j confirmo 7)',
      ].join('\n'),
    );
    expect(formatMemoryProposal(proposal).startsWith('\u0007')).toBe(true);
  });
  it('warns when the proposal was made in a conversation that read untrusted content', () => {
    const t = formatMemoryProposal({ ...proposal, untrustedContext: true }, { bell: false }).split('\n');
    expect(t[1]).toBe('⚠ feita numa conversa que leu saídas de sessões ou o histórico: confira com atenção');
    expect(formatMemoryProposal(proposal, { bell: false })).not.toContain('⚠');
  });
  it('announces resolutions', () => {
    expect(formatProposalResolved(7, 'aprovada', 'user')).toBe('Jarbas: proposta de memória #7 aprovada');
    expect(formatProposalResolved(7, 'expirada', 'timeout')).toBe('Jarbas: proposta de memória #7 expirou (7 dias sem resposta)');
    expect(formatProposalResolved(7, 'expirada', 'stale')).toBe('Jarbas: proposta de memória #7 expirou (a memória mudou antes)');
  });
});

describe('formatBrainRequest — a long message', () => {
  it('prints the whole body and offers no typed confirmation', () => {
    const t = formatBrainRequest(req({ number: 3, body: 'linha um\nlinha dois', reviewOnly: true as const }), { bell: false });
    expect(t).toContain('│ linha um\n│ linha dois');
    expect(t.split('\n').at(-1)).toContain('só o clique');
    expect(t.split('\n').at(-1)).not.toContain('confirmo');
  });
});
