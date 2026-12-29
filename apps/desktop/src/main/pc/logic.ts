import { z } from 'zod';
import { FINAL_RE } from '../browser/logic';

/*
 * Pure logic of "Computador" (the brain's eyes and hands on the whole Windows desktop): key combinations, which
 * programs the keyboard never reaches, what counts as a final (public or irreversible) action, the tool input schemas
 * and the text the model reads. No Electron, no process here (unit tests).
 */

export const MAX_PC_ELEMENTS = 150;
export const MAX_PC_SHOT_WIDTH = 1280;
/** The user has this long to click [Clicar] on a held final action; after it, it counts as cancelled. */
export const PC_CONFIRM_TIMEOUT_MS = 120_000;
/** After the user presses Parar on the dock, every Computador tool refuses for this long. */
export const PC_STOP_MS = 20_000;

const VK_SHIFT = 0x10;
const VK_CONTROL = 0x11;
const VK_ALT = 0x12;
const VK_WIN = 0x5b;

const MODIFIERS: Record<string, number> = { ctrl: VK_CONTROL, control: VK_CONTROL, shift: VK_SHIFT, alt: VK_ALT, win: VK_WIN, windows: VK_WIN, super: VK_WIN, meta: VK_WIN };
const MOD_NAME: Record<number, string> = { [VK_CONTROL]: 'ctrl', [VK_SHIFT]: 'shift', [VK_ALT]: 'alt', [VK_WIN]: 'win' };

const KEYS: Record<string, number> = {
  enter: 0x0d,
  tab: 0x09,
  escape: 0x1b,
  backspace: 0x08,
  delete: 0x2e,
  insert: 0x2d,
  space: 0x20,
  up: 0x26,
  down: 0x28,
  left: 0x25,
  right: 0x27,
  home: 0x24,
  end: 0x23,
  pageup: 0x21,
  pagedown: 0x22,
  printscreen: 0x2c,
  menu: 0x5d,
};
const KEY_ALIASES: Record<string, string> = {
  return: 'enter',
  esc: 'escape',
  del: 'delete',
  ins: 'insert',
  espaco: 'space',
  espaço: 'space',
  arrowup: 'up',
  arrowdown: 'down',
  arrowleft: 'left',
  arrowright: 'right',
  cima: 'up',
  baixo: 'down',
  esquerda: 'left',
  direita: 'right',
  pgup: 'pageup',
  pgdn: 'pagedown',
  contextmenu: 'menu',
};

/** Media keys: global (no window gets them), alone, never blocked. */
const MEDIA: Record<string, number> = {
  tocar_pausar: 0xb3,
  playpause: 0xb3,
  mediaplaypause: 0xb3,
  proxima: 0xb0,
  next: 0xb0,
  medianexttrack: 0xb0,
  anterior: 0xb1,
  prev: 0xb1,
  previous: 0xb1,
  mediaprevioustrack: 0xb1,
  parar_midia: 0xb2,
  mediastop: 0xb2,
  volume_mais: 0xaf,
  volumeup: 0xaf,
  volume_menos: 0xae,
  volumedown: 0xae,
  mudo: 0xad,
  mute: 0xad,
  volumemute: 0xad,
};

export interface Combo {
  /** Virtual-key codes, modifiers first, in press order. */
  vks: number[];
  media: boolean;
  /** The main key's canonical name ('enter', 'a', 'f4', 'proxima'...), undefined for modifiers alone. */
  key: string | undefined;
  mods: ReadonlySet<'ctrl' | 'shift' | 'alt' | 'win'>;
  /** Canonical form, e.g. "ctrl+shift+t". */
  label: string;
}

function mainKey(t: string): { vk: number; name: string; media: boolean } | undefined {
  if (MEDIA[t] !== undefined) return { vk: MEDIA[t], name: t, media: true };
  const k = KEY_ALIASES[t] ?? t;
  if (KEYS[k] !== undefined) return { vk: KEYS[k], name: k, media: false };
  if (/^[a-z]$/.test(k)) return { vk: k.toUpperCase().charCodeAt(0), name: k, media: false };
  if (/^[0-9]$/.test(k)) return { vk: k.charCodeAt(0), name: k, media: false };
  const f = /^f([1-9]|1[0-2])$/.exec(k);
  if (f) return { vk: 0x6f + Number(f[1]), name: k, media: false };
  return undefined;
}

/** "ctrl+l", "Enter", "alt+tab", "proxima"... into key codes; a reason (Portuguese) when it is not a supported combination. */
export function parseCombo(nome: string): Combo | string {
  const parts = nome
    .trim()
    .toLowerCase()
    .split(/\s*\+\s*/)
    .filter((p) => p.length > 0);
  if (parts.length === 0 || parts.length > 4) return 'Combinação inválida: use até 4 teclas, como ctrl+l ou alt+tab.';
  const mods = new Set<'ctrl' | 'shift' | 'alt' | 'win'>();
  const vks: number[] = [];
  let main: { vk: number; name: string; media: boolean } | undefined;
  for (const p of parts) {
    const m = MODIFIERS[p];
    if (m !== undefined) {
      const n = MOD_NAME[m] as 'ctrl' | 'shift' | 'alt' | 'win';
      if (mods.has(n)) return `Tecla repetida: ${p}.`;
      mods.add(n);
      vks.push(m);
      continue;
    }
    if (main) return 'Só uma tecla além de ctrl, shift, alt e win.';
    main = mainKey(p);
    if (!main) return `Tecla desconhecida: ${p.slice(0, 20)}.`;
  }
  if (main?.media && mods.size > 0) return 'Teclas de mídia vão sozinhas.';
  if (main) vks.push(main.vk);
  const label = [...(['ctrl', 'shift', 'alt', 'win'] as const).filter((m) => mods.has(m)), ...(main ? [main.name] : [])].join('+');
  return { vks, media: main?.media ?? false, key: main?.name, mods, label };
}

const lower = (s: string): string => s.toLowerCase();

/** Web browsers: Enter in a comment box posts it; the Jarbas's own Navegador is the place for the web. */
export const BROWSER_PROCS: readonly string[] = ['chrome', 'chromium', 'msedge', 'brave', 'firefox', 'librewolf', 'waterfox', 'opera', 'opera_gx', 'vivaldi', 'arc', 'yandex', 'whale', 'iexplore'];

/**
 * Combinations the Jarbas never presses: the Run box, the power-user menu, permanent delete, the on-screen keyboard and
 * dictation (they type into whatever is in front, terminals included), and a browser's developer tools (its console
 * runs code in the signed-in page).
 */
export function blockedCombo(c: Combo, proc = ''): string | undefined {
  if (c.mods.has('win') && (c.key === 'r' || c.key === 'x')) return 'Essa combinação abre o Executar ou o menu de sistema do Windows; o Jarbas não usa. Para comandos, use executar_comando.';
  if (c.mods.has('win') && (c.key === 'o' || c.key === 'h' || c.key === 'u')) return 'Essa combinação abre o teclado virtual, o ditado ou a acessibilidade do Windows; o Jarbas não usa.';
  if (c.mods.has('shift') && c.key === 'delete') return 'Shift+Delete apaga sem passar pela lixeira; o Jarbas não usa.';
  const devtools = c.key === 'f12' || (c.mods.has('ctrl') && c.mods.has('shift') && (c.key === 'i' || c.key === 'j' || c.key === 'c'));
  if (devtools && BROWSER_PROCS.includes(lower(proc))) return 'As ferramentas de desenvolvedor do navegador ficam fora do alcance do Jarbas.';
  return undefined;
}

/**
 * Terminals, remote desktops and virtual machines, the on-screen keyboard, the registry and the system consoles: the
 * Jarbas never clicks, scrolls nor types in them (a right click pastes into a console; the on-screen keyboard types into
 * the window in front; a remote screen has its own Run box). Commands go through executar_comando, with its card.
 * Process names, lower case, without ".exe".
 */
export const POINTER_BLOCKED_PROCS: readonly string[] = [
  'cmd',
  'powershell',
  'pwsh',
  'powershell_ise',
  'windowsterminal',
  'wt',
  'conhost',
  'openconsole',
  'mintty',
  'git-bash',
  'bash',
  'sh',
  'zsh',
  'wsl',
  'wslhost',
  'ubuntu',
  'debian',
  'kali',
  'putty',
  'kitty',
  'alacritty',
  'wezterm-gui',
  'conemu',
  'conemu64',
  'hyper',
  'tabby',
  'terminus',
  'fluentterminal',
  'warp',
  'termius',
  'mobaxterm',
  'mstsc',
  'vmconnect',
  'virtualboxvm',
  'vmware',
  'vmware-vmx',
  'anydesk',
  'teamviewer',
  'rustdesk',
  'osk',
  'tabtip',
  'textinputhost',
  'regedit',
  'mmc',
  'taskmgr',
];

/**
 * Programs whose windows never get typing or keys from the Jarbas: everything above, the Start menu and search (typing
 * there runs commands), and code editors (their built-in terminal is one key away).
 */
export const KEYBOARD_BLOCKED_PROCS: readonly string[] = [
  ...POINTER_BLOCKED_PROCS,
  'searchhost',
  'searchapp',
  'searchui',
  'startmenuexperiencehost',
  'code',
  'code - insiders',
  'cursor',
  'windsurf',
  'devenv',
  'idea64',
  'pycharm64',
  'webstorm64',
  'rider64',
  'clion64',
  'goland64',
  'phpstorm64',
  'rustrover64',
  'studio64',
  'zed',
];

/** Chat and mail programs: Enter there sends a message, so it is a final action. Store apps all run as ApplicationFrameHost. */
export const MESSAGING_PROCS: readonly string[] = [
  'whatsapp',
  'whatsapp.root',
  'telegram',
  'discord',
  'slack',
  'teams',
  'ms-teams',
  'outlook',
  'olk',
  'hxoutlook',
  'hxmail',
  'signal',
  'skype',
  'messenger',
  'thunderbird',
  'zoom',
  'viber',
  'wechat',
  'line',
  'element',
  'webex',
  'applicationframehost',
];

/** Text that names a file which runs when opened: never typed (a Save dialog would create it). */
const RUNNABLE = /\.(exe|bat|cmd|com|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|msi|msp|msix|appx|scr|hta|reg|lnk|url|pif|cpl|jar|py|pyw|chm)\b/i;
/** The Startup folder (what is put there runs at every login). */
const STARTUP = /shell:(common )?startup|[\\/](startup|inicializar)([\\/]|$)/i;

/** Names that, on the desktop, mean installing, running, allowing, confirming or shutting down: held for the user too. */
const PC_FINAL_RE = /\b(instalar|install|executar|run|permitir|allow|aceitar|accept|esvaziar|empty|desligar|shut ?down|reiniciar|restart|formatar|format|concluir|finish|confirmar|confirm|sim|yes|ok|doar|donate|fazer pedido)\b/i;
/** In Explorer, opening is running. */
const EXPLORER_OPEN_RE = /\b(abrir|open|executar|run|admin)/i;

const finalName = (n: string): boolean => FINAL_RE.test(n) || PC_FINAL_RE.test(n);

/**
 * Whether a click is final: the model said so, the target's name says so (publish, send, buy, delete, install, run,
 * allow, confirm, yes, shut down...), any double click in Explorer (with known extensions hidden, a program's name says
 * nothing), or an Open/Run item there.
 */
export function isPcFinalClick(o: { final?: boolean | undefined; names: readonly string[]; proc: string; double: boolean }): boolean {
  if (o.final === true) return true;
  if (o.names.some(finalName)) return true;
  if (lower(o.proc) !== 'explorer') return false;
  return o.double || o.names.some((n) => EXPLORER_OPEN_RE.test(n));
}

/**
 * Whether a key press is final: Enter (with any modifier) where it sends a message, posts, submits or opens a file —
 * chat apps (Shift+Enter there is only a new line), browsers, Explorer —, and Enter or Space on a focused control whose
 * name is a final action.
 */
export function isPcFinalKey(o: { final?: boolean | undefined; combo: Combo; proc: string; focusName: string }): boolean {
  if (o.final === true) return true;
  const k = o.combo.key;
  if (k !== 'enter' && k !== 'space') return false;
  if (finalName(o.focusName)) return true;
  if (k !== 'enter') return false;
  const p = lower(o.proc);
  if (MESSAGING_PROCS.includes(p)) return !(o.combo.mods.size === 1 && o.combo.mods.has('shift'));
  return BROWSER_PROCS.includes(p) || p === 'explorer';
}

/** Keys allowed in Explorer windows (the file manager, the desktop, the taskbar): moving around only, no typing. */
const EXPLORER_KEYS = new Set(['up', 'down', 'left', 'right', 'tab', 'escape', 'home', 'end', 'pageup', 'pagedown', 'enter', 'f5']);

/** Why the keyboard may not go to the foreground program right now (undefined: it may). Media keys always may. */
export function keyboardRefusal(o: { proc: string; combo?: Combo | undefined; typing: boolean; text?: string }): string | undefined {
  if (o.combo?.media) return undefined;
  const p = lower(o.proc);
  if (p === '') return 'Não consegui saber que programa está na frente, então o Jarbas não digita. Olhe com pc_ver.';
  if (KEYBOARD_BLOCKED_PROCS.includes(p)) return `O Jarbas não digita em ${o.proc} (terminal, editor de código, acesso remoto, Executar ou busca do Windows): para comandos use executar_comando; para código, uma sessão do Claude Code.`;
  if (p === 'explorer') {
    if (o.typing) return 'O Jarbas não digita no Explorador do Windows (a barra de endereço executa comandos). Use executar_comando ou abrir_programa.';
    if (o.combo && (o.combo.mods.size > 0 || !EXPLORER_KEYS.has(o.combo.key ?? ''))) return 'No Explorador do Windows o Jarbas só usa setas, Tab, Esc, Home, End, PageUp, PageDown, F5 e Enter.';
  }
  if (o.text !== undefined) {
    if (RUNNABLE.test(o.text) || STARTUP.test(o.text)) return 'O Jarbas não digita nome de arquivo que executa (.exe, .bat, .ps1, .lnk…) nem caminho da pasta de inicialização. Para isso, use executar_comando, com o cartão.';
    if (BROWSER_PROCS.includes(p) && /[\r\n]/.test(o.text)) return 'Num navegador, quebra de linha pode enviar o formulário: digite sem quebra e use pc_tecla (Enter espera a confirmação do usuário).';
  }
  return undefined;
}

/** Whether the mouse may not go to a window of this program (undefined: it may). */
export function pointerRefusal(proc: string): string | undefined {
  if (POINTER_BLOCKED_PROCS.includes(lower(proc))) return `O Jarbas não clica em ${proc} (terminal, acesso remoto, teclado virtual ou console do sistema). Para comandos use executar_comando.`;
  return undefined;
}

// ---- the user's own use of the PC ----

/** The user counts as using the PC when their last input is more recent than this. */
export const PC_IDLE_MS = 8000;
/**
 * The OS idle timer is reset by ANY input, the Jarbas's synthetic input included. The helper returns the system tick at
 * the start (t0) and end (t1) of each input action; the last input counts as ours only when its tick is in
 * [t0, t1 + this] of OUR MOST RECENT input action (the tick clock has a ~16 ms resolution). The window is anchored at the
 * action itself, never at a settle delay or at earlier actions, so a user typing between chained actions is seen.
 * Actions that use UI Automation patterns (invoke, set_value) send no input and never count as ours.
 */
export const PC_OWN_GRACE_MS = 250;
export const PC_USER_BUSY = 'Você está usando o computador agora; eu espero você parar ou você me pede de novo.';

/** ms since the last input from two 32-bit tick counts (GetTickCount, LASTINPUTINFO.dwTime): they wrap every ~49.7 days. */
export const idleFromTicks = (tick: number, last: number): number => (tick - last) >>> 0;

/** Whether the last input (tick `last`) happened inside our own input action [t0, t1 + grace]; wrap-safe. */
export const isOwnInput = (last: number, own: { t0: number; t1: number }, graceMs = PC_OWN_GRACE_MS): boolean => ((last - own.t0) >>> 0) <= ((own.t1 - own.t0) >>> 0) + graceMs;

/** Whether the user is at the PC: the last input is newer than `thresholdMs` ago, unless it is our own (see PC_OWN_GRACE_MS). */
export function userIsBusy(o: { idleMs: number; last?: number | undefined; own?: { t0: number; t1: number } | undefined; thresholdMs?: number | undefined; graceMs?: number | undefined }): boolean {
  if (o.own !== undefined && o.last !== undefined && isOwnInput(o.last, o.own, o.graceMs)) return false;
  return o.idleMs < (o.thresholdMs ?? PC_IDLE_MS);
}

/** What the helper's own refusals mean, for the model. */
export function helperRefusal(error: string): string {
  if (error === 'jarbas_window') return 'Esse ponto é uma janela do próprio Jarbas: ele não clica nem digita nelas. Traga o programa certo para a frente com pc_janelas e pc_focar.';
  if (error.startsWith('blocked_app:')) return `O Jarbas não clica nem digita em ${error.slice(12) || 'um programa desconhecido'} (terminal, editor de código, acesso remoto ou busca do Windows). Para comandos use executar_comando.`;
  if (error === 'focus_changed') return 'Outra janela veio para a frente no meio da digitação; o Jarbas parou ali. Olhe com pc_ver antes de continuar.';
  if (error === 'no_element') return 'Esse elemento não existe mais na janela. Olhe com pc_ver de novo.';
  if (error === 'no_value' || error === 'password_field') return 'Esse campo não aceita escrita direta. Clique nele e use pc_digitar (senhas o Jarbas não preenche).';
  if (error === 'stale') return 'A lista de elementos mudou. Olhe com pc_ver de novo.';
  if (error === 'no_window') return 'Essa janela não existe mais. Chame pc_janelas de novo.';
  return 'O Windows recusou a ação. Olhe a tela com pc_ver e tente de outro jeito.';
}

const KIND_PT: Record<string, string> = {
  Button: 'botão',
  SplitButton: 'botão',
  CheckBox: 'caixa',
  ComboBox: 'lista',
  Edit: 'campo',
  Hyperlink: 'link',
  ListItem: 'item',
  TreeItem: 'item',
  DataItem: 'item',
  MenuItem: 'menu',
  RadioButton: 'opção',
  Slider: 'controle',
  Spinner: 'controle',
  TabItem: 'aba',
  Document: 'documento',
};
export const kindPt = (k: string): string => KIND_PT[k] ?? 'elemento';

export interface PcElemento {
  n: number;
  papel: string;
  nome: string;
  /** Box in screenshot pixels (the Windows-MCP engine only knows the element's center: no w and h). */
  x: number;
  y: number;
  w?: number;
  h?: number;
}
export interface PcVer {
  /** JPEG, base64. */
  jpg: string;
  largura: number;
  altura: number;
  tela: number;
  telas: number;
  janela: { title: string; proc: string; /** Read from a window that is not in front (pc_ver with janela): never brought forward. */ fundo?: boolean };
  elementos: PcElemento[];
  /** The element listing timed out (an app that does not answer UI Automation): click by x and y. */
  semLista: boolean;
  /** Image type of `jpg` when it is not a JPEG (the Windows-MCP engine sends PNG). */
  mime?: string;
  /** Which engine produced this listing, when not the Jarbas's own: positions are then screen pixels, not print pixels. */
  motor?: 'windows-mcp';
  /** A sentence for the model before the listing (e.g. the experimental engine was down and the Jarbas's own was used). */
  nota?: string;
}

/** The `pc_ver` text: which screen, the foreground window, then one line per element. */
export function describePcVer(v: PcVer): string {
  const lines = v.elementos.map((e) => `[${e.n}] ${e.papel} «${e.nome}» x=${e.x} y=${e.y}${e.w !== undefined && e.h !== undefined ? ` ${e.w}x${e.h}` : ''}`);
  const quando = v.janela.fundo === true ? 'Janela lida (não está na frente; só leitura, o Jarbas não a trouxe para a frente)' : 'Janela em primeiro plano';
  const janela = v.janela.title || v.janela.proc ? `${quando}: «${v.janela.title.slice(0, 120) || '(sem título)'}» (${v.janela.proc || '?'}).` : 'Nenhuma janela em primeiro plano.';
  return [
    ...(v.nota ? [v.nota] : []),
    v.motor === 'windows-mcp'
      ? `Motor experimental (Windows-MCP). x e y são pixels ${v.jpg ? 'do print' : 'da tela'} (o centro do elemento); clique pelo número n ou por x e y desta lista.`
      : `Tela ${v.tela} de ${v.telas}, print de ${v.largura}x${v.altura}. As posições abaixo são pixels do print.`,
    janela,
    lines.length > 0
      ? `Elementos dessa janela (clique com o número n; pc_preencher escreve num campo):\n${lines.join('\n')}`
      : v.semLista
        ? 'Essa janela não respondeu com a lista de elementos; clique por x e y olhando o print.'
        : 'Nenhum elemento listado nessa janela; clique por x e y olhando o print.',
    'As janelas do Jarbas aparecem no print mas o Jarbas não clica nelas.',
  ].join('\n');
}

export const describeOcioso = (segundos: number, usando: boolean): string =>
  `O computador está sem entrada do teclado e do mouse há ${segundos} s (conta também o que o Jarbas fez). ${usando ? 'O usuário está usando o computador: não aja sozinho, espere ou peça a ele.' : 'O usuário não está usando agora.'}`;

export interface PcJanela {
  n: number;
  title: string;
  proc: string;
  min: boolean;
}
export function describeJanelas(list: readonly PcJanela[]): string {
  if (list.length === 0) return 'Nenhuma janela aberta.';
  return ['Janelas abertas (traga uma para a frente com pc_focar n):', ...list.map((j) => `[${j.n}] «${j.title.slice(0, 120)}» (${j.proc})${j.min ? ' minimizada' : ''}`)].join('\n');
}

// ---- tool inputs ----

export const pcVerShape = {
  tela: z.number().int().min(1).max(8).optional().describe('Número da tela (monitor). Sem ele, a tela da janela em primeiro plano.'),
  janela: z.number().int().min(1).max(60).optional().describe('Número de uma janela da lista de pc_janelas para só ler os elementos dela, sem trazê-la para a frente. O print continua sendo da tela.'),
  print: z
    .boolean()
    .optional()
    .describe('false: só a lista de elementos, sem o print (gasta bem menos). Use quando os nomes bastam; peça o print quando precisar ver a tela.'),
};
export const pcClicarShape = {
  n: z.number().int().min(1).max(MAX_PC_ELEMENTS).optional().describe('Número do elemento na lista de pc_ver.'),
  x: z.number().finite().min(0).max(10_000).optional().describe('Posição x no print, quando não há número.'),
  y: z.number().finite().min(0).max(10_000).optional().describe('Posição y no print, quando não há número.'),
  botao: z.enum(['esquerdo', 'direito']).optional().describe('Botão do mouse; esquerdo se omitido.'),
  duplo: z.boolean().optional().describe('Clique duplo.'),
  final: z.boolean().optional().describe('true se o clique publica, envia, compra, paga, apaga ou instala algo. O usuário confirma na barra do Jarbas.'),
};
export const pcPreencherShape = {
  n: z.number().int().min(1).max(MAX_PC_ELEMENTS).describe('Número do campo na lista de pc_ver.'),
  texto: z.string().min(1).max(5000).describe('Texto que vira o valor do campo (substitui o que havia). Não digita tecla por tecla e não aperta Enter.'),
};
export const pcDigitarShape = { texto: z.string().min(1).max(5000).describe('Texto a digitar no campo com o foco. Quebra de linha vira Shift+Enter (não envia).') };
export const pcTeclaShape = {
  nome: z.string().min(1).max(40).describe('Tecla ou combinação: enter, esc, tab, ctrl+l, alt+tab, ctrl+shift+t, f5, setas; mídia: tocar_pausar, proxima, anterior, volume_mais, volume_menos, mudo.'),
  vezes: z.number().int().min(1).max(10).optional().describe('Quantas vezes apertar; 1 se omitido.'),
  final: z.boolean().optional().describe('true se a tecla envia ou publica algo (Enter num chat). O usuário confirma na barra do Jarbas.'),
};
export const pcRolarShape = {
  direcao: z.enum(['cima', 'baixo', 'esquerda', 'direita']).describe('Para onde rolar.'),
  quantidade: z.number().int().min(1).max(20).optional().describe('Passos de rolagem, 3 se omitido.'),
  x: z.number().finite().min(0).max(10_000).optional().describe('Ponto x do print onde rolar; o centro da janela se omitido.'),
  y: z.number().finite().min(0).max(10_000).optional().describe('Ponto y do print onde rolar.'),
};
export const pcFocarShape = { n: z.number().int().min(1).max(60).describe('Número da janela na lista de pc_janelas.') };

export const PcVerInput = z.object(pcVerShape).strict();
export const PcClicarInput = z
  .object(pcClicarShape)
  .strict()
  .refine((v) => (v.n !== undefined) !== (v.x !== undefined || v.y !== undefined), { message: 'informe n, ou x e y (não os dois)' })
  .refine((v) => v.n !== undefined || (v.x !== undefined && v.y !== undefined), { message: 'informe x e y juntos' });
export const PcPreencherInput = z.object(pcPreencherShape).strict();
export const PcDigitarInput = z.object(pcDigitarShape).strict();
export const PcTeclaInput = z.object(pcTeclaShape).strict();
export const PcRolarInput = z
  .object(pcRolarShape)
  .strict()
  .refine((v) => (v.x === undefined) === (v.y === undefined), { message: 'informe x e y juntos' });
export const PcFocarInput = z.object(pcFocarShape).strict();
export type PcClicarInput = z.infer<typeof PcClicarInput>;
export type PcRolarInput = z.infer<typeof PcRolarInput>;

/** Wheel units (Windows: 120 per notch, positive = up/right... for the vertical wheel positive scrolls up). */
export function pcWheel(direcao: 'cima' | 'baixo' | 'esquerda' | 'direita', quantidade: number): { wheel: number; hwheel: number } {
  const d = 120 * quantidade;
  switch (direcao) {
    case 'cima':
      return { wheel: d, hwheel: 0 };
    case 'baixo':
      return { wheel: -d, hwheel: 0 };
    case 'esquerda':
      return { wheel: 0, hwheel: -d };
    case 'direita':
      return { wheel: 0, hwheel: d };
  }
}
