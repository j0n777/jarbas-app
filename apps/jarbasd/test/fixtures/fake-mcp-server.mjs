// A tiny stdio MCP server for tests: two real tools (plus one with an invalid name), and the tool result says whether
// FAKE_TOKEN reached its environment.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const server = new Server({ name: 'fake', version: '1.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: [
    { name: 'list_items', description: 'Lists\u0007 the   items.\nSecond line', inputSchema: { type: 'object' } },
    { name: 'delete_item', description: 'Deletes one item', inputSchema: { type: 'object' } },
    { name: 'bad name!', description: 'never shown', inputSchema: { type: 'object' } },
  ],
}));
server.setRequestHandler(CallToolRequestSchema, (req) => ({
  content: [{ type: 'text', text: `${req.params.name}:${process.env.FAKE_TOKEN ? 'token' : 'no-token'}` }],
}));
await server.connect(new StdioServerTransport());
