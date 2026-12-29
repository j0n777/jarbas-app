import { createContext, useContext } from 'react';
import type { DialogKind } from '../state/types';

/*
 * Menu → Trabalho → Projetos and Menu → Mente → Memória open one dialog of a group; the others are tabs of the same
 * window. Each tab is still its own dialog kind (own state, own wiki coverage): picking a tab opens that kind.
 */
export interface DialogTab {
  kind: DialogKind;
  label: string;
}

export const PROJECT_TABS: readonly DialogTab[] = [
  { kind: 'register_project', label: 'Meus projetos' },
  { kind: 'project_rules', label: 'Regras' },
];
export const MIND_TABS: readonly DialogTab[] = [
  { kind: 'memories', label: 'Memórias' },
  { kind: 'soul', label: 'Alma' },
  { kind: 'vault', label: 'Vault' },
  { kind: 'reflections', label: 'Reflexões' },
];

/** The tab group a dialog kind belongs to (undefined: a dialog on its own). */
export function tabsFor(kind: DialogKind): readonly DialogTab[] | undefined {
  return [PROJECT_TABS, MIND_TABS].find((g) => g.some((t) => t.kind === kind));
}

export interface DialogTabsValue {
  tabs: readonly DialogTab[];
  current: DialogKind;
  onSelect(kind: DialogKind): void;
}

/** Provided by the dialogs host around a grouped dialog; the Modal draws the strip under its title. */
export const DialogTabsContext = createContext<DialogTabsValue | undefined>(undefined);
/** The kind of the dialog on screen: the Modal draws its icon. Absent (pairing): no icon. */
export const DialogKindContext = createContext<DialogKind | undefined>(undefined);
export const useDialogKind = (): DialogKind | undefined => useContext(DialogKindContext);

export const useDialogTabs = (): DialogTabsValue | undefined => useContext(DialogTabsContext);
