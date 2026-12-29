import { randomUUID } from 'node:crypto';
import type { WebContents } from 'electron';
import type { Log } from '../layout-store';
import { CONFIRM_TIMEOUT_MS, MAX_ELEMENTS, boxToShot, isFinalAction, parseWebUrl, resolveKey, scrollDelta, shotScale, shotToCss } from './logic';
import { describeScript, elementsScript, focusScript, resolveScript, viewportScript } from './page-scripts';

/** What the controller needs from the app: ask the canvas for the pane, and show the pane's status/confirmation bar. */
export interface PaneUi {
  /** Asks the canvas window to open the (single) browser pane, starting at `url`; false when there is no canvas window to ask. */
  open(url?: string): boolean;
  /** The pane's status: busy label and the held final click. */
  state(s: { busy: boolean; confirm?: { id: string; name: string } }): void;
}

/** A failure the model should read as is (Portuguese, no internals). */
export class ToolError extends Error {}

export interface Elemento {
  n: number;
  papel: string;
  nome: string;
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface VerResult {
  /** PNG, base64, at most 1280 px wide. */
  png: string;
  largura: number;
  altura: number;
  url: string;
  title: string;
  elementos: Elemento[];
}
export interface ClickResult {
  clicked: boolean;
  /** The sentence the model reads. */
  text: string;
}

export interface BrowserControllerOptions {
  ui: PaneUi;
  log: Log;
  confirmTimeoutMs?: number;
  attachTimeoutMs?: number;
  loadTimeoutMs?: number;
}

const DEFAULT_ATTACH_MS = 10_000;
const DEFAULT_LOAD_MS = 20_000;
const SETTLE_MS = 400;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** `promise` or a rejection with `message` after `ms`. */
function within<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new ToolError(message)), ms);
  });
  return Promise.race([promise, t]).finally(() => clearTimeout(timer));
}

/**
 * Drives the page inside the pane's `<webview>` over the Chrome DevTools Protocol (webContents.debugger). One guest at a
 * time; the tools run one after the other. A final click (public or irreversible) is not made here on the model's word:
 * it is held until the user clicks [Clicar] in the pane (`decide`).
 */
export class BrowserController {
  readonly #o: BrowserControllerOptions;
  #guest: WebContents | undefined;
  #attached = false;
  #waiters: (() => void)[] = [];
  #chain: Promise<unknown> = Promise.resolve();
  #active = 0;
  #pending: { id: string; name: string; resolve: (r: 'clicked' | 'cancelled' | 'timeout') => void; timer: ReturnType<typeof setTimeout> } | undefined;
  /** Screenshot pixels per CSS px of the last `ver` (coordinates the model gives are in screenshot space). */
  #scale: number | undefined;

  constructor(o: BrowserControllerOptions) {
    this.#o = o;
  }

  /** The pane's `<webview>` got its guest contents (did-attach-webview). */
  attach(guest: WebContents): void {
    this.#guest = guest;
    this.#attached = false;
    this.#scale = undefined;
    guest.once('destroyed', () => {
      if (this.#guest !== guest) return;
      this.#guest = undefined;
      this.#attached = false;
      this.#scale = undefined;
      this.#settle('cancelled');
    });
    for (const w of this.#waiters.splice(0)) w();
  }

  /** The user's answer to the held final click; ignored unless it is for the one being held. */
  decide(id: string, click: boolean): void {
    if (this.#pending?.id === id) this.#settle(click ? 'clicked' : 'cancelled');
  }

  /** Called when the app is quitting: nothing stays held. */
  close(): void {
    this.#settle('cancelled');
  }

  // ---- tools ----

  abrir(url: string): Promise<{ url: string; title: string }> {
    return this.#run(async () => {
      const u = parseWebUrl(url);
      if (!u) throw new ToolError('Endereço inválido: só páginas http e https.');
      const g = await this.#ensurePane(u);
      if (g.fresh) await this.#waitLoaded(g.guest);
      else await this.#load(g.guest, u);
      await sleep(SETTLE_MS);
      return { url: g.guest.getURL(), title: g.guest.getTitle() };
    });
  }

  ver(): Promise<VerResult> {
    return this.#run(async () => {
      const { guest } = await this.#ensurePane();
      const size = await this.#eval<{ w: number; h: number }>(guest, viewportScript);
      const img = await within(guest.capturePage(), 8000, 'Não consegui tirar o print da página (o painel está visível?).');
      const raw = img.getSize();
      if (raw.width < 2 || raw.height < 2 || !size) throw new ToolError('O painel do navegador está sem área visível.');
      const { scale, width } = shotScale(size.w, raw.width);
      const shot = raw.width > width ? img.resize({ width, quality: 'good' }) : img;
      const out = shot.getSize();
      this.#scale = scale;
      const list = await this.#eval<{ els: { papel: unknown; nome: unknown; x: unknown; y: unknown; w: unknown; h: unknown }[] }>(guest, elementsScript(MAX_ELEMENTS));
      const elementos: Elemento[] = [];
      for (const e of list?.els ?? []) {
        if (![e.x, e.y, e.w, e.h].every((v) => typeof v === 'number' && Number.isFinite(v))) continue;
        const b = boxToShot({ x: e.x as number, y: e.y as number, w: e.w as number, h: e.h as number }, scale);
        elementos.push({ n: elementos.length + 1, papel: String(e.papel).slice(0, 24), nome: String(e.nome).slice(0, 80), ...b });
      }
      return { png: shot.toPNG().toString('base64'), largura: out.width, altura: out.height, url: guest.getURL(), title: guest.getTitle(), elementos };
    });
  }

  clicar(a: { n?: number | undefined; x?: number | undefined; y?: number | undefined; final?: boolean | undefined }): Promise<ClickResult> {
    return this.#run(async () => {
      const { guest } = await this.#ensurePane();
      const target = await this.#resolveTarget(guest, a);
      if (!isFinalAction({ final: a.final, name: target.name })) {
        await this.#mouseClick(guest, target.x, target.y);
        await sleep(SETTLE_MS);
        return { clicked: true, text: `Cliquei em «${target.name || 'elemento sem nome'}».` };
      }
      const label = target.name || 'elemento sem nome';
      const answer = await this.#hold(label);
      if (answer !== 'clicked') {
        const why = answer === 'timeout' ? 'O usuário não respondeu em 120 segundos, então contou como cancelado.' : 'O usuário clicou em Cancelar.';
        return { clicked: false, text: `NÃO CLICADO. ${why} O clique em «${label}» não foi feito. Não tente de novo sem o usuário pedir.` };
      }
      // the page may have moved while the user decided: the same target is resolved again and must still be the same thing
      const again = await this.#resolveTarget(guest, a);
      if (again.name !== target.name) return { clicked: false, text: `NÃO CLICADO. A página mudou enquanto o usuário decidia (agora o alvo é «${again.name || 'elemento sem nome'}»). Olhe a tela com navegador_ver e peça de novo.` };
      await this.#mouseClick(guest, again.x, again.y);
      await sleep(SETTLE_MS);
      return { clicked: true, text: `O usuário clicou em Clicar no painel e eu cliquei em «${label}».` };
    });
  }

  digitar(texto: string): Promise<void> {
    return this.#run(async () => {
      const { guest } = await this.#ensurePane();
      await this.#cdp(guest, 'Input.insertText', { text: texto });
    });
  }

  tecla(nome: string, final?: boolean): Promise<ClickResult> {
    return this.#run(async () => {
      const k = resolveKey(nome);
      if (!k) throw new ToolError(`Tecla desconhecida: ${nome.slice(0, 20)}.`);
      const { guest } = await this.#ensurePane();
      // Enter in a comment or message box (textarea, contenteditable), on a button or in a form that is not a search posts
      // or submits it on most sites, and Space presses a focused button: final actions, held for the user
      if (k.key === 'Enter' || k.key === ' ') {
        const f = await this.#eval<{ multiline: boolean; submits: boolean; name: string }>(guest, focusScript);
        const field = String(f?.name ?? '').slice(0, 80);
        const held = k.key === 'Enter' ? final === true || f?.multiline === true || f?.submits === true || isFinalAction({ name: field }) : final === true || isFinalAction({ name: field });
        if (held) {
          const label = `${k.key === 'Enter' ? 'Enter' : 'Espaço'} em «${field || 'sem nome'}»`;
          const answer = await this.#hold(label);
          if (answer !== 'clicked') {
            const why = answer === 'timeout' ? 'O usuário não respondeu em 120 segundos, então contou como cancelado.' : 'O usuário clicou em Cancelar.';
            return { clicked: false, text: `NÃO APERTADO. ${why} A tecla (que enviaria ou acionaria «${field || 'sem nome'}») não foi apertada. Não tente de novo sem o usuário pedir.` };
          }
          const again = await this.#eval<{ multiline: boolean; name: string }>(guest, focusScript);
          if (String(again?.name ?? '').slice(0, 80) !== field) return { clicked: false, text: 'NÃO APERTADO. O foco mudou enquanto o usuário decidia. Olhe com navegador_ver e peça de novo.' };
          await this.#key(guest, k);
          return { clicked: true, text: `O usuário clicou em Clicar no painel e eu apertei ${k.key === 'Enter' ? 'Enter' : 'Espaço'} em «${field || 'sem nome'}».` };
        }
      }
      await this.#key(guest, k);
      return { clicked: true, text: `Tecla ${k.key} apertada.` };
    });
  }

  async #key(guest: WebContents, k: NonNullable<ReturnType<typeof resolveKey>>): Promise<void> {
    const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
    await this.#cdp(guest, 'Input.dispatchKeyEvent', { type: k.text !== undefined ? 'keyDown' : 'rawKeyDown', ...base, ...(k.text !== undefined ? { text: k.text } : {}) });
    await this.#cdp(guest, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    await sleep(150);
  }

  rolar(direcao: 'cima' | 'baixo' | 'esquerda' | 'direita', quantidade = 3): Promise<void> {
    return this.#run(async () => {
      const { guest } = await this.#ensurePane();
      const size = await this.#eval<{ w: number; h: number }>(guest, viewportScript);
      const { dx, dy } = scrollDelta(direcao, quantidade);
      await this.#cdp(guest, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x: (size?.w ?? 600) / 2, y: (size?.h ?? 400) / 2, deltaX: dx, deltaY: dy });
      await sleep(300);
    });
  }

  voltar(): Promise<{ url: string; moved: boolean }> {
    return this.#run(async () => {
      const { guest } = await this.#ensurePane();
      const h = guest.navigationHistory;
      if (!h.canGoBack()) return { url: guest.getURL(), moved: false };
      h.goBack();
      await sleep(300);
      await this.#waitLoaded(guest);
      return { url: guest.getURL(), moved: true };
    });
  }

  // ---- internals ----

  /** One tool at a time; the pane shows "Jarbas está usando" for as long as any runs. */
  #run<T>(fn: () => Promise<T>): Promise<T> {
    const go = async (): Promise<T> => {
      this.#active++;
      this.#publish();
      try {
        return await fn();
      } finally {
        this.#active--;
        this.#publish();
      }
    };
    const next = this.#chain.then(go, go);
    this.#chain = next.catch(() => {});
    return next;
  }

  #publish(): void {
    const p = this.#pending;
    this.#o.ui.state({ busy: this.#active > 0, ...(p ? { confirm: { id: p.id, name: p.name } } : {}) });
  }

  /** The guest, opening the pane first when it is not there (the canvas is asked to; the webview attaches a moment later). */
  async #ensurePane(url?: string): Promise<{ guest: WebContents; fresh: boolean }> {
    if (this.#guest && !this.#guest.isDestroyed()) return { guest: this.#guest, fresh: false };
    this.#guest = undefined;
    const attached = new Promise<void>((res) => this.#waiters.push(res));
    if (!this.#o.ui.open(url)) throw new ToolError('O navegador só existe no modo canvas do Jarbas, e a janela do canvas não está aberta.');
    await within(attached, this.#o.attachTimeoutMs ?? DEFAULT_ATTACH_MS, 'Não consegui abrir o painel do navegador.');
    const guest = this.#guest as WebContents | undefined;
    if (!guest || guest.isDestroyed()) throw new ToolError('O painel do navegador fechou antes de abrir.');
    return { guest, fresh: true };
  }

  async #waitLoaded(guest: WebContents): Promise<void> {
    await sleep(300);
    if (!guest.isDestroyed() && guest.isLoading()) {
      await within(
        new Promise<void>((res) => guest.once('did-stop-loading', () => res())),
        this.#o.loadTimeoutMs ?? DEFAULT_LOAD_MS,
        'A página demorou demais para carregar.',
      ).catch((e) => {
        if (!(e instanceof ToolError)) throw e;
        this.#o.log('browser: load wait timed out', {});
      });
    }
  }

  async #load(guest: WebContents, url: string): Promise<void> {
    try {
      await within(guest.loadURL(url), this.#o.loadTimeoutMs ?? DEFAULT_LOAD_MS, 'A página demorou demais para carregar.');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // ERR_ABORTED: a redirect or a newer navigation took over; the page that is showing is what counts
      if (e instanceof ToolError) this.#o.log('browser: load timed out', {});
      else if (!/ERR_ABORTED/.test(msg)) throw new ToolError(`Falha ao carregar a página: ${msg.replace(/^.*?(ERR_[A-Z_]+).*$/s, '$1').slice(0, 80)}.`);
    }
  }

  #debugger(guest: WebContents): void {
    if (this.#attached && guest.debugger.isAttached()) return;
    try {
      if (!guest.debugger.isAttached()) guest.debugger.attach('1.3');
    } catch (e) {
      throw new ToolError(`Não consegui controlar a página: ${e instanceof Error ? e.message.slice(0, 80) : 'erro'}.`);
    }
    this.#attached = true;
    guest.debugger.once('detach', () => {
      if (this.#guest === guest) this.#attached = false;
    });
  }

  async #cdp(guest: WebContents, method: string, params: object = {}): Promise<unknown> {
    this.#debugger(guest);
    try {
      return await guest.debugger.sendCommand(method, params);
    } catch (e) {
      throw new ToolError(`A página recusou o comando (${method}): ${e instanceof Error ? e.message.slice(0, 80) : 'erro'}.`);
    }
  }

  /** Runs a script in the page and returns its (JSON) value. */
  async #eval<T>(guest: WebContents, expression: string): Promise<T | null> {
    const r = (await this.#cdp(guest, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })) as { result?: { value?: T }; exceptionDetails?: unknown };
    if (r.exceptionDetails) throw new ToolError('A página bloqueou a leitura dos elementos. Tente navegador_ver de novo.');
    return r.result?.value ?? null;
  }

  /** The click point (CSS px) and the target's name, from an element number or a point of the screenshot. */
  async #resolveTarget(guest: WebContents, a: { n?: number | undefined; x?: number | undefined; y?: number | undefined }): Promise<{ x: number; y: number; name: string }> {
    if (a.n !== undefined) {
      const r = await this.#eval<{ x: number; y: number; name: string }>(guest, resolveScript(a.n));
      if (!r || !Number.isFinite(r.x) || !Number.isFinite(r.y)) throw new ToolError(`O elemento ${a.n} não existe mais. Chame navegador_ver de novo.`);
      return { x: r.x, y: r.y, name: String(r.name ?? '') };
    }
    if (this.#scale === undefined) throw new ToolError('Chame navegador_ver antes de clicar por posição.');
    const p = shotToCss({ x: a.x ?? 0, y: a.y ?? 0 }, this.#scale);
    const d = await this.#eval<{ name: string }>(guest, describeScript(p.x, p.y));
    return { x: p.x, y: p.y, name: String(d?.name ?? '') };
  }

  async #mouseClick(guest: WebContents, x: number, y: number): Promise<void> {
    await this.#cdp(guest, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.#cdp(guest, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await this.#cdp(guest, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  }

  /** Shows the bar in the pane and waits for the user's click (or the timeout). */
  #hold(name: string): Promise<'clicked' | 'cancelled' | 'timeout'> {
    if (this.#pending) throw new ToolError('Já há uma ação esperando a confirmação do usuário.');
    const id = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.#settle('timeout'), this.#o.confirmTimeoutMs ?? CONFIRM_TIMEOUT_MS);
      this.#pending = { id, name: name.slice(0, 200), resolve, timer };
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
