import fs from 'node:fs';
import http from 'node:http';

export interface McpToolResult {
  text: string;
  isError: boolean;
}

/**
 * TEST ONLY: one MCP `tools/call` over HTTP, like Claude Code would do (stateless JSON mode), with the URL and the
 * credential read from the brain's mcp.json exactly like the real brain. Never throws on a non-JSON answer: the text
 * is then "erro HTTP <status>" (isError true).
 */
export function callMcpTool(mcpConfigPath: string, name: string, args: unknown): Promise<McpToolResult> {
  const cfg = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8')) as {
    mcpServers: { jarbas: { url: string; headers: { Authorization: string } } };
  };
  const server = cfg.mcpServers.jarbas;
  const url = new URL(server.url);
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'content-length': String(Buffer.byteLength(body)),
          authorization: server.headers.Authorization,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            const json = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              result?: { content?: { text: string }[]; isError?: boolean };
            };
            const content = json.result?.content;
            if (content === undefined) resolve({ text: `erro HTTP ${res.statusCode}`, isError: true });
            else resolve({ text: content.map((c) => c.text).join(''), isError: json.result?.isError === true });
          } catch {
            resolve({ text: `erro HTTP ${res.statusCode}`, isError: true });
          }
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}
