import { randomUUID } from 'node:crypto';
import type { Log } from '../layout-store';
import { ToolError } from '../browser/controller';
import { HelperDown, type HelperReply } from './helper';
import {
  MAX_PC_ELEMENTS,
  MAX_PC_SHOT_WIDTH,
  PC_CONFIRM_TIMEOUT_MS,
  PC_IDLE_MS,
  PC_STOP_MS,
  PC_USER_BUSY,
  type PcElemento,
  type PcJanela,
  type PcVer,
  blockedCombo,
  helperRefusal,
  isPcFinalClick,
  idleFromTicks,
  isPcFinalKey,
  userIsBusy,
  keyboardRefusal,
  pointerRefusal,
  kindPt,
  parseCombo,
  pcWheel,
} from './logic';
import { WinMcpDown, type WinMcpPort, WinMcpToolError, type WinMcpTool, WinMcpUnavailable, parseSnapshot, snapshotScale, snapshotSize, unwrapSnapshot, winMcpRole, winMcpShortcut } from './windows-mcp';

/** What the controller shows on the dock: busy while it acts, and the final action it holds for the user's click. */
export interface PcUi {
  state(s: { busy: boolean; confirm?: { id: string; text: string } }): void;
}

export interface PcControllerOptions {
  helper: { call(op: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<HelperReply>; stop?(): void };
  ui: PcUi;
  log: Log;
  /** The Jarbas app's own processes: never a target. */
  forbidPids: readonly number[];
  confirmTimeoutMs?: number;
  /** The user counts as using the PC if their last input is newer than this (default PC_IDLE_MS). */
  idleThresholdMs?: number;
  now?: () => number;
  /** The experimental Windows-MCP engine: used only while `enabled()` says so. Every guard still runs here first. */
  winmcp?: { port: WinMcpPort; enabled(): boolean };
}

export interface PcClickResult {
  clicked: boolean;
  text: string;
}

/** An element of the last pc_ver. proc, pid and hwnd are the listed window's; bg: not in front when listed (pc_ver with janela). */
interface PcEl {
  name: string;
  kind: string;
  cx: number;
  cy: number;
  proc: string;
  pid: number;
  hwnd: number;
  bg?: number;
  /** Windows-MCP engine: the server's own id of the element, and whether it is a password field. */
  label?: number;
  pw?: boolean;
}

interface Probe {
  hwnd: number;
  pid: number;
  proc: string;
  title: string;
  name: string;
  focus: string;
}

const SETTLE_MS = 350;
/** Windows-MCP engine: the point of the last click stays valid for typing this long. */
const LAST_CLICK_TTL_MS = 15_000;
const TYPE_CHUNK = 12;
/** What the native set_value accepts as a field. */
const EDITABLE_KINDS: ReadonlySet<string> = new Set(['Edit', 'ComboBox', 'Document']);
const ITEM_KINDS: ReadonlySet<string> = new Set(['ListItem', 'DataItem', 'TreeItem']);
const BUSY_LINGER_MS = 2500;
/** Said to the model when the experimental engine could not start and the Jarbas's own did the job. */
export const WINMCP_FALLBACK = 'O motor experimental (Windows-MCP) não iniciou (precisa de uv e Python 3.14 e baixa o pacote no primeiro uso): usei o motor do Jarbas nesta ação.';
const WINMCP_READ_FALLBACK = 'O motor experimental (Windows-MCP) não respondeu à leitura da tela: usei o motor do Jarbas nesta leitura.';
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/**
 * Drives the whole Windows desktop through the native helper: screenshots, the foreground window's elements (UI
 * Automation), mouse, keyboard, the list of open windows. One tool at a time. A final action (public or irreversible:
 * publish, send, buy, delete, run a program file) is never done on the model's word: it waits for the user's click on
 * the dock (`decide`). The Jarbas's own windows are never touched, and the keyboard never reaches a terminal.
 */
export class PcController {
  readonly #o: PcControllerOptions;
  #chain: Promise<unknown> = Promise.resolve();
  #active = 0;
  #lingering: ReturnType<typeof setTimeout> | undefined;
  #pending: { id: string; text: string; resolve: (r: 'clicked' | 'cancelled' | 'timeout') => void; timer: ReturnType<typeof setTimeout> } | undefined;
  #shot: { x: number; y: number; scale: number; w: number; h: number } | undefined;
  /** `bg`: the element belongs to a window that was not in front when listed (pc_ver with janela). */
  #els: PcEl[] = [];
  #wins: { hwnd: number; title: string; proc: string }[] = [];
  /** The window the model last saw in front (pc_ver), brought forward (pc_focar) or clicked: the keyboard only goes there. */
  #keyTarget: number | undefined;
  /** The foreground window at the last pc_ver (or pc_focar): input is refused once another one is in front. */
  #verFg: number | undefined;
  /** System ticks at the start and end of our most recent input action: input inside it is ours (see PC_OWN_GRACE_MS). */
  #own: { t0: number; t1: number } | undefined;
  #stoppedUntil = 0;
  /** Windows-MCP engine: the last point clicked (physical pixels): where pc_digitar types, as that server's Type needs a place. */
  #lastClick: { x: number; y: number; hwnd: number; at: number } | undefined;
  /** The Windows-MCP request in flight: Parar aborts it. */
  #abort: AbortController | undefined;

  constructor(o: PcControllerOptions) {
    this.#o = o;
  }

  /** The user's answer to the held action; ignored unless it is for the one being held. */
  decide(id: string, click: boolean): void {
    if (this.#pending?.id === id) this.#settle(click ? 'clicked' : 'cancelled');
  }

  /** The dock's Parar: cancels what is held and refuses every tool for a while. */
  parar(): void {
    this.#stoppedUntil = this.#now() + PC_STOP_MS;
    // what is running right now (a long text being typed) stops too: the helper process is killed and restarts later
    this.#o.helper.stop?.();
    this.#abort?.abort();
    this.#settle('cancelled');
    this.#publish();
  }

  close(): void {
    this.#settle('cancelled');
  }

  // ---- tools ----

  ver(tela?: number, janela?: number, print?: boolean): Promise<PcVer> {
    return this.#run(async () => {
      // reading another window (janela) stays on the Jarbas engine: Snapshot only sees the screen as it is
      const eng = janela === undefined ? await this.#engine() : {};
      if (eng.wm) {
        try {
          return await this.#verWin(eng.wm, tela, print !== false);
        } catch (e) {
          if (!(e instanceof WinMcpUnavailable || e instanceof WinMcpDown || e instanceof WinMcpToolError)) throw e;
          this.#o.log('pc windows-mcp: Snapshot failed, using the Jarbas engine');
          return { ...(await this.#verHelper(tela, janela)), nota: WINMCP_READ_FALLBACK };
        }
      }
      const v = await this.#verHelper(tela, janela);
      return eng.note ? { ...v, nota: eng.note } : v;
    });
  }

  async #verHelper(tela?: number, janela?: number): Promise<PcVer> {
    this.#lastClick = undefined;
    {
      // whatever the previous listing was, it is not valid from here on: a failed pc_ver must not leave stale numbers
      this.#els = [];
      this.#verFg = undefined;
      const bgWin = janela !== undefined ? this.#wins[janela - 1] : undefined;
      if (janela !== undefined && !bgWin) throw new ToolError(`A janela ${janela} não está na lista. Chame pc_janelas de novo.`);
      const s = await this.#call('shot', { maxw: MAX_PC_SHOT_WIDTH, ...(tela !== undefined ? { mon: tela - 1 } : {}) }, 15_000);
      const shot = { x: num(s.x), y: num(s.y), scale: num(s.scale) || 1, w: num(s.pw), h: num(s.ph) };
      this.#shot = shot;
      const e = await this.#call('elements', { max: MAX_PC_ELEMENTS, x: shot.x, y: shot.y, w: shot.w, h: shot.h, timeout: 6000, ...(bgWin ? { hwnd: bgWin.hwnd } : {}) }, 12_000);
      // reading another window is read-only: the keyboard target and the "still in front" mark follow the real foreground
      const fgHwnd = bgWin ? num((await this.#call('fg', {}, 8000)).hwnd) : num(e.hwnd);
      const bg = bgWin && bgWin.hwnd !== fgHwnd ? bgWin.hwnd : undefined;
      if (bg === undefined) this.#keyTarget = num(e.hwnd) || undefined;
      this.#verFg = fgHwnd > 0 ? fgHwnd : undefined;
      const raw = Array.isArray(e.elements) ? (e.elements as Record<string, unknown>[]) : [];
      const els: PcElemento[] = [];
      this.#els = [];
      for (const r of raw) {
        const x = num(r.x);
        const y = num(r.y);
        const w = num(r.w);
        const h = num(r.h);
        const name = str(r.name).slice(0, 80);
        const kind = str(r.kind);
        this.#els.push({ name, kind, cx: Math.round(x + w / 2), cy: Math.round(y + h / 2), proc: str(e.proc), pid: num(e.pid), hwnd: num(e.hwnd) || bgWin?.hwnd || 0, ...(bg !== undefined ? { bg } : {}) });
        els.push({ n: els.length + 1, papel: kindPt(kind), nome: name, x: Math.round((x - shot.x) * shot.scale), y: Math.round((y - shot.y) * shot.scale), w: Math.round(w * shot.scale), h: Math.round(h * shot.scale) });
      }
      return {
        jpg: str(s.data),
        largura: num(s.w),
        altura: num(s.h),
        tela: num(s.mon) + 1,
        telas: num(s.count),
        janela: { title: str(e.title), proc: str(e.proc), ...(bg !== undefined ? { fundo: true } : {}) },
        elementos: els,
        semLista: e.timedOut === true,
      };
    }
  }

  /** pc_ver through Windows-MCP: its Snapshot lists the elements; the Jarbas helper still says which window is in front (the guards need it). */
  async #verWin(wm: WinMcpPort, tela: number | undefined, print: boolean): Promise<PcVer> {
    this.#lastClick = undefined;
    this.#els = [];
    this.#verFg = undefined;
    const fg = await this.#call('fg', {}, 8000);
    const snap = await this.#winRead(wm, 'Snapshot', { use_vision: print, use_ui_tree: true, ...(tela !== undefined ? { display: [tela - 1] } : {}) });
    const hwnd = num(fg.hwnd);
    this.#keyTarget = hwnd || undefined;
    this.#verFg = hwnd > 0 ? hwnd : undefined;
    const text = unwrapSnapshot(snap.text);
    // the list and x,y are pixels of the print when there is one (the server downscales it and prints the factor and origin); screen pixels without a print
    const sc = snap.image ? snapshotScale(text) : { k: 1, ox: 0, oy: 0 };
    const size = snapshotSize(text);
    this.#shot = { x: sc.ox, y: sc.oy, scale: 1 / sc.k, w: Math.round(size.w / sc.k), h: Math.round(size.h / sc.k) };
    const found = parseSnapshot(text);
    const els: PcElemento[] = [];
    for (const f of found) {
      this.#els.push({ name: f.name, kind: f.kind, cx: f.cx, cy: f.cy, proc: str(fg.proc), pid: num(fg.pid), hwnd, label: f.label, pw: f.password });
      els.push({ n: els.length + 1, papel: winMcpRole(f.kind), nome: f.name, x: Math.round((f.cx - sc.ox) / sc.k), y: Math.round((f.cy - sc.oy) / sc.k) });
    }
    return {
      jpg: snap.image?.data ?? '',
      mime: snap.image?.mimeType ?? 'image/png',
      motor: 'windows-mcp',
      largura: this.#shot.w,
      altura: this.#shot.h,
      tela: tela ?? 1,
      telas: 0,
      janela: { title: str(fg.title), proc: str(fg.proc) },
      elementos: els,
      semLista: els.length === 0,
    };
  }

  /** pc_tela: a plain screenshot, only with the Windows-MCP engine on. */
  tela(): Promise<{ data: string; mimeType: string; text: string }> {
    return this.#run(async () => {
      const wm = this.#o.winmcp?.enabled() ? this.#o.winmcp.port : undefined;
      if (!wm) throw new ToolError('pc_tela só existe com o motor experimental (Windows-MCP) ligado em Menu → Voz e autonomia → Voz.');
      try {
        await wm.ensure();
      } catch (e) {
        if (e instanceof WinMcpUnavailable) throw new ToolError('O motor experimental (Windows-MCP) não iniciou (precisa de uv e Python 3.14). Use pc_ver.');
        throw e;
      }
      const r = await this.#winRead(wm, 'Screenshot', { use_annotation: false }).catch((e: unknown) => {
        if (e instanceof WinMcpUnavailable || e instanceof WinMcpDown || e instanceof WinMcpToolError) throw new ToolError('O Windows-MCP não conseguiu tirar o print. Use pc_ver.');
        throw e;
      });
      if (!r.image) throw new ToolError('O Windows-MCP não devolveu a imagem do print. Use pc_ver.');
      return { data: r.image.data, mimeType: r.image.mimeType, text: 'Print da tela (Windows-MCP). Não muda nada na tela.' };
    });
  }

  clicar(a: { n?: number | undefined; x?: number | undefined; y?: number | undefined; botao?: 'esquerdo' | 'direito' | undefined; duplo?: boolean | undefined; final?: boolean | undefined }): Promise<PcClickResult> {
    return this.#run(async () => {
      const eng = await this.#engine();
      const t = this.#target(a);
      await this.#guardUser();
      await this.#guardTarget();
      const before = await this.#probe(t.x, t.y);
      // the element's own program counts as much as the program under the probe point (a final decision uses both)
      const el = a.n !== undefined ? this.#els[a.n - 1] : undefined;
      if (this.#o.forbidPids.includes(before.pid) || (el !== undefined && this.#o.forbidPids.includes(el.pid))) throw new ToolError(helperRefusal('jarbas_window'));
      const blockedPointer = pointerRefusal(before.proc) ?? (el ? pointerRefusal(el.proc) : undefined);
      if (blockedPointer) throw new ToolError(blockedPointer);
      const names = [...new Set([t.name, before.name].filter((n) => n.length > 0))];
      const label = names[0] ?? 'ponto sem nome';
      const where = before.proc || 'a tela';
      const args = { x: t.x, y: t.y, right: a.botao === 'direito', double: a.duplo === true };
      const final = isPcFinalClick({ final: a.final, names, proc: before.proc, double: a.duplo === true }) || (el !== undefined && isPcFinalClick({ final: a.final, names, proc: el.proc, double: a.duplo === true }));
      if (!final) {
        const how = await this.#press(el, t, args, a.duplo === true, eng.wm, before);
        this.#keyTarget = before.hwnd || undefined;
        return { clicked: true, text: `${how === 'click' ? 'Cliquei' : 'Acionei'}${a.duplo ? ' duas vezes' : ''} em «${label}» (${where}). Confira com pc_ver.${eng.note ? ` ${eng.note}` : ''}` };
      }
      const answer = await this.#hold(`clicar em «${label}» (${where})`);
      if (answer !== 'clicked') return { clicked: false, text: this.#notDone(answer, `o clique em «${label}»`) };
      const after = await this.#probe(t.x, t.y);
      if (after.hwnd !== before.hwnd || after.name !== before.name) return { clicked: false, text: `NÃO CLICADO. A tela mudou enquanto o usuário decidia (agora o ponto é «${after.name || 'sem nome'}» em ${after.proc || '?'}). Olhe com pc_ver e peça de novo.` };
      const how = await this.#press(el, t, args, a.duplo === true, eng.wm, after);
      this.#keyTarget = before.hwnd || undefined;
      return { clicked: true, text: `O usuário clicou em Clicar na barra do Jarbas e eu ${how === 'click' ? 'cliquei' : 'acionei'} em «${label}» (${where}).${eng.note ? ` ${eng.note}` : ''}` };
    });
  }

  /** Resolves to a sentence for the model when the engine had to be changed for this call. */
  digitar(texto: string): Promise<string | void> {
    return this.#run(async () => {
      // a line break is Shift+Enter in the Jarbas engine; Windows-MCP's Type would press Enter (sends the message): that text stays there
      const eng = /[\r\n]/.test(texto) ? { note: undefined, wm: undefined } : await this.#engine();
      await this.#guardUser();
      const fg = await this.#foreground();
      const refusal = keyboardRefusal({ proc: fg.proc, typing: true, text: texto });
      if (refusal) throw new ToolError(refusal);
      this.#sameTarget(fg);
      if (eng.wm) {
        // Windows-MCP's Type requires loc or label (tools/input.py: "Either loc or label must be provided"), so it cannot type
        // into the focused element alone: it goes to the point of a click made moments ago in this same window, after this listing
        const p = this.#lastClick;
        if (!p || this.#now() - p.at > LAST_CLICK_TTL_MS || p.hwnd !== fg.hwnd) {
          this.#lastClick = undefined;
          throw new ToolError('No motor experimental (Windows-MCP) o texto vai para o ponto do último clique, que vale por poucos segundos e some quando a tela é lida de novo: clique no campo com pc_clicar e digite em seguida.');
        }
        await this.#typeAt(eng.wm, p, fg.hwnd, undefined, texto, false);
      } else await this.#act('type', { text: texto }, 10_000 + texto.length * 15);
      return eng.note;
    });
  }

  /** Writes a field's value through UI Automation (no keystrokes): same refusals as typing, same window rules. */
  preencher(n: number, texto: string): Promise<string | void> {
    return this.#run(async () => {
      const eng = await this.#engine();
      const el = this.#els[n - 1];
      if (!el) throw new ToolError(`O elemento ${n} não está na última lista. Chame pc_ver de novo.`);
      if (el.bg !== undefined) throw new ToolError('Esse campo é de uma janela que não está na frente. Traga-a com pc_focar e olhe com pc_ver antes de preencher.');
      await this.#guardUser();
      const fg = await this.#foreground();
      const refusal = keyboardRefusal({ proc: fg.proc, typing: true, text: texto });
      if (refusal) throw new ToolError(refusal);
      this.#sameTarget(fg);
      if (eng.wm) {
        // no UI Automation value here: the field is clicked and its text replaced
        if (el.pw === true) throw new ToolError(helperRefusal('password_field'));
        // the native set_value only takes text fields: Type clicks first, so a button must never get here
        if (!EDITABLE_KINDS.has(el.kind)) throw new ToolError(helperRefusal('no_value'));
        await this.#typeAt(eng.wm, { x: el.cx, y: el.cy }, fg.hwnd, el.name, texto, true);
        this.#lastClick = { x: el.cx, y: el.cy, hwnd: fg.hwnd, at: this.#now() };
        return eng.note;
      }
      const r = await this.#patternCall('set_value', { n, hwnd: el.hwnd, text: texto }, `o campo «${el.name || 'sem nome'}»`);
      if (!r.ok) throw new ToolError(helperRefusal(str(r.error)));
      await sleep(SETTLE_MS);
      return eng.note;
    });
  }

  tecla(nome: string, vezes = 1, final?: boolean): Promise<PcClickResult> {
    return this.#run(async () => {
      const eng = await this.#engine();
      const combo = parseCombo(nome);
      if (typeof combo === 'string') throw new ToolError(combo);
      const blocked = blockedCombo(combo);
      if (blocked) throw new ToolError(blocked);
      if (combo.media) {
        // global media keys take neither the focus nor the cursor, and the user asked for them: no idle guard
        await this.#act('key', { vks: combo.vks, media: true, times: vezes });
        return { clicked: true, text: `Tecla de mídia ${combo.label} enviada.` };
      }
      await this.#guardUser();
      const fg = await this.#foreground();
      const refusal = keyboardRefusal({ proc: fg.proc, combo, typing: false }) ?? blockedCombo(combo, fg.proc);
      if (refusal) throw new ToolError(refusal);
      this.#sameTarget(fg);
      if (!isPcFinalKey({ final, combo, proc: fg.proc, focusName: fg.focus })) {
        await this.#keys(combo, vezes, eng.wm);
        return { clicked: true, text: `Apertei ${combo.label}${vezes > 1 ? ` ${vezes} vezes` : ''} em «${fg.title.slice(0, 80) || fg.proc}».${eng.note ? ` ${eng.note}` : ''}` };
      }
      const where = fg.title ? `«${fg.title.slice(0, 80)}» (${fg.proc})` : fg.proc;
      const answer = await this.#hold(`apertar ${combo.label} em ${where}${fg.focus ? `, no campo «${fg.focus.slice(0, 60)}»` : ''}`);
      if (answer !== 'clicked') return { clicked: false, text: this.#notDone(answer, `a tecla ${combo.label}`) };
      const now = await this.#foreground();
      if (now.hwnd !== fg.hwnd || now.title !== fg.title || now.focus !== fg.focus) return { clicked: false, text: 'NÃO APERTADO. A janela, a aba ou o campo da frente mudou enquanto o usuário decidia. Olhe com pc_ver e peça de novo.' };
      await this.#keys(combo, 1, eng.wm);
      return { clicked: true, text: `O usuário clicou em Clicar na barra do Jarbas e eu apertei ${combo.label}.${eng.note ? ` ${eng.note}` : ''}` };
    });
  }

  rolar(direcao: 'cima' | 'baixo' | 'esquerda' | 'direita', quantidade = 3, x?: number, y?: number): Promise<string | void> {
    return this.#run(async () => {
      const eng = await this.#engine();
      const shot = this.#shot;
      if (!shot) throw new ToolError('Chame pc_ver antes de rolar.');
      await this.#guardUser();
      await this.#guardTarget();
      if (eng.wm) {
        // the wheel goes to the window under the point: it must be the one pc_ver saw (the center of the listed elements when none is given)
        const p = x !== undefined && y !== undefined ? this.#toPhysical(x, y) : this.#centerOfEls();
        if (!p) throw new ToolError('Sem elementos na lista para achar o meio da janela: informe x e y.');
        const probe = await this.#guardPoint(p, this.#verFg);
        const horizontal = direcao === 'esquerda' || direcao === 'direita';
        const dir = { cima: 'up', baixo: 'down', esquerda: 'left', direita: 'right' }[direcao];
        await this.#winInput(eng.wm, 'Scroll', { loc: [p.x, p.y], type: horizontal ? 'horizontal' : 'vertical', direction: dir, wheel_times: quantidade }, 20_000, { x: p.x, y: p.y, probe });
        return eng.note;
      }
      const p = x !== undefined && y !== undefined ? this.#toPhysical(x, y) : { x: Math.round(shot.x + shot.w / 2), y: Math.round(shot.y + shot.h / 2) };
      await this.#act('scroll', { ...p, ...pcWheel(direcao, quantidade) });
      return eng.note;
    });
  }

  janelas(): Promise<PcJanela[]> {
    return this.#run(async () => {
      const r = await this.#call('windows');
      const raw = Array.isArray(r.windows) ? (r.windows as Record<string, unknown>[]) : [];
      this.#wins = [];
      const out: PcJanela[] = [];
      for (const w of raw) {
        if (this.#o.forbidPids.includes(num(w.pid))) continue;
        this.#wins.push({ hwnd: num(w.hwnd), title: str(w.title), proc: str(w.proc) });
        out.push({ n: out.length + 1, title: str(w.title), proc: str(w.proc), min: w.min === true });
      }
      return out;
    });
  }

  focar(n: number): Promise<string> {
    return this.#run(async () => {
      const eng = await this.#engine();
      const w = this.#wins[n - 1];
      if (!w) throw new ToolError(`A janela ${n} não está na lista. Chame pc_janelas de novo.`);
      const blocked = pointerRefusal(w.proc);
      if (blocked) throw new ToolError(blocked);
      await this.#guardUser();
      // always the native helper, which brings THAT window (by handle): the server's App switch finds a window by fuzzy name
      const focused = (await this.#act('focus', { hwnd: w.hwnd })).focused === true;
      if (focused) {
        this.#keyTarget = w.hwnd;
        this.#verFg = w.hwnd;
      }
      const base = focused ? `Janela «${w.title.slice(0, 80)}» (${w.proc}) em primeiro plano.` : `Pedi para trazer «${w.title.slice(0, 80)}» para a frente, mas o Windows não deixou. Clique na janela (pc_ver e pc_clicar).`;
      return eng.note ? `${base} ${eng.note}` : base;
    });
  }

  /** Seconds since the last keyboard or mouse input (the Jarbas's own included), and whether that counts as the user using the PC. */
  ocioso(): Promise<{ segundos: number; usando: boolean }> {
    return this.#run(async () => {
      const i = await this.#idle();
      return { segundos: Math.floor(i.idleMs / 1000), usando: this.#busy(i) };
    });
  }

  // ---- internals ----

  async #idle(): Promise<{ idleMs: number; last: number | undefined; tick?: number }> {
    const r = await this.#call('idle', {}, 5000);
    if (!r.ok) throw new ToolError('Não consegui saber se o usuário está usando o computador, então o Jarbas não age.');
    if (typeof r.tick === 'number' && typeof r.last === 'number') return { idleMs: idleFromTicks(r.tick, r.last), last: r.last, tick: r.tick };
    return { idleMs: num(r.idleMs), last: undefined };
  }

  #busy(i: { idleMs: number; last: number | undefined; tick?: number }): boolean {
    return userIsBusy({ idleMs: i.idleMs, last: i.last, own: this.#own, thresholdMs: this.#o.idleThresholdMs ?? PC_IDLE_MS });
  }

  /** Before an input action: never take the mouse or keyboard while the user is using the PC. */
  async #guardUser(): Promise<void> {
    if (this.#busy(await this.#idle())) throw new ToolError(PC_USER_BUSY);
  }

  /** A UI Automation pattern call. If the helper does not answer in time the action may have happened: never retried, pc_ver first. */
  async #patternCall(op: string, args: Record<string, unknown>, what: string): Promise<HelperReply> {
    const maybe = (): ToolError => {
      this.#els = [];
      this.#verFg = undefined;
      return new ToolError(`O Windows não respondeu a tempo em ${what}: a ação PODE ter acontecido. NÃO repita. Olhe com pc_ver para conferir antes de qualquer outra ação.`);
    };
    let r: HelperReply;
    try {
      r = await this.#call(op, args, 10_000);
    } catch (e) {
      if (e instanceof ToolError) throw maybe();
      throw e;
    }
    if (!r.ok && r.error === 'timeout') throw maybe();
    return r;
  }

  /** Before a click or scroll: the window in front must still be the one pc_ver (or pc_focar) saw. */
  async #guardTarget(): Promise<void> {
    const fg = await this.#call('fg', {}, 8000);
    this.#sameVer(num(fg.hwnd), str(fg.title), str(fg.proc));
  }

  #sameVer(hwnd: number, title: string, proc: string): void {
    if (this.#verFg === undefined) throw new ToolError('O Jarbas não tem uma janela de referência (o último pc_ver falhou ou não achou janela em primeiro plano). Nada foi feito. Chame pc_ver antes de agir.');
    if (hwnd !== this.#verFg) {
      this.#keyTarget = undefined;
      throw new ToolError(`A janela da frente mudou desde o último pc_ver: agora é «${title.slice(0, 80) || proc}» (${proc || '?'}). Nada foi feito. Chame pc_ver de novo para ver a tela como está.`);
    }
  }

  /** A click: by element number it first tries UI Automation (no mouse), and falls back to the real click. */
  async #press(el: PcEl | undefined, t: { x: number; y: number }, args: Record<string, unknown>, double: boolean, wm?: WinMcpPort, probed?: Probe): Promise<'click' | 'invoke'> {
    if (wm) {
      // the point was probed (window, program, name) by the caller: the server clicks exactly there, never by its own element id
      await this.#winInput(wm, 'Click', { loc: [t.x, t.y], button: args.right === true ? 'right' : 'left', clicks: double ? 2 : 1 }, 20_000, probed ? { x: t.x, y: t.y, probe: probed } : undefined);
      this.#lastClick = { x: t.x, y: t.y, hwnd: probed?.hwnd ?? 0, at: this.#now() };
      return 'click';
    }
    // list, grid and tree items are selected by a click and OPENED by Invoke (Explorer, the desktop): never invoked
    if (el !== undefined && args.right !== true && !double && !ITEM_KINDS.has(el.kind)) {
      const n = this.#els.indexOf(el) + 1;
      const r = await this.#patternCall('invoke', { n, hwnd: el.hwnd }, `«${el.name || 'sem nome'}»`);
      if (r.ok) {
        await sleep(SETTLE_MS);
        return 'invoke';
      }
      if (str(r.error) !== 'no_pattern') throw new ToolError(helperRefusal(str(r.error)));
    }
    const bg = el?.bg;
    if (bg !== undefined && (await this.#probe(t.x, t.y)).hwnd !== bg) throw new ToolError('Esse elemento é de uma janela que está coberta por outra. Traga-a com pc_focar e olhe com pc_ver antes de clicar.');
    await this.#act('click', args);
    return 'click';
  }

  /**
   * The engine for this call: the Windows-MCP port when the setting is on and the server answers; otherwise the Jarbas's
   * own, with the sentence that says why (never a silent switch). Called before the guards: a slow first start of the
   * server must not sit between a guard and its action.
   */
  async #engine(): Promise<{ wm?: WinMcpPort; note?: string }> {
    const w = this.#o.winmcp;
    if (!w?.enabled()) return {};
    try {
      await w.port.ensure();
      return { wm: w.port };
    } catch (e) {
      if (!(e instanceof WinMcpUnavailable)) throw e;
      this.#o.log('pc windows-mcp: unavailable, using the Jarbas engine for this call');
      return { note: WINMCP_FALLBACK };
    }
  }

  /** A read through the server (Snapshot, Screenshot): nothing to guard, audited by one line. */
  async #winRead(wm: WinMcpPort, tool: WinMcpTool, args: Record<string, unknown>) {
    this.#o.log('pc windows-mcp: read', { tool });
    return wm.call(tool, args, 40_000);
  }

  /**
   * An input action through the server. The guards ran before; this one audits it (tool name only, never the text), marks
   * the input as ours for the idle guard (the helper's own tick clock, before and after) and turns the server's failures
   * into sentences. A server that dies mid-action is never retried: the action may have happened.
   */
  async #winInput(wm: WinMcpPort, tool: WinMcpTool, args: Record<string, unknown>, timeoutMs = 20_000, at?: { x: number; y: number; probe: Probe }): Promise<void> {
    this.#stopCheck();
    this.#o.log('pc windows-mcp: input', { tool });
    const t0 = (await this.#idle()).tick;
    if (at) {
      // the last look before the server acts: the same window, program and element must still be under the point
      const now = await this.#probe(at.x, at.y);
      if (now.hwnd !== at.probe.hwnd || now.pid !== at.probe.pid || now.proc !== at.probe.proc || now.name !== at.probe.name) {
        throw new ToolError(`A tela mudou no último instante (agora o ponto é «${now.name || 'sem nome'}» em ${now.proc || '?'}). Nada foi feito. Olhe com pc_ver e peça de novo.`);
      }
    }
    this.#stopCheck();
    const ac = new AbortController();
    this.#abort = ac;
    try {
      await wm.call(tool, args, timeoutMs, ac.signal);
    } catch (e) {
      this.#stopCheck();
      if (e instanceof WinMcpToolError) throw new ToolError(`O Windows-MCP recusou a ação (${e.message.slice(0, 160)}). Olhe a tela com pc_ver.`);
      if (e instanceof WinMcpDown || e instanceof WinMcpUnavailable) {
        this.#els = [];
        this.#verFg = undefined;
        throw new ToolError('O Windows-MCP não respondeu a tempo: a ação PODE ter acontecido. NÃO repita. Olhe com pc_ver para conferir antes de qualquer outra ação.');
      }
      throw e;
    } finally {
      if (this.#abort === ac) this.#abort = undefined;
    }
    const t1 = (await this.#idle()).tick;
    this.#own = t0 !== undefined && t1 !== undefined ? { t0, t1 } : undefined;
    await sleep(SETTLE_MS);
  }

  /** Keys through the engine in use: Windows-MCP's Shortcut (once per repeat), or the helper (also always for media keys). */
  async #keys(combo: { vks: number[]; media: boolean; label: string }, vezes: number, wm?: WinMcpPort): Promise<void> {
    if (!wm || combo.media) {
      await this.#act('key', { vks: combo.vks, times: vezes });
      return;
    }
    for (let i = 0; i < vezes; i++) {
      if (i > 0) {
        // every repetition is a new input: the user may have started using the PC, Parar may have been pressed, another window may be in front
        this.#stopCheck();
        await this.#guardUser();
        this.#sameTarget(await this.#foreground());
      }
      await this.#winInput(wm, 'Shortcut', { shortcut: winMcpShortcut(combo.label) });
    }
  }

  #stopCheck(): void {
    if (this.#now() < this.#stoppedUntil) throw new ToolError('O usuário apertou Parar. Não use mais o computador agora; responda a ele.');
  }

  /**
   * Type through the server at a point (it clicks there first): the click gets the same checks as pc_clicar (window, program,
   * and the final-action card when the element there is Enviar, Excluir...). A long text goes in chunks, with the
   * foreground and the user's idleness checked between them (the native engine does the same with focus_changed).
   */
  async #typeAt(wm: WinMcpPort, p: { x: number; y: number }, hwnd: number, elName: string | undefined, texto: string, clear: boolean): Promise<void> {
    let probe = await this.#guardPoint(p, hwnd);
    const names = [...new Set([elName ?? '', probe.name].filter((n) => n.length > 0))];
    if (isPcFinalClick({ names, proc: probe.proc, double: false })) {
      const label = names[0] ?? 'ponto sem nome';
      const answer = await this.#hold(`clicar em «${label}» (${probe.proc || 'a tela'}) para escrever nele`);
      if (answer !== 'clicked') throw new ToolError(this.#notDone(answer, `o clique em «${label}»`));
      const held = probe;
      probe = await this.#probe(p.x, p.y);
      if (probe.hwnd !== hwnd || probe.name !== held.name) throw new ToolError('NÃO FEITO. A tela mudou enquanto o usuário decidia. Olhe com pc_ver e peça de novo.');
    }
    for (let i = 0; i * TYPE_CHUNK < texto.length; i++) {
      if (i > 0) {
        this.#stopCheck();
        await this.#guardUser();
        this.#sameTarget(await this.#foreground());
        probe = await this.#guardPoint(p, hwnd);
      }
      const chunk = texto.slice(i * TYPE_CHUNK, (i + 1) * TYPE_CHUNK);
      await this.#winInput(wm, 'Type', { text: chunk, loc: [p.x, p.y], clear: clear && i === 0, press_enter: false, ...(i > 0 ? { caret_position: 'end' } : {}) }, 10_000, { x: p.x, y: p.y, probe });
    }
  }

  /** Before an input at a point: the window there is the expected one, not the Jarbas's, not a terminal. */
  async #guardPoint(p: { x: number; y: number }, expectedHwnd: number | undefined): Promise<Probe> {
    const pr = await this.#probe(p.x, p.y);
    if (this.#o.forbidPids.includes(pr.pid)) throw new ToolError(helperRefusal('jarbas_window'));
    const blocked = pointerRefusal(pr.proc);
    if (blocked) throw new ToolError(blocked);
    if (expectedHwnd !== undefined && pr.hwnd !== expectedHwnd) throw new ToolError('O ponto de destino não está mais na janela que o pc_ver mostrou. Nada foi feito. Olhe com pc_ver e clique de novo.');
    return pr;
  }

  /** The middle of the listed elements (where to scroll when the model gives no point). */
  #centerOfEls(): { x: number; y: number } | undefined {
    if (this.#els.length === 0) return undefined;
    const xs = this.#els.map((e) => e.cx).sort((a, b) => a - b);
    const ys = this.#els.map((e) => e.cy).sort((a, b) => a - b);
    return { x: xs[Math.floor(xs.length / 2)]!, y: ys[Math.floor(ys.length / 2)]! };
  }

  #now(): number {
    return (this.#o.now ?? Date.now)();
  }

  #run<T>(fn: () => Promise<T>): Promise<T> {
    const go = async (): Promise<T> => {
      if (this.#now() < this.#stoppedUntil) throw new ToolError('O usuário apertou Parar. Não use mais o computador agora; responda a ele.');
      this.#active++;
      if (this.#lingering) clearTimeout(this.#lingering);
      this.#lingering = undefined;
      this.#publish();
      try {
        return await fn();
      } finally {
        this.#active--;
        this.#lingering = setTimeout(() => {
          this.#lingering = undefined;
          this.#publish();
        }, BUSY_LINGER_MS);
      }
    };
    const next = this.#chain.then(go, go);
    this.#chain = next.catch(() => {});
    return next;
  }

  #publish(): void {
    const p = this.#pending;
    const busy = this.#now() >= this.#stoppedUntil && (this.#active > 0 || this.#lingering !== undefined);
    this.#o.ui.state({ busy, ...(p ? { confirm: { id: p.id, text: p.text } } : {}) });
  }

  async #call(op: string, args: Record<string, unknown> = {}, timeoutMs?: number): Promise<HelperReply> {
    try {
      return await this.#o.helper.call(op, args, timeoutMs);
    } catch (e) {
      if (e instanceof HelperDown && e.message === 'unsupported') throw new ToolError('O controle do computador só existe no Windows.');
      if (e instanceof HelperDown) throw new ToolError('O controle do computador não respondeu (um programa travado pode ter segurado). Tente de novo.');
      throw e;
    }
  }

  /** An input action: the helper's own refusal becomes the model's sentence; then a moment for the screen to react. */
  async #act(op: string, args: Record<string, unknown>, timeoutMs?: number): Promise<HelperReply> {
    const r = await this.#call(op, args, timeoutMs);
    if (!r.ok) throw new ToolError(helperRefusal(str(r.error)));
    this.#own = typeof r.t0 === 'number' && typeof r.t1 === 'number' ? { t0: r.t0, t1: r.t1 } : undefined;
    await sleep(SETTLE_MS);
    return r;
  }

  async #probe(x: number, y: number): Promise<Probe> {
    const r = await this.#call('probe', { x, y }, 8000);
    return { hwnd: num(r.hwnd), pid: num(r.pid), proc: str(r.proc), title: str(r.title), name: str(r.name), focus: str(r.focus) };
  }

  /** The foreground window, and the name of the focused element in it. */
  async #foreground(): Promise<Probe> {
    const fg = await this.#call('fg', {}, 8000);
    const pid = num(fg.pid);
    if (this.#o.forbidPids.includes(pid)) throw new ToolError('A janela em primeiro plano é do próprio Jarbas. Traga o programa certo para a frente com pc_janelas e pc_focar, ou clique nele.');
    return { hwnd: num(fg.hwnd), pid, proc: str(fg.proc), title: str(fg.title), name: '', focus: str(fg.focus) };
  }

  /**
   * The keyboard goes only to the window the model last saw, focused or clicked: the user (or a program) may have
   * brought another one to the front in between, and keys meant for one app must not land in another.
   */
  #sameTarget(fg: Probe): void {
    this.#sameVer(fg.hwnd, fg.title, fg.proc);
    if (this.#keyTarget === undefined) throw new ToolError('Antes de digitar ou apertar teclas, olhe a tela com pc_ver (ou traga a janela com pc_focar) para o Jarbas saber em que janela está.');
    if (fg.hwnd !== this.#keyTarget) {
      this.#keyTarget = undefined;
      throw new ToolError(`A janela da frente mudou: agora é «${fg.title.slice(0, 80) || fg.proc}» (${fg.proc}). Nada foi digitado. Olhe com pc_ver e, se for a janela certa, tente de novo; se não, traga a certa com pc_focar. Se o usuário estiver usando o computador, pergunte antes de continuar.`);
    }
  }

  #toPhysical(x: number, y: number): { x: number; y: number } {
    const s = this.#shot;
    if (!s) throw new ToolError('Chame pc_ver antes de usar posições do print.');
    return { x: Math.round(s.x + x / s.scale), y: Math.round(s.y + y / s.scale) };
  }

  #target(a: { n?: number | undefined; x?: number | undefined; y?: number | undefined }): { x: number; y: number; name: string } {
    if (a.n !== undefined) {
      const e = this.#els[a.n - 1];
      if (!e) throw new ToolError(`O elemento ${a.n} não está na última lista. Chame pc_ver de novo.`);
      return { x: e.cx, y: e.cy, name: e.name };
    }
    return { ...this.#toPhysical(a.x ?? 0, a.y ?? 0), name: '' };
  }

  #notDone(answer: 'clicked' | 'cancelled' | 'timeout', what: string): string {
    const why = answer === 'timeout' ? 'O usuário não respondeu em 120 segundos, então contou como cancelado.' : 'O usuário cancelou.';
    return `NÃO FEITO. ${why} ${what[0]!.toUpperCase()}${what.slice(1)} não aconteceu. Não tente de novo sem o usuário pedir.`;
  }

  #hold(text: string): Promise<'clicked' | 'cancelled' | 'timeout'> {
    if (this.#pending) throw new ToolError('Já há uma ação esperando a confirmação do usuário.');
    const id = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.#settle('timeout'), this.#o.confirmTimeoutMs ?? PC_CONFIRM_TIMEOUT_MS);
      this.#pending = { id, text: text.slice(0, 240), resolve, timer };
      this.#publish();
    });
  }

  #settle(answer: 'clicked' | 'cancelled' | 'timeout'): void {
    const p = this.#pending;
    if (!p) return;
    this.#pending = undefined;
    clearTimeout(p.timer);
    p.resolve(answer);
    this.#publish();
  }
}

