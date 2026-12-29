import fs from 'node:fs';
import path from 'node:path';
import type { Log } from '../layout-store';
import { MAX_PC_ELEMENTS, kindPt } from './logic';

/*
 * Optional, experimental "Motor do computador": CursorTouch/Windows-MCP (MIT, PyPI `windows-mcp`) behind the same PC
 * guards. This module is only the MCP client: it spawns the server on first use, talks to it over stdio and exposes a
 * fixed ALLOWLIST of its tools. Tool names and input schemas were read from the project's source (04/12/2026):
 *   https://github.com/CursorTouch/Windows-MCP  (README.md; src/windows_mcp/tools/{input,snapshot,app,_snapshot_helpers}.py;
 *   src/windows_mcp/tree/views.py for the element line format). Launch: `uvx windows-mcp serve` (stdio is the default);
 *   telemetry is ON unless ANONYMIZED_TELEMETRY=false (README). The real server was never run when this was written.
 */

/** The pinned release (PyPI 0.9.1). */
export const WINMCP_VERSION = '0.9.1';
/** The only tools of the server the Jarbas can ever call. PowerShell, FileSystem, Registry, Process, Clipboard, Scrape, Notification, Move... are not here. */
export const WINMCP_ALLOWED = ['Snapshot', 'Screenshot', 'Click', 'Type', 'Scroll', 'Shortcut', 'App'] as const;
export type WinMcpTool = (typeof WINMCP_ALLOWED)[number];
/** Reads can be repeated after a crash; inputs never are (the action may have happened). */
const READS: ReadonlySet<string> = new Set(['Snapshot', 'Screenshot']);
/** App modes the Jarbas uses. `launch_executable` (runs any file) is never allowed. */
const APP_MODES: ReadonlySet<string> = new Set(['launch', 'switch', 'resize']);
const APP_FORBIDDEN_KEYS = ['executable', 'args', 'cwd'] as const;

export interface WinMcpResult {
  text: string;
  image?: { data: string; mimeType: string };
}

/** The server could not be started (no uv, no Python 3.14, offline on first download, repeated crash): the caller falls back. */
export class WinMcpUnavailable extends Error {}
/** The server died or timed out while doing an action: it MAY have happened, so it is never repeated. */
export class WinMcpDown extends Error {}
/** The server refused or failed the call itself (its own error text). */
export class WinMcpToolError extends Error {}

/** What the PcController needs from the engine (the real client, or a fake in tests). */
export interface WinMcpPort {
  /** Starts the server if needed; throws WinMcpUnavailable. Called before the guards so a slow first start does not sit between a guard and its action. */
  ensure(): Promise<void>;
  /** `signal` aborts the request in flight (the dock's Parar): the call then fails as WinMcpDown (the action may have happened). */
  call(tool: WinMcpTool, args: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal): Promise<WinMcpResult>;
  close(): Promise<void>;
}

export interface WinMcpOptions {
  log: Log;
  /** Tests: replaces `uvx`. */
  command?: string;
  /** Tests: replaces `--from windows-mcp==0.9.1 windows-mcp serve`. */
  args?: string[];
  /** Extra environment for the server; the telemetry switch is always forced off. */
  env?: Record<string, string>;
  /** Tests: shorter than the first-download wait. */
  connectTimeoutMs?: number;
}

/** Telemetry is on by default in Windows-MCP: always off here (an empty PostHog key makes it skip its own init, too). */
export const WINMCP_ENV: Readonly<Record<string, string>> = Object.freeze({ ANONYMIZED_TELEMETRY: 'false', POSTHOG_API_KEY: '' });

const DEFAULT_CONNECT_MS = 180_000; // the first `uvx` run downloads the package and its dependencies
const DEFAULT_CALL_MS = 30_000;
const DOWN_COOLDOWN_MS = 60_000;

function uvxCommand(): string {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? '';
  const local = path.join(home, '.local', 'bin', process.platform === 'win32' ? 'uvx.exe' : 'uvx');
  return home && fs.existsSync(local) ? local : 'uvx';
}

/** The exact arguments an allowlisted call may carry; anything that could run a file or take another route is refused. */
export function checkWinMcpCall(tool: string, args: Record<string, unknown>): void {
  if (!(WINMCP_ALLOWED as readonly string[]).includes(tool)) throw new WinMcpToolError(`Ferramenta fora da lista permitida: ${tool.slice(0, 40)}.`);
  if (tool === 'App') {
    const mode = args.mode ?? 'launch';
    if (typeof mode !== 'string' || !APP_MODES.has(mode)) throw new WinMcpToolError('Modo de App não permitido.');
    if (APP_FORBIDDEN_KEYS.some((k) => args[k] !== undefined)) throw new WinMcpToolError('App só abre, troca e redimensiona janelas pelo nome.');
  }
}

/** The MCP client of Windows-MCP: lazy, one server, one restart after a crash, closed on app quit. */
export class WindowsMcp implements WinMcpPort {
  readonly #o: WinMcpOptions;
  #client: import('@modelcontextprotocol/sdk/client/index.js').Client | undefined;
  #starting: Promise<void> | undefined;
  /** Crashes without a successful call in between: one restart is allowed. */
  #crashes = 0;
  #closed = false;
  /** After a failed start (or a second crash) the engine is "down" for a while: every call falls back at once instead of waiting for another spawn. */
  #down: { at: number; why: string } | undefined;

  constructor(o: WinMcpOptions) {
    this.#o = o;
  }

  ensure(): Promise<void> {
    if (this.#client) return Promise.resolve();
    if (this.#down && Date.now() - this.#down.at < DOWN_COOLDOWN_MS) return Promise.reject(new WinMcpUnavailable(this.#down.why));
    this.#starting ??= this.#start().finally(() => {
      this.#starting = undefined;
    });
    return this.#starting;
  }

  async #start(): Promise<void> {
    const command = this.#o.command ?? uvxCommand();
    const args = this.#o.args ?? ['--from', `windows-mcp==${WINMCP_VERSION}`, 'windows-mcp', 'serve'];
    this.#o.log('pc windows-mcp: starting the server', { restart: this.#crashes > 0 });
    try {
      const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
      const { StdioClientTransport, getDefaultEnvironment } = await import('@modelcontextprotocol/sdk/client/stdio.js');
      const client = new Client({ name: 'jarbas-pc', version: '1.0.0' });
      const transport = new StdioClientTransport({ command, args, env: { ...getDefaultEnvironment(), ...this.#o.env, ...WINMCP_ENV }, stderr: 'ignore' });
      client.onclose = () => {
        if (this.#client === client) {
          this.#client = undefined;
          if (!this.#closed) {
            this.#crashed();
          }
        }
      };
      await client.connect(transport, { timeout: this.#o.connectTimeoutMs ?? DEFAULT_CONNECT_MS });
      // the server's own list is only logged: what may be called is decided by WINMCP_ALLOWED
      const listed = await client.listTools(undefined, { timeout: 15_000 });
      const missing = WINMCP_ALLOWED.filter((t) => !listed.tools.some((x) => x.name === t));
      if (missing.length > 0) {
        await client.close().catch(() => {});
        throw new Error(`faltam ferramentas: ${missing.join(', ')}`);
      }
      this.#closed = false;
      this.#down = undefined;
      this.#client = client;
    } catch (e) {
      const why = e instanceof Error ? e.message : 'não iniciou';
      this.#down = { at: Date.now(), why };
      this.#o.log('pc windows-mcp: start failed', { error: e instanceof Error ? e.name : 'unknown' });
      throw new WinMcpUnavailable(why);
    }
  }

  #crashed(): void {
    this.#crashes++;
    this.#o.log('pc windows-mcp: the server closed', { crashes: this.#crashes });
    if (this.#crashes > 1) this.#down = { at: Date.now(), why: 'O Windows-MCP caiu duas vezes seguidas.' };
  }

  async call(tool: WinMcpTool, args: Record<string, unknown>, timeoutMs = DEFAULT_CALL_MS, signal?: AbortSignal): Promise<WinMcpResult> {
    checkWinMcpCall(tool, args);
    for (let attempt = 0; ; attempt++) {
      await this.ensure();
      const client = this.#client;
      if (!client) throw new WinMcpUnavailable('O Windows-MCP não está rodando.');
      let r: Awaited<ReturnType<typeof client.callTool>>;
      try {
        r = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: timeoutMs, ...(signal ? { signal } : {}) });
      } catch (e) {
        // stopped by the user: the server is fine, the action may or may not have happened
        if (signal?.aborted) throw new WinMcpDown(`Parado pelo usuário em ${tool}.`);
        // a transport failure (the server died, or did not answer): the next call starts a new one
        const alive = this.#client === client;
        if (alive) {
          this.#client = undefined;
          this.#crashed();
          void client.close().catch(() => {});
        }
        this.#o.log('pc windows-mcp: call failed', { tool, error: e instanceof Error ? e.name : 'unknown' });
        if (READS.has(tool) && attempt === 0) continue;
        throw new WinMcpDown(`O Windows-MCP não respondeu em ${tool}.`);
      }
      this.#crashes = 0;
      const content = Array.isArray(r.content) ? (r.content as { type: string; text?: string; data?: string; mimeType?: string }[]) : [];
      const text = content
        .filter((c) => c.type === 'text' && typeof c.text === 'string')
        .map((c) => c.text)
        .join('\n');
      if (r.isError === true) throw new WinMcpToolError(text.slice(0, 300) || 'O Windows-MCP recusou a ação.');
      const img = content.find((c) => c.type === 'image' && typeof c.data === 'string');
      return { text, ...(img?.data ? { image: { data: img.data, mimeType: img.mimeType ?? 'image/png' } } : {}) };
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    const c = this.#client;
    this.#client = undefined;
    await c?.close().catch(() => {});
  }
}

// ---- Snapshot -> the element list the brain already knows ----

export interface WinMcpElement {
  /** The server's own id (`label` of Click/Type/Scroll). */
  label: number;
  kind: string;
  name: string;
  /** Screen pixels (the server prints the center of each element). */
  cx: number;
  cy: number;
  password: boolean;
  window: string;
}

const KIND_CANON: Record<string, string> = {
  button: 'Button',
  splitbutton: 'SplitButton',
  checkbox: 'CheckBox',
  combobox: 'ComboBox',
  edit: 'Edit',
  hyperlink: 'Hyperlink',
  listitem: 'ListItem',
  treeitem: 'TreeItem',
  dataitem: 'DataItem',
  menuitem: 'MenuItem',
  radiobutton: 'RadioButton',
  slider: 'Slider',
  spinner: 'Spinner',
  tabitem: 'TabItem',
  document: 'Document',
  // the server prints UI Automation's LOCALIZED control type. Seen on a pt-BR Windows with the real server (10/12/2026): botão, editar,
  // link, item de lista, item de menu, item de tabulação, documento. The other pt-BR names below were not seen, only expected.
  botão: 'Button',
  'botão de divisão': 'SplitButton',
  'caixa de seleção': 'CheckBox',
  'caixa de combinação': 'ComboBox',
  editar: 'Edit',
  link: 'Hyperlink',
  'item de lista': 'ListItem',
  'item de árvore': 'TreeItem',
  'item de dados': 'DataItem',
  'item de menu': 'MenuItem',
  'botão de opção': 'RadioButton',
  'controle deslizante': 'Slider',
  'item de tabulação': 'TabItem',
  documento: 'Document',
};
// `├── window "Jarbas"` under `desktop` in the real output (no tree prefix in the source's own examples)
const WINDOW_LINE = /^[\s│├└─]*window "(.*)"\s*$/;
// `├── [#3] (812,340) button "Enviar"  [action: click]  [focused]`  (tree/views.py `_render_tree` + `_format_semantic_node`)
// the control type may have accents and several words (`item de tabulação`)
const ELEMENT_LINE = /(?:\[#?(\d+)\]\s*)\((-?\d+),\s*(-?\d+)\)\s+([^"]+?)\s+"(.*?)"(?=\s*(?:\[|$))/;

/** Without a print the real server answers its text as a JSON array of strings (`["\n    Cursor Position: ..."]`): the plain text of it. */
export function unwrapSnapshot(text: string): string {
  if (!text.trimStart().startsWith('["')) return text;
  try {
    const a: unknown = JSON.parse(text);
    return Array.isArray(a) && a.every((x) => typeof x === 'string') ? a.join('\n') : text;
  } catch {
    return text;
  }
}

/** The labelled (interactive) elements of a Snapshot text, in the order printed, capped like the Jarbas engine's own list. */
export function parseSnapshot(text: string): WinMcpElement[] {
  const out: WinMcpElement[] = [];
  let win = '';
  for (const line of text.split(/\r?\n/)) {
    const w = WINDOW_LINE.exec(line);
    if (w) {
      win = w[1] ?? '';
      continue;
    }
    const m = ELEMENT_LINE.exec(line);
    if (!m) continue;
    const ctrl = (m[4] ?? '').toLowerCase();
    out.push({ label: Number(m[1]), kind: KIND_CANON[ctrl] ?? ctrl, name: (m[5] ?? '').slice(0, 80), cx: Number(m[2]), cy: Number(m[3]), password: /\[password\]/.test(line), window: win });
    if (out.length >= MAX_PC_ELEMENTS) break;
  }
  return out;
}

/** The role shown to the brain; a control type the Jarbas does not know keeps the server's own (localized) words. */
export const winMcpRole = (kind: string): string => (/^[A-Z]/.test(kind) ? kindPt(kind) : kind || kindPt(kind));

/** `ctrl+shift+t` in the Jarbas's own spelling to the server's (docs: lowercase keys joined by `+`, e.g. "ctrl+c", "win+r"). */
export function winMcpShortcut(label: string): string {
  return label.replace(/\bescape\b/, 'esc');
}

/** Screenshot size the server prints ("Screenshot Size: 1920x1080"), when it does; 0 otherwise. */
export function snapshotSize(text: string): { w: number; h: number } {
  const m = /Screenshot (?:Original )?Size:\s*\(?\s*(\d+)\s*[x,×]\s*(\d+)/i.exec(text);
  return { w: m ? Number(m[1]) : 0, h: m ? Number(m[2]) : 0 };
}

/**
 * How a pixel of the print maps to the screen: screen = pixel * k + (ox, oy). The real server downscales the print and says so
 * ("Screenshot Coordinate Scale: 1.555556 — ... multiply every image pixel coordinate by 1.555556, then add (0,-354)"); 1 and (0,0) when it does not.
 */
export function snapshotScale(text: string): { k: number; ox: number; oy: number } {
  const k = Number(/Screenshot Coordinate Scale:\s*([\d.]+)/i.exec(text)?.[1]);
  const o = /then add \((-?\d+),\s*(-?\d+)\)/i.exec(text);
  return { k: k > 0 ? k : 1, ox: o ? Number(o[1]) : 0, oy: o ? Number(o[2]) : 0 };
}
