import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

/*
 * Pure logic of the Navegador (the embedded browser the brain drives): the final-action classifier, the Bearer check,
 * screenshot-space scaling, key names and the tool input schemas. No Electron here (unit tests).
 */

/** A click whose target's name matches is FINAL (public or irreversible): it waits for the user's own click in the pane. */
export const FINAL_RE = /\b(publicar|postar|comentar|enviar|send|post|share|compartilhar|comprar|buy|pagar|pay|confirmar pagamento|excluir|apagar|delete|remove|remover|assinar|subscribe|submit|publish|reply|responder|tweet|checkout|finalizar compra|place order|transferir|transfer)\b/i;

/** Whether a click is final: the model said so (`final: true`) or the target's accessible name/text matches `FINAL_RE`. */
export function isFinalAction(o: { final?: boolean | undefined; name?: string | undefined }): boolean {
  return o.final === true || (o.name !== undefined && FINAL_RE.test(o.name));
}

/** The screenshot the model sees is at most this wide; element boxes and click coordinates are in that space. */
export const MAX_SHOT_WIDTH = 1280;
/** The element list is capped (the model reads every line). */
export const MAX_ELEMENTS = 150;
/** The user has this long to click [Clicar] on a held final action; after it, it counts as cancelled. */
export const CONFIRM_TIMEOUT_MS = 120_000;

/**
 * Screenshot pixels per CSS pixel of the page: the capture is `imgWidth` px wide (device pixels), shown at most
 * `MAX_SHOT_WIDTH` wide, while the page's viewport is `cssWidth` CSS px wide.
 */
export function shotScale(cssWidth: number, imgWidth: number): { scale: number; width: number } {
  const width = Math.max(1, Math.min(imgWidth, MAX_SHOT_WIDTH));
  return { scale: width / Math.max(1, cssWidth), width };
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A CSS-pixel box in screenshot space (rounded). */
export function boxToShot(b: Box, scale: number): Box {
  return { x: Math.round(b.x * scale), y: Math.round(b.y * scale), w: Math.round(b.w * scale), h: Math.round(b.h * scale) };
}

/** A screenshot-space point as a CSS point of the page (what the mouse events take). */
export function shotToCss(p: { x: number; y: number }, scale: number): { x: number; y: number } {
  return { x: p.x / scale, y: p.y / scale };
}

/** `Authorization: Bearer <token>` against the expected token, in constant time. */
export function bearerOk(header: string | string[] | undefined, token: string): boolean {
  if (typeof header !== 'string' || token.length === 0) return false;
  const m = /^Bearer (\S+)$/.exec(header);
  if (!m) return false;
  const a = createHash('sha256').update(m[1]!).digest();
  const b = createHash('sha256').update(token).digest();
  return timingSafeEqual(a, b);
}

export { parseWebUrl } from '../../shared/web-address';

export interface KeySpec {
  key: string;
  code: string;
  vk: number;
  /** Text a key press types (Enter must carry it for the page's keypress handlers). */
  text?: string;
}

const KEYS: Record<string, KeySpec> = {
  enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  home: { key: 'Home', code: 'Home', vk: 36 },
  end: { key: 'End', code: 'End', vk: 35 },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
};
const KEY_ALIASES: Record<string, string> = { return: 'enter', esc: 'escape', del: 'delete', up: 'arrowup', down: 'arrowdown', left: 'arrowleft', right: 'arrowright', pgup: 'pageup', pgdn: 'pagedown', ' ': 'space' };

/** A key by name (case-insensitive, a few aliases); undefined when it is not one of the supported ones. */
export function resolveKey(name: string): KeySpec | undefined {
  const k = name.trim().toLowerCase();
  return KEYS[KEY_ALIASES[k] ?? k];
}

/** Wheel delta (CSS px) of one `rolar` unit. */
export const SCROLL_STEP = 120;

/** The wheel deltas of `rolar(direcao, quantidade)`. */
export function scrollDelta(direcao: 'cima' | 'baixo' | 'esquerda' | 'direita', quantidade: number): { dx: number; dy: number } {
  const d = SCROLL_STEP * quantidade;
  switch (direcao) {
    case 'cima':
      return { dx: 0, dy: -d };
    case 'baixo':
      return { dx: 0, dy: d };
    case 'esquerda':
      return { dx: -d, dy: 0 };
    case 'direita':
      return { dx: d, dy: 0 };
  }
}

// ---- tool inputs (zod raw shapes for the MCP SDK; the objects below validate again inside the handlers) ----

export const abrirShape = { url: z.string().min(1).max(2048).describe('Endereço da página. Sem esquema, vale https.') };
export const clicarShape = {
  n: z.number().int().min(1).max(MAX_ELEMENTS).optional().describe('Número do elemento na lista de navegador_ver.'),
  x: z.number().finite().min(0).max(10_000).optional().describe('Posição x no print, quando não há número.'),
  y: z.number().finite().min(0).max(10_000).optional().describe('Posição y no print, quando não há número.'),
  final: z.boolean().optional().describe('true se o clique publica, envia, compra, paga ou apaga algo. O usuário confirma no painel.'),
};
export const digitarShape = { texto: z.string().min(1).max(5000).describe('Texto a digitar no campo que está com o foco.') };
export const teclaShape = {
  nome: z.string().min(1).max(20).describe('Enter, Tab, Escape, Backspace, Delete, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, PageUp, PageDown, Home, End ou Space.'),
  final: z.boolean().optional().describe('true se o Enter publica, envia ou compra algo. O usuário confirma no painel.'),
};
export const rolarShape = {
  direcao: z.enum(['cima', 'baixo', 'esquerda', 'direita']).describe('Para onde rolar a página.'),
  quantidade: z.number().int().min(1).max(20).optional().describe('Passos de rolagem, 3 se omitido.'),
};

export const AbrirInput = z.object(abrirShape).strict();
/** Exactly one target: the element number, or the x and y of the screenshot. */
export const ClicarInput = z
  .object(clicarShape)
  .strict()
  .refine((v) => (v.n !== undefined) !== (v.x !== undefined || v.y !== undefined), { message: 'informe n, ou x e y (não os dois)' })
  .refine((v) => v.n !== undefined || (v.x !== undefined && v.y !== undefined), { message: 'informe x e y juntos' });
export const DigitarInput = z.object(digitarShape).strict();
export const TeclaInput = z.object(teclaShape).strict();
export const RolarInput = z.object(rolarShape).strict();
export type ClicarInput = z.infer<typeof ClicarInput>;
