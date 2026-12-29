/**
 * Every pattern must stay linear on adversarial input (see the timing tests): token rules start only where no
 * token character precedes (so a failed scan is never retried from inside the same run), and unbounded
 * scans are anchored to rare literals.
 */
const B = '(?<![A-Za-z0-9_-])';
const re = (source: string, flags = 'g') => new RegExp(source, flags);

const RULES: ReadonlyArray<readonly [RegExp, string]> = [
  // A PEM/PGP private key, through its END line, or to the end of the text when the END line is missing.
  [
    /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g,
    '[REDACTED]',
  ],
  // PuTTY .ppk: the base64 lines following "Private-Lines: N".
  [/(Private-Lines:[ \t]*\d{1,4}[ \t]*\r?\n)(?:[A-Za-z0-9+/=]+(?:\r?\n|$))+/g, '$1[REDACTED]\n'],
  // Credentials inside a URL: everything between :// and the last @ of the token (passwords may hold @ or /).
  // The scan never crosses another "://", so runs of schemes cannot make it quadratic.
  [/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,31}:\/\/)(?:[^\s"'<>:]|:(?!\/\/)){1,256}@/gi, '$1[REDACTED]@'],
  [/(https:\/\/hooks\.slack\.com\/services\/)[A-Za-z0-9/_-]+/g, '$1[REDACTED]'],
  [re(`${B}sk-ant-[A-Za-z0-9_-]{10,}`), '[REDACTED]'],
  [re(`${B}sk-[A-Za-z0-9_-]{20,}`), '[REDACTED]'],
  [re(`${B}[sr]k_(?:live|test)_[A-Za-z0-9]{8,}`), '[REDACTED]'],
  [re(`${B}gh[pousr]_[A-Za-z0-9]{20,}`), '[REDACTED]'],
  [re(`${B}github_pat_[A-Za-z0-9_]{20,}`), '[REDACTED]'],
  [re(`${B}AIza[0-9A-Za-z_-]{35}`), '[REDACTED]'],
  [re(`${B}hf_[A-Za-z0-9]{30,}`), '[REDACTED]'],
  [re(`${B}npm_[A-Za-z0-9]{36,}`), '[REDACTED]'],
  [re(`${B}eyJ[A-Za-z0-9_-]{4,}\\.eyJ[A-Za-z0-9_-]{2,}\\.[A-Za-z0-9_-]*`), '[REDACTED]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]'],
  [re(`${B}xox[abprs]-[A-Za-z0-9-]{10,}`), '[REDACTED]'],
  // Authorization header of any scheme (Basic, Bearer, token, …): the scheme stays, the credential goes.
  // Key-value rules accept any whitespace, line breaks included, between the key and its separator ("authorization\n:
  // x", as a card field or a message keeps it); the value itself stays on the separator's line. A single \s* class
  // before a literal separator keeps them linear.
  [/(\bauthorization"?\s*[:=][ \t]*"?(?:[A-Za-z][A-Za-z-]{0,20}[ \t]+)?)[^\s"',]+/gi, '$1[REDACTED]'],
  [/(\bbearer[ \t]+)[A-Za-z0-9._~+/-]{8,}=*/gi, '$1[REDACTED]'],
  [/(\b(?:set-)?cookie"?\s*:[ \t]*)[^\r\n"']+/gi, '$1[REDACTED]'],
  [/(\bx-api-key"?\s*[:=]\s*"?)[^\s"',}]+/gi, '$1[REDACTED]'],
  // curl -u / --user user:pass (a colon is required, so `git push -u origin` is left alone).
  [
    /((?:^|\s)(?:-u|--user)(?:[ \t]+|=))(?:"[^"\r\n:]*:[^"\r\n]*"|'[^'\r\n:]*:[^'\r\n]*'|[^\s"':]*:[^\s"']*)/g,
    '$1[REDACTED]',
  ],
  // Sensitive query parameters (?key=, &access_token=, …), keeping the other parameters; a quoted value goes whole.
  [/([?&][\w.-]{0,40}?(?:key|token|secret|password|passwd)=)(?:"[^"&#\s]*"?|'[^'&#\s]*'?|[^&#\s"']+)/gi, '$1[REDACTED]'],
  // key=value / key: value where the key name contains a sensitive word (AWS_SECRET_ACCESS_KEY, DB_PASS, …).
  // `pass…` keeps its breadth (passw0rd, passwort, passkeys, passid, passport…) except the PT-BR words that start
  // with it (passo(s), passado(s), passagem/ns, passeio(s), passa…): "Próximos passos:" is not a secret.
  [
    /((?:password|passwd|passphrase|(?<![a-z])pass(?!(?:os|o|ad[oa]s?|ag(?:em|ens)|e(?:io|ios|i|ou|ar)|a)(?![a-z]))|(?<![a-z])pwd|secret|token|api[_-]?key|private[_-]?key)[\w-]{0,40}"?\s*[=:]\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|["'][^\r\n]*|[^\s"',}]{4,})/gi,
    '$1[REDACTED]',
  ],
  // PT-BR: senha / senhas (senha_wifi, …) as a key, any value length; the bare word in prose ("a senha do wifi") stays.
  [
    /((?<![a-z])senhas?[\w-]{0,40}"?\s*[=:][ \t]*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|["'][^\r\n]*|[^\s"',}]+)/gi,
    '$1[REDACTED]',
  ],
];

export function redact(text: string): string {
  return RULES.reduce((acc, [pattern, replacement]) => acc.replace(pattern, replacement), text);
}

/** Key names whose whole value is a secret, whatever it looks like. */
const SENSITIVE_KEY = /password|passwd|senha|secret|token|api[_-]?key|authorization|cookie|credential|private[_-]?key/i;

/** Redacts strings by pattern and replaces the entire value of any sensitively named key. */
export function redactDeep(value: unknown): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SENSITIVE_KEY.test(k) ? '[REDACTED]' : redactDeep(v)]));
  }
  return value;
}
