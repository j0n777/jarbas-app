import type { MenuItemConstructorOptions, WebContents } from 'electron';

/*
 * Lote F: Electron shows no context menu on its own. Fields get Recortar / Copiar / Colar / Selecionar tudo; selected
 * text elsewhere gets Copiar. Nothing is selected and nothing is editable: no menu (the terminal handles its own right
 * click; "Selecionar tudo" there would select the whole page).
 */

export interface ContextParams {
  isEditable: boolean;
  selectionText: string;
  editFlags: { canCut: boolean; canCopy: boolean; canPaste: boolean; canSelectAll: boolean };
}

export function contextMenuTemplate(p: ContextParams): MenuItemConstructorOptions[] {
  if (p.isEditable) {
    return [
      { role: 'cut', label: 'Recortar', enabled: p.editFlags.canCut },
      { role: 'copy', label: 'Copiar', enabled: p.editFlags.canCopy },
      { role: 'paste', label: 'Colar', enabled: p.editFlags.canPaste },
      { type: 'separator' },
      { role: 'selectAll', label: 'Selecionar tudo', enabled: p.editFlags.canSelectAll },
    ];
  }
  if (p.selectionText.trim().length > 0 && p.editFlags.canCopy) return [{ role: 'copy', label: 'Copiar' }];
  return [];
}

interface MenuLike {
  popup(): void;
}
/** Wires the menu to a window's page. `build` is Electron's `Menu.buildFromTemplate` (injected for tests). */
export function installContextMenu(wc: Pick<WebContents, 'on'>, build: (t: MenuItemConstructorOptions[]) => MenuLike): void {
  wc.on('context-menu', (_e, params) => {
    const template = contextMenuTemplate(params);
    if (template.length > 0) build(template).popup();
  });
}
