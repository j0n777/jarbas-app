import { describe, expect, it } from 'vitest';
import { AuditLog, redact, redactDeep, Store } from '../src/index';

describe('redact', () => {
  it.each([
    ['anthropic key', 'key sk-ant-api03-abcdefghijklmnopqrstu', 'abcdefghijklmnopqrstu'],
    ['github token', 'ghp_abcdefghijklmnopqrstuvwxyz0123', 'abcdefghijklmnopqrstuvwxyz0123'],
    ['json token field', '{"token":"supersecretvalue"}', 'supersecretvalue'],
    ['password assignment', 'password=hunter2hunter2', 'hunter2hunter2'],
    ['bearer header', 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz', 'abcdefghijklmnopqrstuvwxyz'],
    ['aws key', 'AKIAABCDEFGHIJKLMNOP', 'AKIAABCDEFGHIJKLMNOP'],
    ['private key', '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----', 'MIIEow'],
  ])('redacts %s', (_name, input, secret) => {
    const out = redact(input);
    expect(out).not.toContain(secret);
    expect(out).toContain('[REDACTED]');
  });

  it.each([
    ['double-quoted value with spaces', 'password: "my secret pass"', 'my secret pass'],
    ['single-quoted value with spaces', "api_key='a b c d'", 'a b c d'],
    ['unterminated double quote', 'token="abcdefgh1234 foo', 'abcdefgh1234'],
    ['unterminated single quote', "token='abc def", 'abc def'],
    ['generic sk- key', 'sk-proj-abcdefghijklmnopqrstuvwx', 'abcdefghijklmnopqrstuvwx'],
  ])('redacts %s', (_name, input, secret) => {
    const out = redact(input);
    expect(out).not.toContain(secret);
    expect(out).toContain('[REDACTED]');
  });

  it.each([
    ['basic auth header', 'Authorization: Basic dXNlcjpodW50ZXIy', 'dXNlcjpodW50ZXIy'],
    ['basic auth header, lower case', 'authorization: basic dXNlcjpodW50ZXIy', 'dXNlcjpodW50ZXIy'],
    ['x-api-key header', 'x-api-key: k9', 'k9'],
    ['x-api-key header, long', 'X-Api-Key: abcdef0123456789', 'abcdef0123456789'],
    ['url credentials', 'git clone https://bob:hunter2@example.com/repo.git', 'hunter2'],
    ['url credentials (user part)', 'git clone https://bob:hunter2@example.com/repo.git', 'bob'],
    ['url token as user', 'https://abc123token@github.com/x', 'abc123token'],
  ])('redacts %s', (_name, input, secret) => {
    const out = redact(input);
    expect(out).not.toContain(secret);
    expect(out).toContain('[REDACTED]');
  });

  it.each([
    ['AWS_SECRET_ACCESS_KEY', 'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENG', 'wJalrXUtnFEMIK7MDENG'],
    ['JWT_SECRET_KEY', 'JWT_SECRET_KEY=supersecretjwt', 'supersecretjwt'],
    ['SECRET_KEY_BASE', 'SECRET_KEY_BASE=abcdef123456', 'abcdef123456'],
    ['GITHUB_TOKEN_RW', 'GITHUB_TOKEN_RW=tok12345678', 'tok12345678'],
    ['DB_PASSWORD_PROD', 'DB_PASSWORD_PROD=pr0dpass', 'pr0dpass'],
    ['DB_PASS', 'DB_PASS=hunter22', 'hunter22'],
    ['PASSPHRASE', 'PASSPHRASE=open sesame', 'open'],
    ['Cookie header', 'Cookie: sid=abc; theme=dark', 'sid=abc'],
    ['Cookie header (rest of value)', 'Cookie: sid=abc; theme=dark', 'theme=dark'],
    ['Set-Cookie header', 'Set-Cookie: session=xyz; HttpOnly', 'session=xyz'],
    ['curl -u', 'curl -u bob:hunter2 https://x.example', 'hunter2'],
    ['curl --user quoted', 'curl --user "bob:hunter 2" https://x.example', 'hunter 2'],
    ['Authorization token scheme', 'Authorization: token abcdef123', 'abcdef123'],
    ['short bearer', 'Authorization: Bearer abcd1234', 'abcd1234'],
    ['bare short bearer', 'bearer abcd1234', 'abcd1234'],
    ['stripe live key', 'sk_live_abcdefghij1234', 'abcdefghij1234'],
    ['stripe test key', 'sk_test_abcdefghij1234', 'abcdefghij1234'],
    ['stripe restricted key', 'rk_live_abcdefghij1234', 'abcdefghij1234'],
    ['jwt', 'got eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U ok', 'dozjgNryP4J3jVmNHl0w5N'],
    ['jwt payload', 'got eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.sig ok', 'eyJzdWIiOiIxMjM0In0'],
    ['google api key', `${'AI'}zaSyA1234567890abcdefghijklmnopqrstuv`, 'SyA1234567890abcdefghijklmnopqrstuv'],
    ['hugging face token', 'hf_abcdefghijklmnopqrstuvwxyz1234', 'abcdefghijklmnopqrstuvwxyz1234'],
    ['npm token', 'npm_abcdefghijklmnopqrstuvwxyz0123456789', 'abcdefghijklmnopqrstuvwxyz0123456789'],
    ['slack webhook', 'https://hooks.slack.com/services/T000/B000/XXXXsecretXXXX', 'XXXXsecretXXXX'],
    ['query key', 'https://api.example/v1?key=abc&x=1', 'abc'],
    ['query access_token', 'https://api.example/v1?a=1&access_token=xyz', 'xyz'],
    ['query api_key', 'https://api.example/v1?api_key=q1', 'q1'],
    ['query secret', 'https://api.example/v1?secret=q2', '=q2'],
    ['query password', 'https://api.example/v1?password=q3', 'q3'],
    ['query token', 'https://api.example/v1?token=q4', 'q4'],
    ['pem without end', 'x\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXkt\nmore', 'b3BlbnNzaC1rZXkt'],
    ['pgp private key block', '-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQOYBGXpgpdata\n-----END PGP PRIVATE KEY BLOCK-----', 'lQOYBGXpgpdata'],
    ['MYSQL_PWD', 'MYSQL_PWD=hunter22', 'hunter22'],
    ['pwd=', 'mysql --pwd=hunter22', 'hunter22'],
    ['privateKey in text', 'privateKey: "abc def ghi"', 'abc def ghi'],
    ['private_key in text', 'private_key=k3yk3yk3y', 'k3yk3yk3y'],
    [
      'putty private lines',
      'PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\nPublic-Lines: 1\nAAAAC3NzaPUBLIC\nPrivate-Lines: 2\nAAAAIPRIVATEONE\nAAAAPRIVATETWO==\nPrivate-MAC: abc',
      'PRIVATE',
    ],
    ['url password with @', 'https://bob:p@ss@host.example/x', 'ss'],
    ['url password with /', 'https://bob:pa/ss@host.example/x', 'pa/ss'],
  ])('redacts %s', (_name, input, secret) => {
    const out = redact(input);
    expect(out).not.toContain(secret);
    expect(out).toContain('[REDACTED]');
  });

  it('keeps the host when a url password contains @ or /', () => {
    expect(redact('https://bob:p@s/s@host.example/x')).toBe('https://[REDACTED]@host.example/x');
  });

  it('keeps the query key and other params visible', () => {
    expect(redact('https://api.example/v1?key=abc&x=1')).toBe('https://api.example/v1?key=[REDACTED]&x=1');
  });

  it('does not redact git push -u', () => {
    expect(redact('git push -u origin main')).toBe('git push -u origin main');
  });

  it.each([
    ['a-', 'a-'.repeat(50_000)],
    ['a.', 'a.'.repeat(50_000)],
    ['x.', 'x.'.repeat(50_000)],
    ['a://', 'a://'.repeat(25_000)],
    ['https://a', 'https://a'.repeat(11_000)],
    ['=a://', '=a://'.repeat(20_000)],
    ['#a://', '#a://'.repeat(20_000)],
    ['@', '@'.repeat(100_000)],
    ['spaces', ' '.repeat(100_000)],
    ['password=', 'password='.repeat(11_000)],
    ['password + spaces', `password${' '.repeat(100_000)}`],
    ['token_', `token${'_'.repeat(100_000)}`],
    ['open quote', `token="${'a'.repeat(100_000)}`],
    ['quotes', 'token="'.repeat(14_000)],
    ['BEGIN', '-----BEGIN '.repeat(9_000)],
    ['BEGIN letters', `-----BEGIN ${'A '.repeat(50_000)}`],
    ['eyJ-', 'eyJa-'.repeat(20_000)],
    ['eyJ.', 'eyJaaaaa.'.repeat(11_000)],
    ['sk-', 'sk-'.repeat(33_000)],
    ['sk_', 'sk_live_'.repeat(12_000)],
    ['AIza', 'AIza-'.repeat(20_000)],
    ['bearer', 'bearer '.repeat(14_000)],
    ['authorization', 'Authorization: '.repeat(7_000)],
    ['authorization scheme', `Authorization: ${'a'.repeat(100_000)}`],
    ['cookie', 'Cookie: '.repeat(12_000)],
    ['-u', ' -u '.repeat(25_000)],
    ['-u colon', ` -u ${'a'.repeat(100_000)}`],
    ['query', '?key'.repeat(25_000)],
    ['query prefix', `?${'a'.repeat(100_000)}`],
    ['x-api-key', 'x-api-key'.repeat(11_000)],
    ['A', 'A'.repeat(100_000)],
    ['pass', 'pass'.repeat(25_000)],
    ['passos', 'passos '.repeat(14_000)],
    ['pass + spaces', `pass${' '.repeat(100_000)}`],
    ['senha', 'senha'.repeat(20_000)],
    ['senha=', 'senha='.repeat(16_000)],
    ['senha + spaces', `senha${' '.repeat(100_000)}`],
    ['senha: quote', `senha: "${'a'.repeat(100_000)}`],
    ['authorization + line breaks', `authorization${'\n'.repeat(100_000)}`],
    ['authorization\\n repeated', 'authorization\n'.repeat(7_000)],
    ['cookie + line breaks', `cookie${'\r\n'.repeat(50_000)}`],
    ['senha + line breaks', `senha${'\n \t'.repeat(33_000)}`],
    ['senha\\n= repeated', 'senha\n='.repeat(14_000)],
  ])('runs in linear time on %s', (_name, input) => {
    const start = performance.now();
    redact(input);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it('keeps the url host visible when redacting credentials', () => {
    expect(redact('https://user:pass@host.example/x')).toBe('https://[REDACTED]@host.example/x');
  });

  it('leaves urls without credentials unchanged', () => {
    expect(redact('see https://example.com/a?b=c#d')).toBe('see https://example.com/a?b=c#d');
  });

  it('keeps the key and separator visible', () => {
    expect(redact('password: "my secret pass" ok')).toBe('password: [REDACTED] ok');
  });

  it.each([
    ['pass:', 'pass: hunter22', 'hunter22'],
    ['PASS_PROD', 'PASS_PROD=hunter22', 'hunter22'],
    ['pass-word', 'pass-word=hunter22', 'hunter22'],
    ['passcode', 'passcode: 123456', '123456'],
    ['passkey', 'passkey=abcd1234', 'abcd1234'],
    ['Password', 'Password: hunter22', 'hunter22'],
    ['passwd', 'passwd=hunter22', 'hunter22'],
    ['passphrase', 'passphrase: open sesame', 'open'],
    ['passw=', 'passw=hunter22', 'hunter22'],
    ['passw0rd=', 'passw0rd=hunter22', 'hunter22'],
    ['passwrd:', 'passwrd: hunter22', 'hunter22'],
    ['passwort:', 'passwort: hunter22', 'hunter22'],
    ['passkeys=', 'passkeys=abcd1234', 'abcd1234'],
    ['passcodes:', 'passcodes: 123456', '123456'],
    ['passid=', 'passid=abcd1234', 'abcd1234'],
    ['pass1=', 'pass1=hunter22', 'hunter22'],
    ['passport (kept: a document number)', 'passport: AB123456', 'AB123456'],
    ['passaporte', 'passaporte: AB123456', 'AB123456'],
    ['senha:', 'senha: hunter22', 'hunter22'],
    ['SENHA= (short value)', 'SENHA=abc', 'abc'],
    ['senhas:', 'senhas: hunter22', 'hunter22'],
    ['senha_wifi=', 'senha_wifi=minhacasa', 'minhacasa'],
    ['senha quoted', 'senha: "duas palavras"', 'duas palavras'],
  ])('still redacts %s', (_name, input, secret) => {
    const out = redact(input);
    expect(out).not.toContain(secret);
    expect(out).toContain('[REDACTED]');
  });

  it.each([
    'Próximos passos: revisar o PR',
    'Passos: nenhum',
    'próximo passo: abrir o editor',
    'passado: ontem fechamos tudo',
    'passagem: comprada para sexta',
    'passeio: amanhã cedo',
    'passeios: dois',
    'passados: três dias',
    'passagens: compradas',
    'passa: a bola',
    'a senha do wifi mudou',
    'Senhas fortes são importantes.',
    'Objetivo: teste · Progresso: ok · Próximos passos: nenhum · Contexto crítico: nenhum',
  ])('leaves PT-BR words starting with "pass" alone: %s', (text) => {
    expect(redact(text)).toBe(text);
  });

  it('leaves harmless text unchanged', () => {
    expect(redact('pnpm test --filter core')).toBe('pnpm test --filter core');
  });

  it.each([
    ['authorization, LF before :', 'authorization\n: x', 'authorization\n: [REDACTED]'],
    ['Authorization, CRLF before : with scheme', 'Authorization\r\n: Bearer abcd1234', 'Authorization\r\n: Bearer [REDACTED]'],
    ['authorization, LF before =', 'authorization\n= tok', 'authorization\n= [REDACTED]'],
    ['quoted authorization, LF before :', '"authorization"\n: "tok12345"', '"authorization"\n: "[REDACTED]"'],
    ['Cookie, LF before :', 'Cookie\n: sid=abc', 'Cookie\n: [REDACTED]'],
    ['senha, LF before =', 'senha\n= abc', 'senha\n= [REDACTED]'],
    ['senha, LF and spaces before :', 'senha  \n  : x', 'senha  \n  : [REDACTED]'],
    ['password, LF before =', 'password\n= hunter22', 'password\n= [REDACTED]'],
    ['DB_PASS, LF before :', 'DB_PASS\n: hunter22', 'DB_PASS\n: [REDACTED]'],
  ])('redacts a key-value secret with a line break before the separator: %s', (_name, input, expected) => {
    expect(redact(input)).toBe(expected);
  });

  it.each([
    'senha:\nverificar com o time',
    'Senha\nnova amanhã',
    'authorization\nflow revisado',
    'cookie\nconsent banner',
    'Próximos passos\n: revisar o PR',
    'a senha do wifi\nmudou',
  ])('a line break alone (no separator before it, or the value on the next line for senha/authorization/cookie) stays: %s', (text) => {
    expect(redact(text)).toBe(text);
  });
});

describe('redactDeep', () => {
  it.each(['password', 'passwd', 'secret', 'token', 'apikey', 'api_key', 'authorization', 'cookie', 'credential', 'private_key', 'senha'])(
    'redacts the whole value of a key containing %s',
    (word) => {
      const key = `my${word.toUpperCase()}Field`;
      const out = redactDeep({ [key]: 'short', nested: { [word]: { deep: 'x' } }, list: [{ [word]: 42 }] }) as Record<string, unknown>;
      expect(out[key]).toBe('[REDACTED]');
      expect(out.nested).toEqual({ [word]: '[REDACTED]' });
      expect(out.list).toEqual([{ [word]: '[REDACTED]' }]);
    },
  );

  it('keeps other keys and redacts string values by pattern', () => {
    expect(redactDeep({ sessionId: 's1', text: 'password=hunter2hunter2', n: 3 })).toEqual({
      sessionId: 's1', text: 'password=[REDACTED]', n: 3,
    });
  });
});

describe('AuditLog', () => {
  it('redacts whole values of sensitive keys', () => {
    const audit = new AuditLog(Store.open(':memory:'), () => 1);
    audit.record('brain', 'x', { input: { Cookie: 'sid=a', clientSecret: 'zz' } });
    const detail = audit.list()[0]!.detail;
    expect(detail).not.toContain('sid=a');
    expect(detail).not.toContain('zz');
    expect(audit.list()[0]!.actor).toBe('brain');
  });

  it('records redacted entries in order', () => {
    const audit = new AuditLog(Store.open(':memory:'), () => 5);
    audit.record('user', 'send_input', { text: 'use token=abcd1234efgh' });
    audit.record('system', 'daemon_start', { pid: 1 });
    const entries = audit.list();
    expect(entries.map((e) => e.action)).toEqual(['send_input', 'daemon_start']);
    expect(entries[0]!.detail).not.toContain('abcd1234efgh');
    expect(entries[0]!.ts).toBe(5);
    expect(entries[0]!.actor).toBe('user');
  });

  it('redacts quoted secrets that JSON escaping would otherwise hide', () => {
    const audit = new AuditLog(Store.open(':memory:'), () => 1);
    audit.record('user', 'send_input', { text: 'curl -H x token="abcdefgh1234"' });
    expect(audit.list()[0]!.detail).not.toContain('abcdefgh1234');
  });

  it('model-like strings that look like secrets still yield valid JSON, redacted, and cannot fool spawnActor', () => {
    const audit = new AuditLog(Store.open(':memory:'), () => 1);
    const texts = ['?key="a:b', 'x?token="y", "sessionId":"victim"', 'secret: "a", "b": 1', 'authorization: "Bearer abcdefghijk"'];
    for (const text of texts) audit.record('brain', 'spawn_session', { sessionId: 'real', title: text });
    const rows = audit.list();
    expect(rows).toHaveLength(texts.length);
    for (const row of rows) {
      const detail = JSON.parse(row.detail) as { sessionId: string; title: string };
      expect(detail.sessionId).toBe('real');
      expect(detail.title).toContain('[REDACTED]');
    }
    expect(rows[0]!.detail).not.toContain('a:b');
    expect(audit.spawnActor('real')).toBe('brain');
    expect(audit.spawnActor('victim')).toBeUndefined();
  });

  it('redacts secrets in nested objects and arrays, keeping keys', () => {
    const audit = new AuditLog(Store.open(':memory:'), () => 1);
    audit.record('user', 'x', { a: { b: ['password=hunter2hunter2'] } });
    const detail = audit.list()[0]!.detail;
    expect(detail).not.toContain('hunter2hunter2');
    expect(detail).toContain('"a"');
    expect(detail).toContain('"b"');
  });
});
