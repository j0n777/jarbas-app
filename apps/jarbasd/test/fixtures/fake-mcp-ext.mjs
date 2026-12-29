// A stdio MCP server for the API brain's external-tool tests. argv[2]: a file that gets one line per tool call (the name);
// argv[3] (optional): `--many=N` adds N more read tools. `whoami` answers with FAKE_TOKEN (to prove it reached this child's env).
import fs from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const calls = process.argv[2];
const many = Number(/--many=(\d+)/.exec(process.argv[3] ?? '')?.[1] ?? 0);
const base = ['echo_read', 'write_thing', 'delete_thing', 'whoami', 'pid', 'big_result', 'image_result', 'error_result', 'bad name!'];
const extra = Array.from({ length: many }, (_, i) => `extra_${i}`);
const server = new Server({ name: 'fake-ext', version: '1.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: [
    ...base.map((name) => ({ name, description: `tool ${name}`, inputSchema: { type: 'object', properties: { q: { type: 'string' } } } })),
    ...extra.map((name) => ({ name, description: 'extra', inputSchema: { type: 'object' } })),
    { name: 'huge_schema', description: 'schema too large', inputSchema: { type: 'object', properties: { x: { type: 'string', description: 'y'.repeat(20000) } } } },
  ],
}));
server.setRequestHandler(CallToolRequestSchema, (req) => {
  const { name, arguments: args } = req.params;
  if (calls) fs.appendFileSync(calls, `${name}\n`);
  const text = (t) => ({ content: [{ type: 'text', text: t }] });
  switch (name) {
    case 'whoami':
      return text(`token=${process.env.FAKE_TOKEN ?? 'none'}`);
    case 'pid':
      return text(String(process.pid));
    case 'big_result':
      return text('x'.repeat(70_000));
    case 'image_result':
      return { content: [{ type: 'text', text: 'lista de elementos' }, { type: 'image', data: 'AA==', mimeType: 'image/png' }, { type: 'image', data: 'AA==', mimeType: 'image/png' }] };
    case 'error_result':
      return { content: [{ type: 'text', text: 'falhou feio' }], isError: true };
    default:
      return text(`${name}:${JSON.stringify(args ?? {})}`);
  }
});
await server.connect(new StdioServerTransport());
