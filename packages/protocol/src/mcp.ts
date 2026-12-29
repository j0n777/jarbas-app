import { z } from 'zod';

/**
 * User-registered MCP servers ("Conexões"). The brain may use their tools; every call to a tool the user did not mark
 * "sempre permitir" becomes a confirmation card. Secret VALUES never appear in any of these shapes on the way out: a view
 * only says whether each secret is defined.
 */

/** Servers listed at once (the brain's tool list and prompt stay small). */
export const MCP_MAX_SERVERS = 12;
export const MCP_MAX_ARGS = 32;
export const MCP_ARG_MAX = 1000;
export const MCP_MAX_ENV = 16;
export const MCP_MAX_ALLOWED_TOOLS = 200;
export const MCP_SECRET_MAX = 8192;
export const MCP_TOOL_DESCRIPTION_MAX = 300;
export const MCP_TEST_TOOLS_MAX = 200;

/** The server's slug: lowercase words joined by single hyphens (no underscore: `mcp__<key>__<tool>` is split on `__`). */
export const MCP_SLUG_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+){0,3}$/;
/** Slugs the user cannot take. */
export const MCP_RESERVED_SLUGS: ReadonlySet<string> = new Set(['jarbas', 'claude', 'ide', 'plugin', 'navegador']);
/** A tool name as MCP servers publish it. No wildcard: "sempre permitir" is per tool. */
export const MCP_TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,128}$/;
/** An environment variable name (stdio) or an HTTP header name (http). */
export const MCP_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

const slug = z.string().min(1).max(32).regex(MCP_SLUG_RE).refine((s) => !MCP_RESERVED_SLUGS.has(s), { message: 'nome reservado' });
const toolName = z.string().regex(MCP_TOOL_NAME_RE);

export const McpTransport = z.enum(['stdio', 'http']);
export type McpTransport = z.infer<typeof McpTransport>;

/** What the user types to add a connection. `command` is one executable (no shell); `args` is an array, never a line. */
export const McpServerInput = z
  .object({
    name: slug,
    transport: McpTransport,
    command: z.string().min(1).max(1024).optional(),
    args: z.array(z.string().max(MCP_ARG_MAX)).max(MCP_MAX_ARGS).default([]),
    url: z.string().min(1).max(2048).optional(),
    /** Names only: environment variables (stdio) or HTTP headers (http). Their values go through mcp_set_secret. */
    envNames: z.array(z.string().regex(MCP_ENV_NAME_RE)).max(MCP_MAX_ENV).default([]),
  })
  .strict();
export type McpServerInput = z.infer<typeof McpServerInput>;
export type McpServerInputIn = z.input<typeof McpServerInput>;

export const McpServerPatch = z
  .object({
    enabled: z.boolean().optional(),
    allowedTools: z.array(toolName).max(MCP_MAX_ALLOWED_TOOLS).optional(),
    command: McpServerInput.shape.command,
    args: z.array(z.string().max(MCP_ARG_MAX)).max(MCP_MAX_ARGS).optional(),
    url: McpServerInput.shape.url,
    envNames: z.array(z.string().regex(MCP_ENV_NAME_RE)).max(MCP_MAX_ENV).optional(),
  })
  .strict();
export type McpServerPatch = z.infer<typeof McpServerPatch>;

export const McpSecretStatus = z.enum(['definido', 'vazio']);
export type McpSecretStatus = z.infer<typeof McpSecretStatus>;

/** `pronto`: enabled and launchable; `faltam_segredos`: enabled but a secret is still empty (not loaded). */
export const McpServerState = z.enum(['pronto', 'desativado', 'faltam_segredos', 'indisponivel']);
export type McpServerState = z.infer<typeof McpServerState>;

export const McpServerView = z.object({
  id: slug,
  transport: McpTransport,
  command: z.string().optional(),
  args: z.array(z.string()),
  url: z.string().optional(),
  enabled: z.boolean(),
  allowedTools: z.array(z.string()),
  /** name → definido | vazio. Never a value. */
  secrets: z.record(z.string(), McpSecretStatus),
  state: McpServerState,
  createdAt: z.number().int().nonnegative(),
});
export type McpServerView = z.infer<typeof McpServerView>;

export const McpState = z.object({
  /** false: the installed Claude CLI cannot gate external tools (no --permission-prompt-tool); no server is loaded. */
  supported: z.boolean(),
  /** PT-BR, only when `supported` is false. */
  reason: z.string().max(300).optional(),
  servers: z.array(McpServerView).max(MCP_MAX_SERVERS),
});
export type McpState = z.infer<typeof McpState>;

export const McpToolInfo = z.object({ name: z.string().max(128), description: z.string().max(MCP_TOOL_DESCRIPTION_MAX) });
export type McpToolInfo = z.infer<typeof McpToolInfo>;
export const McpTestResult = z.object({ tools: z.array(McpToolInfo).max(MCP_TEST_TOOLS_MAX), truncated: z.boolean() });
export type McpTestResult = z.infer<typeof McpTestResult>;

/** The brain's key of a registered server in its MCP config (and in `mcp__<key>__<tool>`). */
export const mcpServerKey = (id: string): string => `ext-${id}`;

/** What the daemon keeps on disk per server (`<dataDir>/mcp-servers.json`): settings and secret NAMES, never a value. */
export const McpStoredServer = z.object({
  id: slug,
  transport: McpTransport,
  command: z.string().optional(),
  args: z.array(z.string()),
  url: z.string().optional(),
  envNames: z.array(z.string()),
  enabled: z.boolean(),
  allowedTools: z.array(z.string()),
  createdAt: z.number().int().nonnegative(),
});
export type McpStoredServer = z.infer<typeof McpStoredServer>;
