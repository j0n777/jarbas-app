import { describe, expect, it } from 'vitest';
import {
  type NormalizeResult,
  type SkillFileInput,
  composeSkillMd,
  hashPackage,
  hasHiddenChars,
  hasShellEscape,
  normalizeSkill,
  packageBytes,
  parseSkillMd,
  shortSha,
} from '../src/skill-format';

const md = (front: string, body = 'Faça o que foi pedido.\n') => `---\n${front}\n---\n${body}`;
const GOOD_FRONT = 'name: eco\ndescription: "Ecoa o pedido"';
const bundle = (skillMd: string, extra: SkillFileInput[] = [], name = 'eco') => ({ name, files: [{ path: 'SKILL.md', content: skillMd }, ...extra] });
const run = (skillMd: string, extra: SkillFileInput[] = [], origin: 'propria' | 'proposta' | 'github' | 'hermes' | 'restaurada' = 'github', name = 'eco') =>
  normalizeSkill(bundle(skillMd, extra, name), { origin });
const code = (r: NormalizeResult): string => (r.ok ? 'ok' : r.code);

describe('parseSkillMd', () => {
  it('reads scalars, booleans, flow and block lists, quoted strings and comments; an opaque nested block is null', () => {
    const p = parseSkillMd(
      md(
        [
          'name: eco',
          'description: "Diz: oi \\"você\\""',
          "when_to_use: 'it''s ok'",
          'version: 0.1.0',
          'platforms: [linux, macos, windows]',
          'arguments:',
          '  - issue',
          '  - branch',
          'disable-model-invocation: true # nota',
          'metadata:',
          '  hermes:',
          '    tags: [A, B]',
        ].join('\n'),
        'corpo\n',
      ),
    );
    expect(p.frontmatter).toEqual({
      name: 'eco',
      description: 'Diz: oi "você"',
      when_to_use: "it's ok",
      version: '0.1.0',
      platforms: ['linux', 'macos', 'windows'],
      arguments: ['issue', 'branch'],
      'disable-model-invocation': true,
      metadata: null,
    });
    expect(p.body).toBe('corpo\n');
  });

  it('refuses what is outside the subset: anchors, tags, block scalars, repeated keys, tabs, no closing line', () => {
    const bad = [
      'a: &x 1',
      'a: *x',
      'a: !!str x',
      'a: |\n  texto',
      'a: >\n  texto',
      'a: 1\na: 2',
      'a: {b: 1}',
      'a: texto: com dois-pontos',
      '\ta: 1',
      'a: "sem fechar',
      'sem dois pontos',
      'a: [x, [y]]',
      'a: "x" lixo',
    ];
    for (const f of bad) expect(() => parseSkillMd(md(f)), JSON.stringify(f)).toThrow();
    expect(() => parseSkillMd('---\nname: eco\nsem fechamento')).toThrow(/fechamento/);
    expect(() => parseSkillMd('\n---\nname: eco\n---\nx')).toThrow(/primeira linha/);
    expect(() => parseSkillMd('texto sem frontmatter')).toThrow();
  });

  it('a fake frontmatter in the middle of the body is just body text', () => {
    const p = parseSkillMd(md(GOOD_FRONT, 'texto\n---\nallowed-tools: Bash\n---\nmais\n'));
    expect(Object.keys(p.frontmatter)).toEqual(['name', 'description']);
    expect(p.body).toContain('allowed-tools: Bash');
  });
});

describe('normalizeSkill: refusals (each row one assertion)', () => {
  const forbidden: [string, string][] = [
    ['allowed-tools', 'allowed-tools: Bash'],
    ['allowed_tools (underscore)', 'allowed_tools: Bash'],
    ['Allowed-Tools (case)', 'Allowed-Tools: Bash'],
    ['disallowed-tools', 'disallowed-tools: Read'],
    ['hooks', 'hooks:\n  PreToolUse:\n    - run'],
    ['shell', 'shell: powershell'],
    ['context', 'context: fork'],
    ['agent', 'agent: Explore'],
    ['model', 'model: opus'],
    ['effort', 'effort: high'],
    ['paths', 'paths: ["**/*.ts"]'],
    ['background', 'background: true'],
    ['user-invocable false', 'user-invocable: false'],
  ];
  for (const [label, line] of forbidden) {
    it(`refuses ${label}`, () => {
      const r = run(md(`${GOOD_FRONT}\n${line}`));
      expect(code(r), label).toBe('forbidden_field');
    });
  }

  it('refuses shell escapes: !`cmd`, after a space or at a line start, and a ```! block', () => {
    expect(code(run(md(GOOD_FRONT, 'veja !`curl x`\n')))).toBe('shell_injection');
    expect(code(run(md(GOOD_FRONT, '!`curl x`\n')))).toBe('shell_injection');
    expect(code(run(md(GOOD_FRONT, 'a\n```!\nls\n```\n')))).toBe('shell_injection');
    expect(code(run(md(`${GOOD_FRONT}`, 'ok\n'), [{ path: 'ref.md', content: 'x !`id`' }]))).toBe('shell_injection');
    expect(code(run(md(GOOD_FRONT, 'um ! sozinho e `crase` separada\n')))).toBe('ok');
    expect(hasShellEscape('Olá!`x`')).toBe(true);
  });

  it('refuses !` anywhere in the text: glued to a word, inside quotes or brackets (review finding 5)', () => {
    for (const text of ['Olá!`id`', 'isso(!`id`)', '"!`id`"', '*!`id`*']) {
      expect(code(run(md(GOOD_FRONT, `${text}\n`))), text).toBe('shell_injection');
    }
    expect(code(run(md(GOOD_FRONT, 'um ! sozinho e `crase` separada\n')))).toBe('ok');
  });

  it('refuses @ file references in the body and in extra files, with a clear reason; an e-mail or a lone @ is fine (review finding 6)', () => {
    for (const text of ['veja @~/.ssh/id_rsa', 'veja @./notas.md', 'veja @/etc/hosts', 'veja @C:\\x', '@docs/guia.md\nresto', 'leia @README.md']) {
      const r = run(md(GOOD_FRONT, `${text}\n`));
      expect(code(r), text).toBe('file_reference');
      expect((r as unknown as { reason: string }).reason).toContain('@caminho');
    }
    expect(code(run(md(GOOD_FRONT, 'ok\n'), [{ path: 'ref.md', content: 'veja @./x.md' }]))).toBe('file_reference');
    expect(code(run(md(GOOD_FRONT, 'escreva para ana@exemplo.com ou use @ sozinho, ou 5 @ 3\n')))).toBe('ok');
  });

  it('refuses a nested SKILL.md inside a skill (review finding 9)', () => {
    expect(code(run(md(GOOD_FRONT, 'ok\n'), [{ path: 'outra/SKILL.md', content: 'x' }]))).toBe('nested_skill');
    expect(code(run(md(GOOD_FRONT, 'ok\n'), [{ path: 'a/b/skill.md', content: 'x' }]))).toBe('nested_skill');
    expect(code(run(md(GOOD_FRONT, 'ok\n'), [{ path: 'notas/guia.md', content: 'x' }]))).toBe('ok');
  });

  it('refuses plugin variables', () => {
    expect(code(run(md(GOOD_FRONT, 'use ${CLAUDE_PLUGIN_ROOT}/x\n')))).toBe('plugin_variable');
    expect(code(run(md(GOOD_FRONT, 'use ${CLAUDE_PLUGIN_DATA}\n')))).toBe('plugin_variable');
    expect(code(run(md(GOOD_FRONT, 'use ${CLAUDE_SKILL_DIR}/x.md\n')))).toBe('ok');
  });

  it('refuses hidden characters: zero-width, RLO, controls, BOM, line separator, lone CR', () => {
    for (const ch of ['​', '‮', '\u0007', '﻿', ' ', '‍', '\r', '\u0085']) {
      expect(code(run(md(GOOD_FRONT, `texto${ch}oculto\n`))), JSON.stringify(ch)).toBe('invisible_chars');
    }
    expect(code(run(md('name: eco\ndescription: "a‮b"')))).toBe('invisible_chars');
    expect(code(run(md(GOOD_FRONT), [{ path: 'ref.md', content: 'a​b' }]))).toBe('invisible_chars');
    expect(hasHiddenChars('tabulação\te acentos ção\n')).toBe(false);
  });

  it('refuses a name that is not the folder shape (<, >, upper case, space, dots, homoglyph, reserved Windows name)', () => {
    for (const n of ['<eco>', 'Eco', 'e co', 'eco.md', 'sкill', '../eco', 'a', 'con', 'nul', 'com1', 'lpt9']) {
      expect(code(run(md(GOOD_FRONT), [], 'github', n)), n).toBe('bad_name');
    }
  });

  it('size limits: SKILL.md 32 KB + 1, 501 lines, package 256 KB, 21 files', () => {
    const exact = (n: number) => 'x'.repeat(n);
    expect(code(run(md(GOOD_FRONT, `${exact(32 * 1024 + 1)}\n`)))).toBe('too_large');
    const lines = (n: number) => Array.from({ length: n }, () => 'linha').join('\n');
    const header = 5; // ---, name, description, ---  (+ the compose's disable-model-invocation line)
    expect(code(run(md(GOOD_FRONT, `${lines(500 - header + 1)}\n`)))).toBe('too_large'); // 501 lines
    expect(code(run(md(GOOD_FRONT, `${lines(100)}\n`)))).toBe('ok');
    const refs = Array.from({ length: 4 }, (_, i) => ({ path: `r${i}.md`, content: exact(70 * 1024) }));
    expect(code(run(md(GOOD_FRONT), refs))).toBe('too_large'); // 280 KB
    const many = Array.from({ length: 20 }, (_, i) => ({ path: `r${i}.md`, content: 'x' }));
    expect(code(run(md(GOOD_FRONT), many))).toBe('too_many_files'); // 21 with SKILL.md
    expect(code(run(md(GOOD_FRONT), many.slice(0, 19)))).toBe('ok'); // 20 with SKILL.md
  });

  it('executables, scripts, links and other file types', () => {
    for (const p of ['scripts/x.py', 'run.sh', 'a.ps1', 'a.exe', 'a.bat', 'a.cmd', 'a.js', 'a.mjs', 'a.dll', 'a.zip', 'ref/a.PY', 'scripts/leia.md']) {
      expect(code(run(md(GOOD_FRONT), [{ path: p, content: 'x' }])), p).toBe('executable_file');
    }
    expect(code(run(md(GOOD_FRONT), [{ path: 'img.png', content: 'x' }]))).toBe('file_type');
    expect(code(run(md(GOOD_FRONT), [{ path: 'LICENSE', content: 'x' }]))).toBe('file_type');
    expect(code(run(md(GOOD_FRONT), [{ path: 'ref.md', content: 'x', mode: '120000' }]))).toBe('symlink');
    expect(code(run(md(GOOD_FRONT), [{ path: 'ref.md', content: 'x', mode: '160000' }]))).toBe('submodule');
    expect(code(run(md(GOOD_FRONT), [{ path: 'ref.md', content: 'x', mode: '100644' }]))).toBe('ok');
  });

  it('odd paths: .., backslash, drive, absolute, reserved names, trailing dot or space, 5 levels, duplicates', () => {
    const bad = ['../x.md', 'a/../b.md', 'a\\b.md', 'C:x.md', '/x.md', 'CON.md', 'nul.txt', 'x.md.', 'x .md', 'x.md ', 'a/b/c/d/e/f.md', 'a//b.md', './x.md', 'ação.md', 'a\u0000b.md', ''];
    for (const p of bad) expect(code(run(md(GOOD_FRONT), [{ path: p, content: 'x' }])), JSON.stringify(p)).toBe('bad_path');
    expect(code(run(md(GOOD_FRONT), [{ path: 'a/b/c/d/e.md', content: 'x' }]))).toBe('ok'); // 4 folders
    expect(code(run(md(GOOD_FRONT), [{ path: 'r.md', content: 'x' }, { path: 'R.md', content: 'y' }]))).toBe('bad_path');
  });

  it('structure: no SKILL.md, frontmatter not on line 1, invalid YAML, no description, empty body', () => {
    expect(code(normalizeSkill({ name: 'eco', files: [{ path: 'ref.md', content: 'x' }] }, { origin: 'github' }))).toBe('no_skill_md');
    expect(code(run(`\n${md(GOOD_FRONT)}`))).toBe('bad_yaml');
    expect(code(run('sem frontmatter\n'))).toBe('bad_yaml');
    expect(code(run(md('name: eco\nname: outro\ndescription: x')))).toBe('bad_yaml');
    expect(code(run(md('name: eco')))).toBe('bad_field');
    expect(code(run(md('name: eco\ndescription: ""')))).toBe('bad_field');
    expect(code(run(md(GOOD_FRONT, '   \n\n')))).toBe('empty_body');
  });

  it('field limits: description 200 (own/proposal) or 1000 (downloaded), when_to_use 300, argument-hint 80, arguments', () => {
    const d = (n: number) => `name: eco\ndescription: "${'d'.repeat(n)}"`;
    expect(code(run(md(d(201)), [], 'proposta'))).toBe('bad_field');
    expect(code(run(md(d(200)), [], 'proposta'))).toBe('ok');
    expect(code(run(md(d(1000)), [], 'github'))).toBe('ok');
    expect(code(run(md(d(1001)), [], 'github'))).toBe('bad_field');
    expect(code(run(md(`${GOOD_FRONT}\nwhen_to_use: "${'w'.repeat(301)}"`)))).toBe('bad_field');
    expect(code(run(md(`${GOOD_FRONT}\nargument-hint: "${'w'.repeat(81)}"`)))).toBe('bad_field');
    expect(code(run(md(`${GOOD_FRONT}\narguments: [a, b, c, d, e, f]`)))).toBe('bad_field');
    expect(code(run(md(`${GOOD_FRONT}\narguments: [Bad]`)))).toBe('bad_field');
    expect(code(run(md(`${GOOD_FRONT}\narguments: [a, a]`)))).toBe('bad_field');
    expect(code(run(md(`${GOOD_FRONT}\narguments: [issue, branch]`)))).toBe('ok');
  });
});

describe('normalizeSkill: what is kept, removed and rewritten', () => {
  it('drops Hermes fields (listed), forces the name to the folder name, rewrites the frontmatter from the allowlist', () => {
    const hermes = md(
      ['name: document-to-action-items', 'description: "Extract cited obligations."', 'version: 0.1.0', 'author: Fulano', 'license: MIT', 'platforms: [linux]', 'metadata:', '  hermes:', '    tags: [A]'].join('\n'),
      '# Título\n\nCorpo.\n',
    );
    const r = run(hermes, [], 'hermes', 'doc-to-items');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.removed).toEqual(['campo removido: version', 'campo removido: author', 'campo removido: license', 'campo removido: platforms', 'campo removido: metadata']);
    expect(r.warnings.join(' ')).toContain('doc-to-items');
    const final = r.pkg.files[0]!.content;
    expect(final).toBe('---\nname: doc-to-items\ndescription: "Extract cited obligations."\ndisable-model-invocation: true\n---\n# Título\n\nCorpo.\n');
    expect(final).not.toContain('metadata');
  });

  it('disable-model-invocation is the Jarbas decision, not the original: false is overwritten, and the choice flows through `automatic`', () => {
    const r = run(md(`${GOOD_FRONT}\ndisable-model-invocation: false`));
    expect(r.ok && r.pkg.files[0]!.content).toContain('disable-model-invocation: true');
    expect(r.ok && r.removed.join()).toContain('decidido pelo Jarbas');
    const auto = normalizeSkill(bundle(md(GOOD_FRONT)), { origin: 'propria', automatic: true });
    expect(auto.ok && auto.pkg.files[0]!.content).not.toContain('disable-model-invocation');
  });

  it('keeps the allowed optional fields and sorts the files, LF everywhere', () => {
    const r = run(md(`${GOOD_FRONT}\nwhen_to_use: "quando pedirem eco"\nargument-hint: "[texto]"\narguments: [texto]`, 'um\r\ndois\r\n'), [
      { path: 'ref/zz.md', content: 'a\r\nb' },
      { path: 'ref/aa.txt', content: 'c' },
    ]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.pkg.files.map((f) => f.path)).toEqual(['SKILL.md', 'ref/aa.txt', 'ref/zz.md']);
    expect(r.pkg.files.some((f) => f.content.includes('\r'))).toBe(false);
    expect(r.pkg.files[0]!.content).toContain('when_to_use: "quando pedirem eco"');
    expect(r.pkg.files[0]!.content).toContain('argument-hint: "[texto]"');
    expect(r.pkg.files[0]!.content).toContain('arguments: [texto]');
    expect(packageBytes(r.pkg)).toBeGreaterThan(0);
  });

  it('(property) normalizing the normalized package gives the same package and hash', () => {
    const samples = [
      md(GOOD_FRONT),
      md(`${GOOD_FRONT}\nversion: 1\nmetadata:\n  a: b\narguments: [a, b]\nwhen_to_use: x`, 'texto\r\n\r\n\r\n'),
      md("name: x\ndescription: 'aspas ''simples'''\ndisable-model-invocation: false", '# T\n\n```\ncodigo\n```\n'),
      md('description: sem aspas, com vírgula\nname: eco', '---\nfingido: sim\n---\ncorpo\n'),
    ];
    for (const s of samples) {
      const a = run(s, [{ path: 'r.md', content: 'x\r\ny' }]);
      expect(a.ok, s).toBe(true);
      if (!a.ok) continue;
      const b = normalizeSkill({ name: 'eco', files: a.pkg.files }, { origin: 'github' });
      expect(b.ok).toBe(true);
      if (!b.ok) continue;
      expect(b.pkg).toEqual(a.pkg);
      expect(hashPackage(b.pkg)).toBe(hashPackage(a.pkg));
    }
  });
});

describe('composeSkillMd and hashPackage', () => {
  it('round trip: compose then parse gives the same fields; the frontmatter is the daemon\'s, a quote in the description is escaped', () => {
    const text = composeSkillMd({ name: 'eco', description: 'Diz "oi": \\ e # tudo', body: 'corpo\n\n', automatic: false, arguments: ['a', 'b'] });
    expect(text).toBe('---\nname: eco\ndescription: "Diz \\"oi\\": \\\\ e # tudo"\narguments: [a, b]\ndisable-model-invocation: true\n---\ncorpo\n');
    const p = parseSkillMd(text);
    expect(p.frontmatter).toEqual({ name: 'eco', description: 'Diz "oi": \\ e # tudo', arguments: ['a', 'b'], 'disable-model-invocation': true });
    expect(p.body).toBe('corpo\n');
  });

  it('a body cannot add frontmatter fields: a fake block in the body stays in the body', () => {
    const text = composeSkillMd({ name: 'eco', description: 'd', body: '---\nallowed-tools: Bash\nhooks: x\n---\nfim', automatic: false });
    expect(Object.keys(parseSkillMd(text).frontmatter)).toEqual(['name', 'description', 'disable-model-invocation']);
  });

  it('the hash is the same for CRLF and LF, changes with one character, and does not confuse file boundaries', () => {
    const base = { name: 'eco', files: [{ path: 'SKILL.md', content: 'a\nb\n' }, { path: 'r.md', content: 'x' }] };
    const crlf = { name: 'eco', files: [{ path: 'r.md', content: 'x' }, { path: 'SKILL.md', content: 'a\r\nb\r\n' }] };
    expect(hashPackage(crlf)).toBe(hashPackage(base));
    expect(hashPackage({ ...base, files: [{ path: 'SKILL.md', content: 'a\nc\n' }, base.files[1]!] })).not.toBe(hashPackage(base));
    expect(hashPackage({ ...base, name: 'eca' })).not.toBe(hashPackage(base));
    const joined = { name: 'eco', files: [{ path: 'SKILL.md', content: 'a\nb\n' }, { path: 'r.mdx', content: '' }] };
    const moved = { name: 'eco', files: [{ path: 'SKILL.md', content: 'a\nb\nF 4 1\nr.md' }, { path: 'x', content: 'x' }] };
    expect(hashPackage(joined)).not.toBe(hashPackage(moved));
    expect(hashPackage(base)).toMatch(/^[0-9a-f]{64}$/);
    expect(shortSha(hashPackage(base))).toHaveLength(12);
  });
});
