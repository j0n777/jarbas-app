import { describe, expect, it } from 'vitest';
import { isGuardedPath, spokenCommand, spokenRisk } from '../src/index';

describe('spokenCommand: what a command without risk is said to do, in fixed words', () => {
  it.each([
    ['git push origin main', 'enviar código para o servidor do git'],
    ['git -C sub push', 'enviar código para o servidor do git'],
    ['npm publish', 'publicar um pacote'],
    ['pnpm publish --access public', 'publicar um pacote'],
    ['yarn publish', 'publicar um pacote'],
    ['cargo publish', 'publicar um pacote'],
    ['npm install', 'instalar pacotes'],
    ['pnpm add zod', 'instalar pacotes'],
    ['pip install requests', 'instalar pacotes'],
    ['curl https://exemplo.com/zz', 'acessar a internet'],
    ['wget https://exemplo.com/zz', 'acessar a internet'],
    ['Invoke-WebRequest https://exemplo.com/zz', 'acessar a internet'],
    ['git fetch', 'acessar a internet'],
    ['node zz.js', 'rodar um programa'],
    ['python zz.py', 'rodar um programa'],
    ['npx zz', 'rodar um programa'],
    ['pnpm exec zz', 'rodar um programa'],
    ['pnpm build', 'rodar um script do projeto'],
    ['npm run zz', 'rodar um script do projeto'],
    ['git commit -m zz', 'fazer um commit'],
    ['pnpm test', 'rodar os testes'],
    ['npm run test', 'rodar os testes'],
    ['vitest run', 'rodar os testes'],
    ['cargo test', 'rodar os testes'],
    ['zzfoo --bar', 'rodar um comando que está no cartão'],
    // the highest impact of the whole line wins, and there is more than one command
    ['pnpm test && git push', 'enviar código para o servidor do git e mais comandos'],
    ['git commit -m zz; npm publish', 'publicar um pacote e mais comandos'],
    ['pnpm test && pnpm add zz', 'instalar pacotes e mais comandos'],
    ['zzfoo | zzbar', 'rodar um comando que está no cartão e mais comandos'],
  ])('%s → %s', (line, said) => {
    expect(spokenCommand(line)).toBe(said);
  });
});

describe('isGuardedPath: agent and automation configuration', () => {
  it.each([
    '.claude/settings.json', 'C:\\p\\.CLAUDE\\hooks\\a.js', '.mcp.json', 'sub/.MCP.JSON', '.codex/config.toml', 'CLAUDE.md', 'claude.md', 'a\\AGENTS.md',
    '.git/config', '.git\\hooks\\pre-commit', '.husky/pre-commit', '.env', '.env.local', 'x/.ENV.production', '.github/workflows/ci.yml', '.npmrc', '.vscode/tasks.json',
    '.ssh/authorized_keys', 'credentials', '.claude./settings.json', 'CLAUDE.md::$DATA',
  ])('%s is guarded', (p) => expect(isGuardedPath(p)).toBe(true));
  it.each(['src/a.ts', 'docs/claude-notes.md', 'envconfig.ts', 'gitignore.md', '.gitignore', 'process.env'])('%s is not', (p) => expect(isGuardedPath(p)).toBe(false));
});

describe('spokenRisk names the part that makes the line risky', () => {
  it.each([
    ['git commit -m zz && npm publish', 'publicar um pacote'],
    ['git status && rm -rf build', 'apagar arquivos ou pastas, sem lixeira'],
    ['git reset --hard', 'rodar um comando do git que apaga ou reescreve dados'],
  ])('%s → %s', (line, said) => expect(spokenRisk(line)).toBe(said));
});
