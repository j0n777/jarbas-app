import path from 'node:path';
import type { BrainConnectionPort, BrainConnectionSpec, BrainScreenPort, ConnectionOutcome, ConnectionPreflight } from '@jarbas/brain';
import type { AuditActor } from '@jarbas/core';
import type { McpServerInputIn, ServerMessage } from '@jarbas/protocol';
import { McpError, type ExternalMcp } from './mcp-external';

/*
 * What the brain may do with the user's connections (MCP servers) and with Jarbas's own screens.
 *
 * - `preflight` runs the SAME validation and normalization the Conexões dialog's add uses (ExternalMcp.prepareNew): nothing here is a
 *   second validator. It never stores anything.
 * - `connect` is only called after the user CLICKED the card. It adds the connection (disabled, as the dialog does), tests it and, only
 *   if the server answered, turns it on. On any failure it stays off. No secret, header or environment variable goes through here: a
 *   server that wants a credential is left registered (off) and the Conexões dialog is opened on it, for the user to type it.
 * - The audit has who, what and the host or the program name only: never the address with its query, never an argument.
 */
export interface BrainConnectionsOptions {
  external: Pick<ExternalMcp, 'prepareNew' | 'sameAs' | 'view' | 'add' | 'update' | 'test' | 'launch'>;
  /** The brain restarts on the new set of connections on the user's next text (BrainHost.connectionsChanged). */
  changed?(): Promise<void>;
  screens: BrainScreenPort;
  audit(actor: AuditActor, action: string, detail: Record<string, unknown>): void;
  log(msg: string, extra?: Record<string, unknown>): void;
}

/** The header the Conexões dialog offers for a credential when a server answered 401/403 (its value is typed by the user, write-only). */
const AUTH_HEADER = 'Authorization';
const INVALID_INPUT = 'os dados da conexão não são válidos (o nome usa minúsculas e hífen; informe um endereço http(s) ou um programa)';

/** The server answered "who are you?" instead of the tool list: the SDK's error carries the HTTP status or an Unauthorized name. */
function looksLikeAuth(err: unknown): boolean {
  const cause = err instanceof Error ? err.cause : undefined;
  if (typeof cause !== 'object' || cause === null) return false;
  const code = (cause as { code?: unknown }).code;
  if (code === 401 || code === 403) return true;
  return cause instanceof Error && (/unauthorized/i.test(cause.name) || /\b(401|403)\b|unauthorized|forbidden/i.test(cause.message));
}

/** Who the connection reaches, for the audit: the host of an address (no path, no query) or the program's file name (no folder, no argument). */
function target(transport: 'stdio' | 'http', url: string | undefined, command: string | undefined): Record<string, string> {
  if (transport === 'http') {
    try {
      return { host: new URL(url ?? '').hostname };
    } catch {
      return {};
    }
  }
  return command ? { program: path.basename(command) } : {};
}

export function createBrainConnectionPort(o: BrainConnectionsOptions): BrainConnectionPort {
  const ext = o.external;
  const rawOf = (s: { nome: string; transport: 'stdio' | 'http'; url?: string | undefined; comando?: string | undefined; args: string[] }): McpServerInputIn =>
    s.transport === 'http'
      ? { name: s.nome, transport: 'http', url: s.url ?? '', args: [], envNames: [] }
      : { name: s.nome, transport: 'stdio', command: s.comando ?? '', args: s.args, envNames: [] };
  return {
    preflight: async (spec: BrainConnectionSpec): Promise<ConnectionPreflight> => {
      const taken = ext.view(spec.nome);
      if (taken) return { kind: 'exists', nome: taken.id, estado: taken.state, porEndereco: false };
      try {
        const { normalized: n } = await ext.prepareNew(rawOf({ nome: spec.nome, transport: spec.url !== undefined ? 'http' : 'stdio', url: spec.url, comando: spec.comando, args: spec.args }));
        const same = ext.sameAs(n);
        if (same) return { kind: 'exists', nome: same.id, estado: same.state, porEndereco: true };
        return { kind: 'ok', transport: n.transport, ...(n.url !== undefined ? { url: n.url } : {}), ...(n.command !== undefined ? { comando: n.command } : {}), args: n.args };
      } catch (err) {
        return { kind: 'invalid', reason: err instanceof McpError ? err.message : INVALID_INPUT };
      }
    },
    connect: async (spec): Promise<ConnectionOutcome> => {
      const id = spec.nome;
      const where = target(spec.transport, spec.url, spec.comando);
      const done = (outcome: string, extra: Record<string, unknown> = {}) => o.audit('brain', 'brain_connect', { server: id, transport: spec.transport, ...where, outcome, ...extra });
      try {
        await ext.add(rawOf(spec), 'brain');
      } catch (err) {
        done('add_failed');
        return { ok: false, reason: err instanceof McpError ? err.message : INVALID_INPUT };
      }
      let names: string[];
      let truncated: boolean;
      try {
        const t = await ext.test(id);
        names = t.tools.map((x) => x.name);
        truncated = t.truncated;
      } catch (err) {
        if (looksLikeAuth(err)) {
          done('needs_secret');
          // the dialog needs a field to type the credential into: the header NAME is the daemon's choice (never the model's), the value is the user's
          if (spec.transport === 'http') await ext.update(id, { envNames: [AUTH_HEADER] }, 'brain').catch(() => undefined);
          const shown = o.screens.open('connections', id);
          if (!shown.ok) o.log('could not open the Conexões screen for a connection that needs a secret');
          return { ok: false, nome: id, needsSecret: true, reason: 'o servidor pediu uma credencial (token) para responder' };
        }
        done('test_failed');
        return { ok: false, nome: id, reason: `${err instanceof McpError ? err.message : 'a conexão não respondeu'}; ela ficou cadastrada e desativada` };
      }
      try {
        await ext.update(id, { enabled: true }, 'brain');
        await o.changed?.();
      } catch (err) {
        done('enable_failed');
        return { ok: false, nome: id, reason: `${err instanceof McpError ? err.message : 'não foi possível ativar'}; ela ficou cadastrada e desativada` };
      }
      done('connected', { tools: names.length });
      return { ok: true, nome: id, tools: names, truncated };
    },
  };
}

export interface BrainScreensOptions {
  external: Pick<ExternalMcp, 'view'>;
  /** `open_screen` is a control-only push (isControlOnlyPush); the desktop's main process hands it to the windows that host the dialogs. */
  broadcast(msg: ServerMessage): void;
  audit(actor: AuditActor, action: string, detail: Record<string, unknown>): void;
}

export function createBrainScreenPort(o: BrainScreensOptions): BrainScreenPort {
  return {
    open: (tela, conexao) => {
      if (conexao !== undefined) {
        if (tela !== 'connections') return { ok: false, reason: 'conexao só vale com a tela connections' };
        if (!o.external.view(conexao)) return { ok: false, reason: 'não existe conexão com esse nome' };
      }
      o.broadcast({ type: 'open_screen', screen: tela, ...(conexao !== undefined ? { connectionId: conexao } : {}) });
      o.audit('brain', 'brain_open_screen', { screen: tela, ...(conexao !== undefined ? { connection: conexao } : {}) });
      return { ok: true };
    },
  };
}
