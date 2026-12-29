import { describe, expect, it } from 'vitest';
import { formatAutonomy } from '../src/autonomy-display';
import { HELP, parseCommand } from '../src/commands';

const project = (root: string, name: string) => ({ root, name });

describe('nivel (read only)', () => {
  it('parses only the bare command', () => {
    expect(parseCommand('nivel')).toEqual({ kind: 'autonomy' });
    expect(HELP).toContain('nivel');
  });

  it('refuses every argument: the level only changes in the app', () => {
    for (const line of ['nivel automatico', 'nivel autonomo_total', 'nivel set planejar', 'nivel C:/p perguntar', 'nivel ""'])
      expect(parseCommand(line), line).toEqual({ kind: 'error', message: expect.stringContaining('só muda no app (Menu → Autonomia)') });
  });

  it('shows the global level and each registered project with its own level or none', () => {
    const lines = formatAutonomy({ global: 'automatico', projects: { a: 'planejar', gone: 'autonomo_total' } }, [project('a', 'App'), project('b', 'Blog')]);
    expect(lines[0]).toBe('nível global: Automático');
    expect(lines.slice(1, 3)).toEqual(['  App  Planejar  a', '  Blog  sem nível próprio  b']);
    expect(lines.join('\n')).not.toContain('Autônomo total');
    expect(formatAutonomy({ global: 'perguntar', projects: {} }, [])[1]).toBe('  (nenhum projeto registrado)');
  });

  it('sanitizes names and paths, and a root that names an Object property has no level', () => {
    const lines = formatAutonomy({ global: 'perguntar', projects: {} }, [{ root: 'constructor', displayRoot: 'C:\\x\u001b[2J', name: 'evil\u001b[31m\u202e\nforged' }]);
    expect(lines[1]).toContain('sem nível próprio');
    expect(lines[1]).not.toMatch(/[\u0000-\u001f\u202e]/);
    expect(lines[1]).toContain('C:\\x');
  });
});
