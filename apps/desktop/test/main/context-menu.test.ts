import { describe, expect, it, vi } from 'vitest';
import { contextMenuTemplate, installContextMenu } from '../../src/main/context-menu';

const flags = (over: Partial<Record<'canCut' | 'canCopy' | 'canPaste' | 'canSelectAll', boolean>> = {}) => ({ canCut: false, canCopy: false, canPaste: false, canSelectAll: true, ...over });

describe('context menu (PT-BR)', () => {
  it('a text field gets Recortar / Copiar / Colar / Selecionar tudo, enabled by what the page allows', () => {
    const t = contextMenuTemplate({ isEditable: true, selectionText: 'abc', editFlags: flags({ canCut: true, canCopy: true, canPaste: true }) });
    expect(t.filter((i) => i.type !== 'separator').map((i) => [i.role, i.label, i.enabled])).toEqual([
      ['cut', 'Recortar', true],
      ['copy', 'Copiar', true],
      ['paste', 'Colar', true],
      ['selectAll', 'Selecionar tudo', true],
    ]);
    const empty = contextMenuTemplate({ isEditable: true, selectionText: '', editFlags: flags({ canPaste: true }) });
    expect(empty.find((i) => i.role === 'copy')!.enabled).toBe(false);
    expect(empty.find((i) => i.role === 'cut')!.enabled).toBe(false);
    expect(empty.find((i) => i.role === 'paste')!.enabled).toBe(true);
  });

  it('selected text outside a field gets only Copiar; nothing selected and not editable gets no menu', () => {
    expect(contextMenuTemplate({ isEditable: false, selectionText: 'um trecho', editFlags: flags({ canCopy: true }) })).toEqual([{ role: 'copy', label: 'Copiar' }]);
    expect(contextMenuTemplate({ isEditable: false, selectionText: '  ', editFlags: flags() })).toEqual([]);
    expect(contextMenuTemplate({ isEditable: false, selectionText: '', editFlags: flags() })).toEqual([]);
  });

  it('installContextMenu pops the menu up only when there is something to show', () => {
    let handler: ((e: unknown, p: unknown) => void) | undefined;
    const popup = vi.fn();
    const build = vi.fn(() => ({ popup }));
    installContextMenu({ on: ((_ev: string, cb: never) => void (handler = cb)) as never }, build);
    handler!({}, { isEditable: false, selectionText: '', editFlags: flags() });
    expect(popup).not.toHaveBeenCalled();
    handler!({}, { isEditable: true, selectionText: '', editFlags: flags({ canPaste: true }) });
    expect(popup).toHaveBeenCalledTimes(1);
  });
});
