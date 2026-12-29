import { describe, expect, it } from 'vitest';
import { brainErrorHint, isBrainConfigFailure, captionLabel, captionLine, hintParts, reactorState, REACTOR_LABEL } from '../../src/renderer/dock/model';

describe('reactorState', () => {
  it('maps brain_status to the reactor', () => {
    expect(reactorState('idle')).toBe('idle');
    expect(reactorState('stopped')).toBe('idle');
    expect(reactorState('thinking')).toBe('thinking');
    expect(reactorState('error')).toBe('error');
  });
  it('voice activity (3B) wins over the brain status: speaking > listening', () => {
    expect(reactorState('thinking', { listening: true })).toBe('listening');
    expect(reactorState('error', { listening: true })).toBe('listening');
    expect(reactorState('idle', { listening: true, speaking: true })).toBe('speaking');
  });
  it('has a PT-BR label for every state', () => {
    expect(REACTOR_LABEL).toEqual({ idle: 'pronto', listening: 'ouvindo', thinking: 'pensando…', speaking: 'falando', error: 'erro' });
  });
});

describe('brainErrorHint', () => {
  it('not logged in → login hint', () => {
    const h = brainErrorHint('Claude não está logado: rode `claude` e use /login');
    expect(h.message).toBe('O Claude não está logado.');
    expect(h.hint).toBe('Rode `claude` num terminal e use /login; depois envie de novo.');
  });
  it('spawn failure → install hint', () => {
    expect(brainErrorHint('falha ao iniciar o claude (ENOENT)').hint).toMatch(/instale o Claude Code/i);
  });
  it('usage limit, overload, crash', () => {
    expect(brainErrorHint('limite de uso do Claude atingido; tente mais tarde').hint).toMatch(/limite/);
    expect(brainErrorHint('Claude está sobrecarregado ou indisponível; tente de novo em instantes').hint).toMatch(/instantes/);
    expect(brainErrorHint('o processo do cérebro terminou inesperadamente (código 1)').hint).toMatch(/envie .*de novo/i);
  });
  it('unknown detail is shown as-is with a generic hint; no detail → generic message', () => {
    expect(brainErrorHint('algo estranho')).toEqual({ message: 'algo estranho', hint: 'Tente de novo; se continuar, use "Nova conversa".' });
    expect(brainErrorHint(undefined).message).toBe('O cérebro do Jarbas falhou.');
    expect(brainErrorHint('').message).toBe('O cérebro do Jarbas falhou.');
  });
});

describe('hintParts', () => {
  it('splits backtick code spans (rendered as <code> text, never HTML)', () => {
    expect(hintParts('Rode `claude` e use /login')).toEqual([
      { code: false, text: 'Rode ' },
      { code: true, text: 'claude' },
      { code: false, text: ' e use /login' },
    ]);
    expect(hintParts('sem código')).toEqual([{ code: false, text: 'sem código' }]);
  });
});

describe('captionLine', () => {
  it('while thinking with a notice (the rotation), the notice is the caption line', () => {
    expect(captionLine({ status: 'thinking', detail: 'organizando a memória…', user: 'oi', last: 'user' }, 'thinking')).toEqual({ who: 'notice', text: 'organizando a memória…' });
    expect(captionLine({ status: 'thinking', user: 'oi', last: 'user' }, 'thinking')).toEqual({ who: 'user', text: 'oi' });
  });
  it('empty → placeholder', () => {
    expect(captionLine({ status: 'idle' }, 'idle')).toEqual({ who: 'none' });
  });
  it('shows the most recent speaker', () => {
    expect(captionLine({ status: 'idle', user: 'oi', jarbas: 'olá', last: 'jarbas' }, 'idle')).toEqual({ who: 'jarbas', text: 'olá' });
    expect(captionLine({ status: 'idle', user: 'oi', jarbas: 'olá', last: 'user' }, 'idle')).toEqual({ who: 'user', text: 'oi' });
  });
  it('while listening or with a partial transcript, shows the user (final + partial)', () => {
    // the live utterance (3B): `heard` is the corrected part, `partial` the provisional one; not the last sent text
    expect(captionLine({ status: 'idle', user: 'antiga', jarbas: 'olá', last: 'jarbas' }, 'listening', { heard: 'abre', partial: 'uma sessão' })).toEqual({ who: 'user', text: 'abre', partial: 'uma sessão' });
    expect(captionLine({ status: 'idle', user: 'antiga', jarbas: 'olá', last: 'jarbas' }, 'listening')).toEqual({ who: 'user', text: '' });
    expect(captionLine({ status: 'idle', jarbas: 'olá', last: 'jarbas' }, 'idle', { partial: 'clóudi' })).toEqual({ who: 'user', text: '', partial: 'clóudi' });
  });
  it("while speaking, the line is Jarbas's last answer, never the user's heard words (final wave)", () => {
    // the user said "confirmo 2" (still in the live transcript) and Jarbas is now answering
    expect(captionLine({ status: 'idle', user: 'confirmo 2', jarbas: 'pedido confirmado', last: 'user' }, 'speaking', { heard: 'confirmo 2', partial: 'x' })).toEqual({
      who: 'jarbas',
      text: 'pedido confirmado',
    });
    expect(captionLine({ status: 'idle', user: 'oi', jarbas: 'olá', last: 'jarbas' }, 'speaking')).toEqual({ who: 'jarbas', text: 'olá' });
    // nothing from Jarbas yet: the usual fallback (the last sent text), never the live transcript
    expect(captionLine({ status: 'idle', user: 'oi', last: 'user' }, 'speaking', { heard: 'ouvido', partial: 'parcial' })).toEqual({ who: 'user', text: 'oi' });
    expect(captionLine({ status: 'idle' }, 'speaking', { heard: 'ouvido' })).toEqual({ who: 'none' });
    // listening and thinking still show the live utterance
    expect(captionLine({ status: 'thinking', jarbas: 'olá', last: 'jarbas' }, 'thinking', { heard: 'abre' })).toEqual({ who: 'user', text: 'abre' });
  });
  it('error state shows the error message', () => {
    expect(captionLine({ status: 'error', user: 'oi', last: 'user', detail: 'Claude não está logado: rode `claude` e use /login' }, 'error')).toEqual({
      who: 'error',
      text: 'O Claude não está logado.',
    });
  });
});

describe('voice errors (Plan 3B)', () => {
  it('a voice error makes the reactor red and the caption shows its label', () => {
    expect(reactorState('idle', { error: true })).toBe('error');
    expect(reactorState('idle', { error: true, listening: true })).toBe('listening');
    expect(reactorState('thinking', { error: true })).toBe('thinking');
    expect(reactorState('idle', { error: true, speaking: true })).toBe('speaking');
    expect(captionLine({ status: 'idle', jarbas: 'olá', last: 'jarbas' }, 'error', { heard: 'abre o terminal' }, 'não enviado')).toEqual({
      who: 'error',
      text: 'não enviado',
    });
  });
  it('a brain error without a voice error keeps the brain hint', () => {
    expect(captionLine({ status: 'error', detail: 'Claude não está logado' }, 'error', {})).toEqual({ who: 'error', text: 'O Claude não está logado.' });
  });
  it('a standing voice notice (spec §7, a fixed label) joins the small state label; the line stays the conversation', () => {
    expect(captionLabel('idle')).toBe('pronto');
    expect(captionLabel('idle', 'transcrição em CPU')).toBe('pronto · transcrição em CPU');
    expect(captionLabel('listening', 'motores ausentes')).toBe('ouvindo · motores ausentes');
    expect(captionLabel('thinking', '')).toBe('pensando…');
  });
});

describe('Lote A: every fixed brain error has its own hint, and the fixes in the Cérebro screen carry the action', () => {
  const cases: [string, RegExp, boolean][] = [
    ['falta a chave da API: abra Menu → Capacidades → Cérebro', /Falta a chave/, true],
    ['salve a chave do OpenRouter antes de usar este cérebro', /Falta a chave/, true],
    ['escolha o modelo: abra Menu → Capacidades → Cérebro', /Falta escolher o modelo/, true],
    ['escolha o modelo do OpenAI antes de usar este cérebro', /Falta escolher o modelo/, true],
    ['chave da API recusada: confira a chave em Menu → Capacidades → Cérebro', /recusou a chave/, true],
    ['sem crédito na conta do provedor', /Sem crédito/, true],
    ['limite de uso do provedor atingido; tente mais tarde', /Limite de uso do provedor/, true],
    ['endereço inválido: use https://, ou http:// só para o próprio computador', /endereço do provedor/, true],
    ['falta o endereço do provedor: abra Menu → Capacidades → Cérebro', /endereço do provedor/, true],
    ['endereço não encontrado no provedor: confira o endereço', /endereço do provedor/, true],
    ['modelo não encontrado no provedor', /não achou esse modelo/, true],
    ['a conversa não cabe no contexto do modelo', /não cabe no modelo/, true],
    ['provedor indisponível; tente de novo em instantes', /provedor está indisponível/, true],
    ['não consegui falar com o provedor: confira o endereço e a internet', /Não consegui falar/, true],
    ['configuração do cérebro inválida: escolha o cérebro em Menu → Capacidades → Cérebro', /configuração do cérebro está inválida/, true],
    ['Claude não está logado: rode `claude` e use /login', /não está logado/, true],
    ['falha ao iniciar o claude (ENOENT)', /iniciar o Claude/, true],
    ['cérebro indisponível', /não está disponível/, true],
    ['cérebro indisponível: Claude não está logado: rode `claude` e use /login', /não está logado/, true],
    ['limite de uso do Claude atingido; tente mais tarde', /Limite de uso do Claude/, false],
    ['Claude está sobrecarregado ou indisponível; tente de novo em instantes', /sobrecarregado/, false],
  ];
  it.each(cases)('%s', (detail, message, action) => {
    const h = brainErrorHint(detail);
    expect(h.message).toMatch(message);
    expect(h.action).toBe(action ? 'open_brain' : undefined);
  });

  it('the Cérebro path in every hint is Menu → Capacidades → Cérebro (never the old "Menu → Cérebro")', () => {
    for (const [detail] of cases) {
      const h = brainErrorHint(detail);
      expect(h.hint).not.toMatch(/Menu → Cérebro/);
      if (/Menu →/.test(h.hint)) expect(h.hint).toContain('Menu → Capacidades → Cérebro');
    }
  });

  it('isBrainConfigFailure: a configuration reason yes, a transient one no', () => {
    for (const d of ['escolha o modelo: abra Menu → Capacidades → Cérebro', 'falta a chave da API: abra Menu → Capacidades → Cérebro', 'chave da API recusada: confira a chave em Menu → Capacidades → Cérebro', 'cérebro indisponível', 'cérebro indisponível: Claude não está logado'])
      expect(isBrainConfigFailure(d), d).toBe(true);
    for (const d of ['sem resposta do Jarbas (tempo esgotado)', 'limite de uso do provedor atingido; tente mais tarde', 'provedor indisponível; tente de novo em instantes', undefined, ''])
      expect(isBrainConfigFailure(d), String(d)).toBe(false);
  });
});
