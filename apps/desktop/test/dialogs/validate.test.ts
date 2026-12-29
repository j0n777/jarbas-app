import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  daemonErrorPt,
  defaultProjectName,
  commandRisk,
  spawnRoot,
  validateCommand,
  validateInitialPrompt,
  validateProjectName,
  validateTitle,
  visibleCommand,
} from '../../src/renderer/dialogs/validate';

describe('validateInitialPrompt (claude mirrors the daemon)', () => {
  it('accepts an empty or plain prompt', () => {
    expect(validateInitialPrompt('claude', '')).toBeUndefined();
    expect(validateInitialPrompt('claude', 'corrija os testes do módulo x')).toBeUndefined();
  });
  it.each([
    ['aspas "x"', /aspas/],
    ['100%', /%/],
    ['oi!', /!/],
    ['a\nb', /quebra de linha/],
    ['a\rb', /quebra de linha/],
    ['a\0b', /NUL/],
  ])('refuses cmd-unsafe characters: %j', (p, re) => {
    expect(validateInitialPrompt('claude', p)).toMatch(re);
  });
  it('refuses a leading "-"', () => {
    expect(validateInitialPrompt('claude', '-p x')).toMatch(/começar com "-"/);
  });
  it.each(['/help', '#lembrar', '@arquivo', '  /x'])('refuses a leading / # @ (%j)', (p) => {
    expect(validateInitialPrompt('claude', p)).toMatch(/!, \/, # ou @/);
  });
  it('limits claude to 8000 characters', () => {
    expect(validateInitialPrompt('claude', 'a'.repeat(8000))).toBeUndefined();
    expect(validateInitialPrompt('claude', 'a'.repeat(8001))).toMatch(/8000/);
  });
  it('other presets only have the protocol limit', () => {
    expect(validateInitialPrompt('shell', 'echo "oi" 100% !\nls')).toBeUndefined();
    expect(validateInitialPrompt('shell', 'a'.repeat(100_001))).toMatch(/100000/);
  });
});

describe('field validators', () => {
  it('title', () => {
    expect(validateTitle('')).toMatch(/título/);
    expect(validateTitle('   ')).toMatch(/título/);
    expect(validateTitle('a'.repeat(201))).toMatch(/200/);
    expect(validateTitle(' ok ')).toBeUndefined();
  });
  it('project name', () => {
    expect(validateProjectName('')).toMatch(/nome/);
    expect(validateProjectName('a'.repeat(201))).toMatch(/200/);
    expect(validateProjectName('a\u0007b')).toMatch(/controle/);
    expect(validateProjectName('meu projeto')).toBeUndefined();
  });
  it('command', () => {
    expect(validateCommand('', [])).toMatch(/comando/);
    expect(validateCommand('a'.repeat(201), [])).toMatch(/200/);
    expect(validateCommand('pnpm\ntest', [])).toMatch(/quebra de linha|controle/);
    expect(validateCommand('pnpm test', ['pnpm test'])).toMatch(/já está/);
    expect(validateCommand('x', Array.from({ length: 100 }, (_, i) => `c${i}`))).toMatch(/100/);
    expect(validateCommand('pnpm test', [])).toBeUndefined();
  });
  it('default project name is the folder name', () => {
    expect(defaultProjectName('C:\\work\\meu-app')).toBe('meu-app');
    expect(defaultProjectName('/home/x/proj/')).toBe('proj');
    expect(defaultProjectName('D:\\')).toBe('D:');
  });
});

describe('spawnRoot (mirrors the brain rule)', () => {
  const P = (root: string, realRoot: string) => ({ root, displayRoot: realRoot, realRoot, name: 'app', createdAt: 1 });
  it('uses the real root when it normalizes to the canonical root (Windows: case-insensitive)', () => {
    expect(spawnRoot(P('c:/work/app', 'C:/Work/App'), true)).toBe('C:/Work/App');
  });
  it('falls back to the canonical root when the real root does not match it', () => {
    expect(spawnRoot(P('c:/work/app', 'D:/other/App'), true)).toBe('c:/work/app');
    expect(spawnRoot(P('c:/work/app', ''), true)).toBe('c:/work/app');
  });
  it('POSIX: exact comparison', () => {
    expect(spawnRoot(P('/home/x/app', '/home/x/app'), false)).toBe('/home/x/app');
    expect(spawnRoot(P('/home/x/app', '/home/x/App'), false)).toBe('/home/x/app');
  });
});

describe('commandRisk', () => {
  it('flags single tokens and known interpreters / package runners', () => {
    expect(commandRisk('pnpm')).toMatch(/isto libera qualquer subcomando de pnpm — equivale a execução de código/);
    expect(commandRisk('make')).toMatch(/qualquer subcomando de make/);
    expect(commandRisk('mytool')).toMatch(/qualquer subcomando de mytool/);
    expect(commandRisk('pnpm test')).toMatch(/pnpm/);
    expect(commandRisk('python -m pytest')).toMatch(/python/);
    expect(commandRisk('C:/bin/node.exe x')).toMatch(/node/);
  });
  it('flags wrappers, launchers and other runtimes/build tools too (they run whatever follows)', () => {
    const programs = [
      'env', 'wsl', 'sudo', 'xargs', 'nohup', 'perl', 'ruby', 'php', 'java', 'docker', 'podman', 'tsx', 'ts-node', 'pipx',
      'poetry', 'uvx', 'msbuild', 'gradle', 'mvn', 'start', 'cscript', 'wscript', 'mshta', 'rundll32', 'regsvr32',
    ];
    for (const p of programs) expect(commandRisk(`${p} something`), p).toMatch(new RegExp(`^${p} roda scripts e código`));
    expect(commandRisk(String.raw`C:\Windows\System32\rundll32.exe x,y`)).toMatch(/^rundll32 roda/);
    expect(commandRisk('MSBuild.exe proj.sln')).toMatch(/^msbuild roda/);
  });
  it('specific commands of other programs are not flagged', () => {
    expect(commandRisk('ls -la')).toBeUndefined();
    expect(commandRisk('cat package.json')).toBeUndefined();
  });
});

describe('visibleCommand', () => {
  it('keeps the text and makes invisible characters visible', () => {
    expect(visibleCommand('pnpm test')).toBe('pnpm test');
    expect(visibleCommand('a\u202Eb')).toBe('a⟨U+202E⟩b');
    expect(visibleCommand('a\tb')).toBe('a⟨U+0009⟩b');
  });
});

describe('daemonErrorPt', () => {
  it('translates the known daemon errors', () => {
    expect(daemonErrorPt('projectRoot must not be a filesystem root: D:\\')).toMatch(/raiz do disco/);
    expect(daemonErrorPt('projectRoot must not contain or be inside the Jarbas data directory: x')).toMatch(/dados do Jarbas/);
    expect(daemonErrorPt('projectRoot must be an existing directory: x')).toMatch(/não existe/);
    expect(daemonErrorPt('preset desconhecido: hermes')).toMatch(/não está disponível/);
    expect(daemonErrorPt('claude indisponível na inicialização: claude não encontrado')).toMatch(/Claude Code não estava disponível/);
  });
  it('keeps unknown texts as they are', () => {
    expect(daemonErrorPt('prompt inicial recusado (x)')).toBe('prompt inicial recusado (x)');
  });
});

describe('validate.ts source', () => {
  it('has no raw NUL byte (git would treat the file as binary)', () => {
    const buf = fs.readFileSync(new URL('../../src/renderer/dialogs/validate.ts', import.meta.url));
    expect(buf.includes(0)).toBe(false);
  });
});
