// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { installSelectScope, isSelectAllKey, selectAllInScope } from '../../src/renderer/canvas/selection';

afterEach(() => {
  document.body.innerHTML = '';
  document.getSelection()?.removeAllRanges();
});

const ctrlA = (target: Element) => {
  const e = new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true });
  target.dispatchEvent(e);
  return e;
};

describe('Ctrl+A scoped to the pane (Lote F)', () => {
  it('isSelectAllKey: Ctrl/Cmd+A only, without Alt or Shift (Ctrl+Shift+A is the terminal one)', () => {
    const k = (o: object) => ({ key: 'a', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...o });
    expect(isSelectAllKey(k({ ctrlKey: true }))).toBe(true);
    expect(isSelectAllKey(k({ metaKey: true, key: 'A' }))).toBe(true);
    expect(isSelectAllKey(k({ ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(isSelectAllKey(k({ ctrlKey: true, altKey: true }))).toBe(false);
    expect(isSelectAllKey(k({}))).toBe(false);
  });

  it('selects the conversation log only, not the rest of the page', () => {
    document.body.innerHTML = '<p id="outside">fora</p><div class="jd-list" role="log"><div id="m1">olá</div><div id="m2">tudo bem</div></div>';
    const off = installSelectScope();
    const e = ctrlA(document.getElementById('m1')!);
    expect(e.defaultPrevented).toBe(true);
    const text = document.getSelection()!.toString();
    expect(text).toContain('olá');
    expect(text).toContain('tudo bem');
    expect(text).not.toContain('fora');
    off();
  });

  it('a dialog is a pane: Ctrl+A with the focus on one of its buttons selects the dialog text', () => {
    document.body.innerHTML = '<p>fora</p><div role="dialog" aria-modal="true"><p>Texto do diálogo</p><button id="b">OK</button></div>';
    const off = installSelectScope();
    const e = ctrlA(document.getElementById('b')!);
    expect(e.defaultPrevented).toBe(true);
    expect(document.getSelection()!.toString()).toContain('Texto do diálogo');
    expect(document.getSelection()!.toString()).not.toContain('fora');
    off();
  });

  it('after a click inside a message (focus on the body) it still selects that message pane', () => {
    document.body.innerHTML = '<div class="jd-list"><span id="t">mensagem</span></div><p>fora</p>';
    const t = document.getElementById('t')!;
    document.getSelection()!.setBaseAndExtent(t.firstChild!, 2, t.firstChild!, 2);
    const off = installSelectScope();
    ctrlA(document.body);
    expect(document.getSelection()!.toString()).toBe('mensagem');
    off();
  });

  it('leaves text fields and the terminal alone (native select-all; the shell keeps Ctrl+A)', () => {
    document.body.innerHTML = '<div role="dialog"><textarea id="ta"></textarea><input id="in" type="text"/><div class="xterm"><span id="x"></span></div></div>';
    const off = installSelectScope();
    for (const id of ['ta', 'in', 'x']) expect(ctrlA(document.getElementById(id)!).defaultPrevented).toBe(false);
    off();
  });

  it('no pane around the focus: the key is not handled', () => {
    document.body.innerHTML = '<div id="free">solto</div>';
    const e = new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, cancelable: true });
    expect(selectAllInScope(e)).toBe(false);
  });
});
