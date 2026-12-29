import type { PermissionStyle } from '@jarbas/protocol';

/** The three usage styles (spec A.4 + plan D5). The style is a preference of what Jarbas learns; it is NOT an autonomy level. */
export interface StyleOption {
  id: PermissionStyle;
  title: string;
  text: string;
}

export const STYLE_OPTIONS: readonly StyleOption[] = [
  {
    id: 'decide',
    title: 'Eu decido, ele me avisa',
    text: 'Cada pedido do Claude vira um cartão com Permitir uma vez ou Recusar. O Jarbas só sugere uma regra depois de 3 aprovações iguais.',
  },
  {
    id: 'balanced',
    title: 'Equilibrado (recomendado)',
    text: 'Comandos novos perguntam num cartão, e você pode aprender uma regra com um clique em “Sempre neste projeto”. Destrutivo sempre pede o botão.',
  },
  {
    id: 'auto',
    title: 'Mais automático',
    text: 'Igual ao Equilibrado, mas o Jarbas sugere a regra já na 2ª aprovação igual. Destrutivo sempre pede o botão.',
  },
];

export const STYLE_DEFAULT: PermissionStyle = 'balanced';
export const STYLE_ALREADY_FREE =
  'Para o Claude Code, ler e editar dentro do projeto já é liberado em todos os níveis; o que o Jarbas aprende vem pelo cartão.';
export const STYLE_AUTONOMY_NOTE = 'O estilo não muda o nível de autonomia.';

export const isPermissionStyle = (v: unknown): v is PermissionStyle => v === 'decide' || v === 'balanced' || v === 'auto';
