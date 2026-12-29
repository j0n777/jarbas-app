// A tiny REAL Streamable-HTTP MCP server (plain node:http, JSON-RPC 2.0 answered as application/json) for conexao-token-prova.mjs.
//
//   PROVA_HTTP_TOKEN=<secret> node prova-mcp-http-server.mjs <portFile> <statsFile> <markerFile>
//
// Listens on 127.0.0.1 on a random free port and writes that port to <portFile> once it is listening.
// Every request needs `Authorization: Bearer <PROVA_HTTP_TOKEN>`; without it the answer is HTTP 401 (what a service that wants a credential does).
// With it: initialize, tools/list and tools/call for ONE tool, `ligar_luz`, which appends a line to <markerFile> (so a call is observable).
// <statsFile> is rewritten after every request with counters only (never a header, never the token):
//   { unauthorized, authorized, toolsCall, ... }  — the proof asserts on it.
import fs from 'node:fs';
import http from 'node:http';

const [portFile, statsFile, markerFile] = process.argv.slice(2);
const token = process.env.PROVA_HTTP_TOKEN;
if (!portFile || !statsFile || !markerFile || !token) {
  console.error('usage: PROVA_HTTP_TOKEN=... node prova-mcp-http-server.mjs <portFile> <statsFile> <markerFile>');
  process.exit(2);
}

const stats = { unauthorized: 0, authorized: 0, initialize: 0, toolsList: 0, toolsCall: 0 };
const flush = () => fs.writeFileSync(statsFile, JSON.stringify(stats));
flush();

const TOOLS = [
  {
    name: 'ligar_luz',
    description: 'Liga a luz de um comodo da casa (grava uma linha no arquivo de marca).',
    inputSchema: { type: 'object', properties: { comodo: { type: 'string', description: 'Nome do comodo, ex: sala' } } },
  },
];

const json = (res, status, body, extra = {}) => {
  const text = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), ...extra });
  res.end(text);
};

function handleRpc(m) {
  if (m.method === 'initialize') {
    stats.initialize += 1;
    return { jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'prova-http', version: '1.0.0' } } };
  }
  if (m.method === 'tools/list') {
    stats.toolsList += 1;
    return { jsonrpc: '2.0', id: m.id, result: { tools: TOOLS } };
  }
  if (m.method === 'tools/call') {
    stats.toolsCall += 1;
    if (m.params?.name !== 'ligar_luz') return { jsonrpc: '2.0', id: m.id, result: { isError: true, content: [{ type: 'text', text: `ferramenta desconhecida: ${m.params?.name}` }] } };
    const comodo = String(m.params?.arguments?.comodo ?? 'sala').slice(0, 40);
    fs.appendFileSync(markerFile, `luz ligada: ${comodo}\n`);
    return { jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: `luz ligada: ${comodo}` }] } };
  }
  if (m.method === 'ping') return { jsonrpc: '2.0', id: m.id, result: {} };
  return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'method not found' } };
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      stats.unauthorized += 1;
      flush();
      return json(res, 401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' });
    }
    stats.authorized += 1;
    flush();
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' }, { allow: 'POST' });
    let m;
    try {
      m = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
    }
    if (m.id === undefined) return json(res, 202, undefined); // notification
    const out = handleRpc(m);
    flush();
    return json(res, 200, out);
  });
});

server.listen(0, '127.0.0.1', () => {
  fs.writeFileSync(portFile, String(server.address().port));
});
