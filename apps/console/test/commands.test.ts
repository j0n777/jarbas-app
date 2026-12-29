import { describe, expect, it } from 'vitest';
import { HELP, parseCommand } from '../src/commands';

const err = { kind: 'error', message: expect.any(String) };

describe('voice status', () => {
  it('parses `voice status` only', () => {
    expect(parseCommand('voice status')).toEqual({ kind: 'voice-status' });
    expect(parseCommand('  voice   status ')).toEqual({ kind: 'voice-status' });
    expect(parseCommand('voice')).toMatchObject(err);
    expect(parseCommand('voice on')).toMatchObject(err);
    expect(parseCommand('voice status agora')).toMatchObject(err);
    expect(HELP).toContain('voice status');
  });
});

describe('parseCommand', () => {
  it('parses simple commands', () => {
    expect(parseCommand('help')).toEqual({ kind: 'help' });
    expect(parseCommand('  quit ')).toEqual({ kind: 'quit' });
    expect(parseCommand('ls')).toEqual({ kind: 'ls' });
    expect(parseCommand('projects')).toEqual({ kind: 'projects' });
  });

  it('ignores blank lines', () => {
    expect(parseCommand('   ')).toEqual({ kind: 'noop' });
  });

  it('add-project with and without name (default: last path segment)', () => {
    expect(parseCommand('add-project C:/work/app "My App"')).toEqual({ kind: 'add-project', root: 'C:/work/app', name: 'My App' });
    expect(parseCommand('add-project C:/work/app')).toEqual({ kind: 'add-project', root: 'C:/work/app', name: 'app' });
    expect(parseCommand('add-project')).toMatchObject(err);
  });

  it('rules and allow-cmd', () => {
    expect(parseCommand('rules /p')).toEqual({ kind: 'rules', root: '/p' });
    expect(parseCommand('rules')).toMatchObject(err);
    expect(parseCommand('allow-cmd /p "git status"')).toEqual({ kind: 'allow-cmd', root: '/p', command: 'git status' });
    expect(parseCommand('allow-cmd /p')).toMatchObject(err);
  });

  it('new with optional title and prompt', () => {
    expect(parseCommand('new shell /p')).toEqual({ kind: 'new', preset: 'shell', root: '/p', title: 'shell' });
    expect(parseCommand('new claude /p "Fix bug" "do the thing now"')).toEqual({
      kind: 'new', preset: 'claude', root: '/p', title: 'Fix bug', prompt: 'do the thing now',
    });
    expect(parseCommand('new shell')).toMatchObject(err);
  });

  it('say joins the remaining words', () => {
    expect(parseCommand('say ab hello big world')).toEqual({ kind: 'say', id: 'ab', text: 'hello big world' });
    expect(parseCommand('say ab')).toMatchObject(err);
    expect(parseCommand('say')).toMatchObject(err);
  });

  it('attach / stop / approve / deny', () => {
    expect(parseCommand('attach ab')).toEqual({ kind: 'attach', id: 'ab' });
    expect(parseCommand('stop ab')).toEqual({ kind: 'stop', id: 'ab' });
    expect(parseCommand('approve ab r1')).toEqual({ kind: 'approve', id: 'ab', requestId: 'r1' });
    expect(parseCommand('deny ab r1')).toEqual({ kind: 'deny', id: 'ab', requestId: 'r1' });
    expect(parseCommand('attach')).toMatchObject(err);
    expect(parseCommand('stop')).toMatchObject(err);
    expect(parseCommand('approve ab')).toMatchObject(err);
    expect(parseCommand('deny')).toMatchObject(err);
  });

  it('log defaults n to 50 and rejects invalid n', () => {
    expect(parseCommand('log ab')).toEqual({ kind: 'log', id: 'ab', n: 50 });
    expect(parseCommand('log ab 10')).toEqual({ kind: 'log', id: 'ab', n: 10 });
    expect(parseCommand('log ab x')).toMatchObject(err);
    expect(parseCommand('log ab 0')).toMatchObject(err);
    expect(parseCommand('log ab -3')).toMatchObject(err);
    expect(parseCommand('log ab 1.5')).toMatchObject(err);
    expect(parseCommand('log')).toMatchObject(err);
  });

  it('errors on unknown commands and unterminated quotes', () => {
    expect(parseCommand('frobnicate')).toMatchObject(err);
    expect(parseCommand('add-project "C:/a b')).toMatchObject(err);
  });
});

describe('strict arity and raw payloads', () => {
  it('rejects surplus arguments', () => {
    for (const l of [
      'ls x', 'projects x', 'help x', 'quit now', 'add-project a b c', 'rules a b', 'allow-cmd /p git status',
      'allow-cmd /p "git status" extra', 'new shell /p t p extra', 'attach a b', 'stop a b', 'approve a b c', 'deny a b c', 'log a 5 6',
      'pending x',
    ]) expect(parseCommand(l), l).toMatchObject(err);
  });

  it('jnew resets the brain conversation', () => {
    expect(parseCommand('jnew')).toEqual({ kind: 'jnew' });
    expect(parseCommand('jnew x')).toMatchObject({ kind: 'error' });
    expect(HELP).toContain('jnew');
    expect(HELP).toContain('nova conversa com o Jarbas (a anterior é resumida e fechada)');
  });

  it('parses pending', () => {
    expect(parseCommand('pending')).toEqual({ kind: 'pending' });
  });

  it('allow-cmd takes exactly one non-empty quoted command', () => {
    expect(parseCommand('allow-cmd /p "git  status"')).toEqual({ kind: 'allow-cmd', root: '/p', command: 'git  status' });
    expect(parseCommand('allow-cmd /p ""')).toMatchObject(err);
  });

  it('rejects empty quoted titles, prompts and names', () => {
    expect(parseCommand('new shell /p ""')).toMatchObject(err);
    expect(parseCommand('new shell /p "t" ""')).toMatchObject(err);
    expect(parseCommand('add-project /p ""')).toMatchObject(err);
  });

  it('say sends the raw remainder of the line after the id', () => {
    expect(parseCommand('say ab  hello   "quoted"  world ')).toEqual({ kind: 'say', id: 'ab', text: ' hello   "quoted"  world ' });
    expect(parseCommand('say ab x')).toEqual({ kind: 'say', id: 'ab', text: 'x' });
    expect(parseCommand('say ab   ')).toMatchObject(err);
  });
});

describe('say with odd quotes', () => {
  it('sends unbalanced quotes raw', () => {
    expect(parseCommand('say ab he said "hi')).toEqual({ kind: 'say', id: 'ab', text: 'he said "hi' });
    expect(parseCommand('say ab "')).toEqual({ kind: 'say', id: 'ab', text: '"' });
    expect(parseCommand('say')).toMatchObject({ kind: 'error' });
    expect(parseCommand('sayx ab hi')).toMatchObject({ kind: 'error' });
  });
});

describe('brain commands', () => {
  it('j takes the raw rest of the line', () => {
    expect(parseCommand('j oi "tudo   bem')).toEqual({ kind: 'j', text: 'oi "tudo   bem' });
    expect(parseCommand('  j  olá')).toEqual({ kind: 'j', text: ' olá' });
    expect(parseCommand('j')).toMatchObject(err);
    expect(parseCommand('j   ')).toMatchObject(err);
  });
  it('j does not swallow jnew/jstop', () => {
    expect(parseCommand('jnew')).toEqual({ kind: 'jnew' });
    expect(parseCommand('jstop')).toEqual({ kind: 'jstop' });
    expect(parseCommand('jstop x')).toMatchObject(err);
  });
  it('requests, confirm and reject', () => {
    expect(parseCommand('requests')).toEqual({ kind: 'requests' });
    expect(parseCommand('confirm ab12')).toEqual({ kind: 'confirm', id: 'ab12' });
    expect(parseCommand('reject ab12')).toEqual({ kind: 'reject', id: 'ab12' });
    expect(parseCommand('confirm')).toMatchObject(err);
    expect(parseCommand('reject a b')).toMatchObject(err);
  });
  it('propostas, aprovar and recusar (memory proposals)', () => {
    expect(parseCommand('propostas')).toEqual({ kind: 'proposals' });
    expect(parseCommand('aprovar 7')).toEqual({ kind: 'mapprove', id: 7 });
    expect(parseCommand('recusar #12')).toEqual({ kind: 'mreject', id: 12 });
    expect(parseCommand('aprovar')).toMatchObject({ kind: 'error' });
    expect(parseCommand('aprovar sete')).toMatchObject({ kind: 'error' });
    expect(parseCommand('aprovar 0')).toMatchObject({ kind: 'error' });
    expect(parseCommand('propostas x')).toMatchObject({ kind: 'error' });
  });
  it('help is in Portuguese for the brain commands', () => {
    for (const w of ['jstop', 'requests', 'confirm', 'reject']) expect(HELP).toContain(w);
  });
});
