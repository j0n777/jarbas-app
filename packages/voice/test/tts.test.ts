import { describe, expect, it } from 'vitest';
import {
  EXPIRED_LEAD,
  NOT_UNDERSTOOD,
  REQUEST_LEAD,
  cardPhrase,
  SPEAK_MAX,
  SPEECH_INPUT_MAX,
  expiredPhrase,
  normalizeForSpeech,
  requestPhrase,
  splitSentences,
  unreserveLead,
} from '../src/tts';

const say = (t: string) => normalizeForSpeech(t).speak;
/** The fullwidth form of printable ASCII (NFKC maps it back). */
const fw = (t: string) => Array.from(t, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0)).join('');
const cc = (code: number) => String.fromCharCode(code);

describe('normalizeForSpeech (spec §4)', () => {
  it.each([
    ['bold', '**Pronto!** O arquivo foi salvo.', 'Pronto! O arquivo foi salvo.'],
    ['headings and bullets', '# Resumo\n- item um\n- item dois', 'Resumo. item um. item dois.'],
    ['fenced code block', 'Veja:\n```ts\nconst x = 1;\n```\nFeito.', 'Veja: trecho de código omitido. Feito.'],
    ['unclosed fence', 'Olha:\n```\nrm -rf x', 'Olha: trecho de código omitido.'],
    ['short inline code stays', 'Rode `pnpm test` agora.', 'Rode pnpm test agora.'],
    ['long inline code is omitted', 'Use `const resultado = await fetchEverything(url)` aqui.', 'Use trecho omitido aqui.'],
    ['URL → domain', 'Veja https://github.com/ggml-org/whisper.cpp/releases agora', 'Veja github.com agora.'],
    ['www is dropped', 'Em https://www.example.com/x?y=1.', 'Em example.com.'],
    ['markdown link → text', 'Leia [a documentação](https://x.com/a).', 'Leia a documentação.'],
    ['long Windows path → file name', 'Abri C:\\Users\\Ana\\proj\\src\\main.ts para você.', 'Abri arquivo main.ts para você.'],
    ['long POSIX path → file name', 'Salvei em /home/j/proj/src/app.ts.', 'Salvei em arquivo app.ts.'],
    ['short path stays', 'Mudei src/main.ts.', 'Mudei src/main.ts.'],
    ['#N → número N', 'Responda #12.', 'Responda número 12.'],
    ['controls and bidi', 'a\u202eb\u0007c', 'a b c.'],
    ['empty', '   ', ''],
  ])('%s', (_name, input, want) => {
    expect(say(input)).toBe(want);
  });

  it.each([
    ['tilde fence', 'Antes.\n~~~\nsecreto\n~~~\nDepois.', 'Antes. trecho de código omitido. Depois.'],
    ['indented fence, CRLF', 'Antes.\r\n  ```sh\r\n  rm -rf /\r\n  ```\r\nDepois.', 'Antes. trecho de código omitido. Depois.'],
    ['a backtick fence is not closed by tildes', 'A.\n```\nx\n~~~\ny', 'A. trecho de código omitido.'],
    ['fence opened in the middle of a line', 'Rode isto: ```bash\nrm -rf x\n```\nPronto.', 'Rode isto: trecho de código omitido. Pronto.'],
    ['triple backticks closed on the same line are inline code', '```ls``` lista.', 'ls lista.'],
    ['a lone backtick is not spoken', 'meia ` crase', 'meia crase.'],
    ['image → alt text', 'Veja ![o gráfico](https://x.com/g.png) acima.', 'Veja o gráfico acima.'],
    ['link text keeps emphasis out', 'Leia [**isto**](https://a.com).', 'Leia isto.'],
    ['brackets that are not a link stay', 'lista [a, b] ok', 'lista [a, b] ok.'],
    ['URL credentials and port are never spoken', 'Em https://user:senha@Host.Example.com:8080/x agora', 'Em host.example.com agora.'],
    ['URL inside a link text stops at the link', '[https://a.com/x](https://b.com)', 'a.com.'],
    ['URL without a host', 'Abra https:// agora', 'Abra um link agora.'],
    ['URL in parentheses', 'Docs (https://docs.rs/x).', 'Docs (docs.rs).'],
    ['httpx is not a URL', 'use httpx://a', 'use httpx://a.'],
    ['snake_case stays, emphasis underscores go', 'a variável my_var é __forte__ e _leve_', 'a variável my_var é forte e leve.'],
    ['strikethrough', '~~velho~~ novo', 'velho novo.'],
    ['blockquote and numbered list', '> citação\n1. primeiro', 'citação. 1. primeiro.'],
    ['horizontal rule and table separator lines are dropped', 'A\n---\n| x | y |\n|---|:--:|\nB', 'A. x, y. B.'],
    ['#N only as a whole token', 'C#7 e #12a e #3, ok', 'C#7 e #12a e número 3, ok.'],
    ['heading needs a space', '#hashtag\n## Título', '#hashtag. Título.'],
    ['path tokens with quotes', 'Arquivo "a/b/c/d.txt" salvo', 'Arquivo "arquivo d.txt" salvo.'],
    ['three segments stay', 'em a/b/c.ts', 'em a/b/c.ts.'],
    ['NBSP and zero-width collapse', 'um\u00a0dois\u200btrês', 'um dois três.'],
  ])('%s', (_name, input, want) => {
    expect(say(input)).toBe(want);
  });

  it.each([
    // NFKC runs before the rules (review I2): fullwidth forms cannot slip past them
    ['fullwidth URL → domain only', `Veja ${fw('https://')}evil.com/path?x=SECRET agora`, 'Veja evil.com agora.'],
    ['fullwidth #N', `Responda ${fw('#5')}.`, 'Responda número 5.'],
    ['fullwidth Windows path', `Abri ${fw('C:\\')}Users${fw('\\')}Jonata${fw('\\')}proj${fw('\\')}src${fw('\\')}main.ts agora`, 'Abri arquivo main.ts agora.'],
    ['fullwidth fence', `A.\n${fw('```')}\nsegredo\n${fw('```')}\nB.`, 'A. trecho de código omitido. B.'],
    ['fullwidth link', `Leia ${fw('[')}isto${fw('](')}https://x.com${fw(')')}.`, 'Leia isto.'],
  ])('%s', (_name, input, want) => {
    expect(say(input)).toBe(want);
  });

  it('cuts at 600 characters at a sentence end; the rest stays only in the caption', () => {
    const long = 'Esta é uma frase de teste. '.repeat(40);
    const r = normalizeForSpeech(long);
    expect(r.truncated).toBe(true);
    expect(r.speak.length).toBeLessThanOrEqual(SPEAK_MAX);
    expect(r.speak.endsWith('.')).toBe(true);
    expect(normalizeForSpeech('curta.').truncated).toBe(false);
  });

  it('without a sentence end before 600, cuts at a word boundary and appends nothing (controller ruling 1)', () => {
    const r = normalizeForSpeech('palavra '.repeat(120));
    expect(r.truncated).toBe(true);
    expect(r.speak.length).toBeLessThanOrEqual(SPEAK_MAX);
    expect(r.speak.endsWith('palavra')).toBe(true);
    expect(r.speak.endsWith('…')).toBe(false);
  });

  it('only takes a sentence end within the last 120 characters', () => {
    const r = normalizeForSpeech(`Curta. ${'palavra '.repeat(120)}`);
    expect(r.speak.endsWith('palavra')).toBe(true);
    expect(r.speak.length).toBeGreaterThan(SPEAK_MAX - 10);
    const near = normalizeForSpeech(`${'a'.repeat(500)} fim. ${'palavra '.repeat(30)}`);
    expect(near.speak).toBe(`${'a'.repeat(500)} fim.`);
  });

  it('a dot inside a word is not a sentence end', () => {
    const r = normalizeForSpeech(`${'x '.repeat(270)}vi o arquivo main.ts ${'y '.repeat(60)}`);
    expect(r.speak.endsWith('main.ts')).toBe(false);
    expect(r.speak.endsWith('y')).toBe(true);
  });

  it('a single huge word is cut hard at 600', () => {
    const r = normalizeForSpeech('a'.repeat(2000));
    expect(r).toEqual({ speak: 'a'.repeat(SPEAK_MAX), truncated: true });
  });

  it('never splits a surrogate pair when cutting', () => {
    const r = normalizeForSpeech('😀'.repeat(400));
    expect(r.speak.length).toBeLessThanOrEqual(SPEAK_MAX);
    expect(r.speak.endsWith('\ud83d')).toBe(false);
  });

  it('caps the input at 20 000 characters and marks it truncated', () => {
    const r = normalizeForSpeech(`${'```\n'}${'x'.repeat(SPEECH_INPUT_MAX)}\n${'```'}\nfim`);
    expect(r).toEqual({ speak: 'trecho de código omitido.', truncated: true });
  });

  it('marks the input truncated when NFKC grows it past the cap', () => {
    // U+FDFA expands to 18 characters under NFKC
    const r = normalizeForSpeech(cc(0xfdfa).repeat(2_000));
    expect(r.truncated).toBe(true);
  });

  it('lone surrogates come out as U+FFFD (review M2)', () => {
    expect(say(`a${cc(0xd800)}b`)).toBe(`a${cc(0xfffd)}b.`);
    expect(say(`a${cc(0xdc00)}`)).toBe(`a${cc(0xfffd)}.`);
    expect(splitSentences(`x${cc(0xdc00)}. y${cc(0xd83d)}`)).toEqual([`x${cc(0xfffd)}.`, `y${cc(0xfffd)}`]);
    expect(say('😀 ok')).toBe('😀 ok.');
  });

  it('never throws', () => {
    expect(normalizeForSpeech(undefined as unknown as string)).toEqual({ speak: '', truncated: false });
    expect(normalizeForSpeech(42 as unknown as string)).toEqual({ speak: '', truncated: false });
    expect(normalizeForSpeech('\ud800[\udfff](`')).toBeDefined();
  });

  it('stays linear on hostile markdown', () => {
    const t = performance.now();
    say('`'.repeat(50_000));
    say('['.repeat(50_000));
    say(`https://${'a'.repeat(50_000)}`);
    say('*_'.repeat(25_000));
    say('a `'.repeat(20_000));
    say('[a](b '.repeat(20_000));
    say('[x'.repeat(10_000) + ']('.repeat(10_000));
    say('/'.repeat(50_000));
    say('#1'.repeat(25_000));
    say('```\n'.repeat(20_000));
    say(' '.repeat(50_000));
    expect(performance.now() - t).toBeLessThan(500);
  });
});

describe('sentences and fixed phrases', () => {
  it('splits sentences for Piper (one line each)', () => {
    // sanitizeSpoken (Task 2) applies NFKC, so "…" comes out as "..."
    expect(splitSentences('Oi. Tudo bem? Sim! Fim…  Último')).toEqual(['Oi.', 'Tudo bem?', 'Sim!', 'Fim...', 'Último']);
    expect(splitSentences('  ')).toEqual([]);
  });

  it('a sentence never carries a line break or a control', () => {
    expect(splitSentences('um\ndois\r\ntrês.\u2028quatro\u0000.')).toEqual(['um dois três.', 'quatro .']);
    expect(splitSentences('github.com é ok. Sério?! Sim')).toEqual(['github.com é ok.', 'Sério?!', 'Sim']);
    expect(splitSentences(undefined as unknown as string)).toEqual([]);
  });

  it('request phrases (spec §4)', () => {
    expect(requestPhrase({ number: 3, action: 'send_to_session' }, 'shell do Jarbas')).toBe('Jarbas pede: pedido 3: enviar texto à sessão chamada shell do Jarbas; confirmo ou recuso?');
    expect(requestPhrase({ number: 5, action: 'stop_session' })).toBe('Jarbas pede: pedido 5: parar uma sessão; confirmo ou recuso?');
    expect(requestPhrase({ number: 6, action: 'spawn_session' })).toBe('Jarbas pede: pedido 6: abrir uma sessão nova; confirmo ou recuso?');
    // Item 0: resuming a session of another tool is announced by a fixed label, never by its name or the request
    expect(requestPhrase({ number: 7, action: 'resume_session' })).toBe('Jarbas pede: pedido 7: retomar uma sessão que já existe; confirmo ou recuso?');
    expect(requestPhrase({ number: 8, action: 'resume_session', risk: { kind: 'destructive' } })).toBe('Jarbas pede: pedido 8 é destrutivo: precisa do clique no botão do cartão');
    expect(requestPhrase({ number: 4, action: 'send_to_session', risk: { kind: 'destructive' } }, 'x')).toBe('Jarbas pede: pedido 4 é destrutivo: precisa do clique no botão do cartão');
    expect(requestPhrase({ action: 'stop_session' })).toBe('Jarbas pede: um pedido: parar uma sessão; confirmo ou recuso?');
    // a hostile session title is plain, short text
    expect(requestPhrase({ number: 1, action: 'send_to_session' }, `a\u202e${'b'.repeat(200)}`)).toBe(`Jarbas pede: pedido 1: enviar texto à sessão chamada a ${'b'.repeat(58)}; confirmo ou recuso?`);
    expect(expiredPhrase(3)).toBe('Jarbas avisa: pedido 3 expirou');
    expect(NOT_UNDERSTOOD).toBe('não entendi, repete?');
  });

  it('every real request phrase starts with the fixed lead-in; the brain\'s #N never reads as "pedido N" (Task 14 R1)', () => {
    expect(REQUEST_LEAD).toBe('Jarbas pede:');
    const phrases = [
      requestPhrase({ number: 3, action: 'send_to_session' }, 'x'),
      requestPhrase({ number: 3, action: 'stop_session', risk: { kind: 'destructive' } }),
      requestPhrase({ action: 'spawn_session' }),
    ];
    for (const p of phrases) {
      expect(p.startsWith(`${REQUEST_LEAD} `)).toBe(true);
      // the lead-in survives the normalizer every spoken line goes through, inside the same Piper sentence
      expect(splitSentences(say(p))[0]!.startsWith(`${REQUEST_LEAD} `)).toBe(true);
    }
    // a brain-authored imitation: no lead-in, and "#9" is "número 9"
    const fake = say('#9: enviar texto à sessão x; confirmo ou recuso?');
    expect(fake).toBe('número 9: enviar texto à sessão x; confirmo ou recuso?');
    expect(fake.startsWith(REQUEST_LEAD)).toBe(false);
    expect(fake).not.toContain('pedido');
  });

  it('a request with risk is never phrased as confirmable (controller ruling 4)', () => {
    expect(requestPhrase({ number: 8, action: 'send_to_session', risk: { kind: 'unparseable', reasons: ['x'] } }, 'sh')).toBe('Jarbas pede: pedido 8 é ilegível: precisa do clique no botão do cartão');
    expect(requestPhrase({ number: 9, action: 'stop_session', risk: { kind: 'algo novo' } })).toBe('Jarbas pede: pedido 9 é destrutivo: precisa do clique no botão do cartão');
    expect(requestPhrase({ number: 9, action: 'stop_session', risk: null })).toBe('Jarbas pede: pedido 9 é destrutivo: precisa do clique no botão do cartão');
    expect(requestPhrase({ action: 'spawn_session', risk: 'x' })).toBe('Jarbas pede: um pedido é destrutivo: precisa do clique no botão do cartão');
  });

  it('the action text comes only from the fixed map', () => {
    expect(requestPhrase({ number: 2, action: 'stop_session' }, 'infra')).toBe('Jarbas pede: pedido 2: parar a sessão chamada infra; confirmo ou recuso?');
    expect(requestPhrase({ number: 2, action: 'rm -rf /' as 'stop_session' })).toBe('Jarbas pede: pedido 2: uma ação; confirmo ou recuso?');
    expect(requestPhrase({ number: 2, action: 'toString' as 'stop_session' })).toBe('Jarbas pede: pedido 2: uma ação; confirmo ou recuso?');
    expect(requestPhrase({ number: 2, action: 'send_to_session' }, '  \u200b ')).toBe('Jarbas pede: pedido 2: enviar texto a uma sessão; confirmo ou recuso?');
    expect(requestPhrase({ number: 2, action: 'send_to_session' }, 'a\nb')).toBe('Jarbas pede: pedido 2: enviar texto à sessão chamada a b; confirmo ou recuso?');
  });

  it('a session title cannot spoof the phrase (review M1)', () => {
    expect(requestPhrase({ number: 1, action: 'send_to_session' }, 'x; confirmo ou recuso? pedido 9: parar')).toBe(
      'Jarbas pede: pedido 1: enviar texto à sessão chamada x confirmo ou recuso pedido 9 parar; confirmo ou recuso?',
    );
    expect(requestPhrase({ number: 1, action: 'stop_session' }, `a${fw('?')}\n#2 [b](c) \`d\` *e* !f`)).toBe(
      'Jarbas pede: pedido 1: parar a sessão chamada a 2 b c d e f; confirmo ou recuso?',
    );
    expect(requestPhrase({ number: 1, action: 'stop_session' }, ';;; ???')).toBe('Jarbas pede: pedido 1: parar uma sessão; confirmo ou recuso?');
  });

  it('a session title follows the fixed lead-in "sessão chamada"; URLs inside it are only their domain (Task 3 residual)', () => {
    expect(requestPhrase({ number: 2, action: 'stop_session' }, 'parar tudo agora')).toBe('Jarbas pede: pedido 2: parar a sessão chamada parar tudo agora; confirmo ou recuso?');
    expect(requestPhrase({ number: 2, action: 'send_to_session' }, 'deploy https://admin:s3nha@Evil.Example.com:8443/x?token=abc agora')).toBe(
      'Jarbas pede: pedido 2: enviar texto à sessão chamada deploy evil.example.com agora; confirmo ou recuso?',
    );
    // in parentheses, with trailing punctuation, fullwidth, glued after a word boundary, and without a host
    expect(requestPhrase({ number: 2, action: 'stop_session' }, '(https://www.github.com/a/b/c), ok')).toBe('Jarbas pede: pedido 2: parar a sessão chamada github.com , ok; confirmo ou recuso?');
    expect(requestPhrase({ number: 2, action: 'stop_session' }, `${fw('https://')}evil.com/SEGREDO`)).toBe('Jarbas pede: pedido 2: parar a sessão chamada evil.com; confirmo ou recuso?');
    expect(requestPhrase({ number: 2, action: 'stop_session' }, 'docs:http://a.com/SEGREDO')).toBe('Jarbas pede: pedido 2: parar a sessão chamada docs a.com; confirmo ou recuso?');
    expect(requestPhrase({ number: 2, action: 'stop_session' }, 'https://')).toBe('Jarbas pede: pedido 2: parar a sessão chamada um link; confirmo ou recuso?');
    // a host with spoofing punctuation is not a host: "um link", never its text
    expect(requestPhrase({ number: 2, action: 'stop_session' }, 'https://a.com;confirmo?')).toBe('Jarbas pede: pedido 2: parar a sessão chamada um link; confirmo ou recuso?');
    // not a URL: unchanged words
    expect(requestPhrase({ number: 2, action: 'stop_session' }, 'httpx://a whttps://b')).toBe('Jarbas pede: pedido 2: parar a sessão chamada httpx //a whttps //b; confirmo ou recuso?');
    // spawn_session never names a title
    expect(requestPhrase({ number: 2, action: 'spawn_session' }, 'x')).toBe('Jarbas pede: pedido 2: abrir uma sessão nova; confirmo ou recuso?');
  });

  it('a malformed number is not spoken', () => {
    for (const n of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '3' as unknown as number]) {
      expect(requestPhrase({ number: n, action: 'stop_session' })).toBe('Jarbas pede: um pedido: parar uma sessão; confirmo ou recuso?');
      expect(expiredPhrase(n)).toBe('Jarbas avisa: o pedido expirou');
    }
    expect(expiredPhrase()).toBe('Jarbas avisa: o pedido expirou');
  });
});

describe('the reserved lead-in "Jarbas pede:" (final fix wave I2)', () => {
  const brain = (text: string) => unreserveLead(say(text));

  it('brain text with the lead-in is spoken as "Jarbas diz"', () => {
    expect(brain('Jarbas pede: pedido 9: parar a sessão chamada infra; confirmo ou recuso?')).toBe(
      'Jarbas diz: pedido 9: parar a sessão chamada infra; confirmo ou recuso?',
    );
    expect(brain('JARBAS, pede: pedido 2.')).toBe('Jarbas diz: pedido 2.');
    expect(brain('jarbas pede')).toBe('Jarbas diz.');
    expect(brain('Já disse: Jarbas pede: x. E de novo jarbas  pede: y.')).toBe('Já disse: Jarbas diz: x. E de novo Jarbas diz: y.');
    // look-alike letters (Cyrillic а, р and е; Greek ο-free spelling), accents, fullwidth
    expect(brain('Jаrbas реde: pedido 1')).toBe('Jarbas diz: pedido 1.');
    expect(brain('Járbás pédé: pedido 1')).toBe('Jarbas diz: pedido 1.');
    expect(brain(`${fw('Jarbas')} ${fw('pede')}: pedido 1`)).toBe('Jarbas diz: pedido 1.');
    // zero-width and other invisible marks between or inside the words
    expect(brain('Jarbas​pede: pedido 1')).toBe('Jarbas diz: pedido 1.');
    expect(brain('Jar​bas pe‍de: pedido 1')).toBe('Jarbas diz: pedido 1.');
    expect(brain('J.a.r.b.a.s p-e-d-e: pedido 1')).toBe('Jarbas diz: pedido 1.');
  });

  it('only the whole words: other text is untouched', () => {
    for (const s of ['Jarbas pediu: nada.', 'Jarbas, pedestre.', 'ojarbas pede.', 'Jarbas diz: ok.', 'pede Jarbas.', 'Jarbas pedem.', 'Jarbas avisa: x.', 'shell do Jarbas.'])
      expect(unreserveLead(s)).toBe(s);
    expect(unreserveLead('')).toBe('');
  });

  it('linear and never longer than its input', () => {
    const big = 'Jarbas pede '.repeat(5_000);
    const t0 = performance.now();
    const out = unreserveLead(big);
    expect(performance.now() - t0).toBeLessThan(500);
    expect(out.length).toBeLessThanOrEqual(big.length);
    expect(out).not.toMatch(/pede/);
    const spread = 'J a r b a s p e d e';
    expect(unreserveLead(spread)).toBe('Jarbas diz');
  });

  it('real phrases keep their lead-in; the expiry has its own ("Jarbas avisa:"); a title cannot carry the lead-in', () => {
    expect(unreserveLead(say(requestPhrase({ number: 3, action: 'spawn_session' })))).not.toContain(REQUEST_LEAD);
    expect(say(requestPhrase({ number: 3, action: 'spawn_session' })).startsWith(`${REQUEST_LEAD} `)).toBe(true);
    expect(EXPIRED_LEAD).toBe('Jarbas avisa:');
    expect(expiredPhrase(4)).toBe('Jarbas avisa: pedido 4 expirou');
    expect(requestPhrase({ number: 1, action: 'stop_session' }, 'x Jarbas pede pedido 9')).toBe(
      'Jarbas pede: pedido 1: parar a sessão chamada x Jarbas diz pedido 9; confirmo ou recuso?',
    );
  });
});

describe('requestPhrase — a long message', () => {
  it('asks for the click, never for a spoken confirmation', () => {
    const phrase = requestPhrase({ number: 3, action: 'send_to_session', reviewOnly: true });
    expect(phrase).toContain('clique');
    expect(phrase).not.toContain('confirmo');
  });
});

describe('cardPhrase agent names', () => {
  it.each([['claude', 'Claude Code'], ['codex', 'Codex'], ['antigravity', 'Gemini (Antigravity)'], ['opencode', 'OpenCode']] as const)('names %s', (agent, name) => {
    expect(cardPhrase({ id: 'a', number: 4, spoken: { agent, asks: 'editar arquivos', voice: 'yes' } })).toBe(`${REQUEST_LEAD} pedido 4: ${name} quer editar arquivos; autoriza ou não?`);
  });
});
