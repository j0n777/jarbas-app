// A tiny stdio MCP server standing in for CursorTouch/Windows-MCP in tests (the real one is never run). It lists the
// tools the real one has, including the dangerous ones the Jarbas must never call, and appends every start and every
// call to FAKE_LOG (JSON lines) so a test can see what reached it. FAKE_CRASH_TOOL + FAKE_CRASH_FLAG: the first call of
// that tool kills the process without an answer.
import fs from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const log = (o) => fs.appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(o)}\n`);
log({ spawn: true, telemetry: process.env.ANONYMIZED_TELEMETRY ?? null, posthog: process.env.POSTHOG_API_KEY ?? null });

const NAMES = process.env.FAKE_MISSING ? ['Snapshot'] : ['Snapshot', 'Screenshot', 'Click', 'Type', 'Scroll', 'Shortcut', 'App', 'Move', 'PowerShell', 'FileSystem', 'Registry', 'Process', 'Clipboard', 'Scrape', 'Notification'];
const SNAPSHOT = `Cursor Position: (10, 10)
Screenshot Size: 1920x1080
Focused Window:
Name   Depth  Status  Width  Height  Handle
Bloco  0      Normal  800    600     5
UI Tree:
window "Bloco de Notas"
├── [#1] (100,200) button "Salvar"  [action: click]
├── [#2] (300,400) edit "Texto"  [action: fill]  [focused]
├── (320,420) text "so um texto"
└── [#3] (500,600) edit "Senha"  [action: fill]  [password]`;

const server = new Server({ name: 'fake-windows-mcp', version: '0.9.1' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: NAMES.map((name) => ({ name, description: name, inputSchema: { type: 'object' } })) }));
server.setRequestHandler(CallToolRequestSchema, (req) => {
  const { name, arguments: args } = req.params;
  log({ call: name, args: args ?? {} });
  if (process.env.FAKE_CRASH_TOOL === name && !fs.existsSync(process.env.FAKE_CRASH_FLAG)) {
    fs.writeFileSync(process.env.FAKE_CRASH_FLAG, '1');
    process.exit(1);
  }
  if (name === 'Snapshot' || name === 'Screenshot') {
    const content = [{ type: 'text', text: name === 'Snapshot' ? SNAPSHOT : 'Screenshot only' }];
    if (name === 'Screenshot' || args?.use_vision) content.push({ type: 'image', data: 'UE5H', mimeType: 'image/png' });
    return { content };
  }
  if (name === 'Click' && args?.loc?.[0] === -1) return { content: [{ type: 'text', text: 'boom' }], isError: true };
  return { content: [{ type: 'text', text: `${name} ok` }] };
});
await server.connect(new StdioServerTransport());
