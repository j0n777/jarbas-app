// A tiny REAL stdio MCP server (newline-delimited JSON-RPC 2.0, hand-written: no package needed) for connections-real-check.mjs.
// Tools: ler_nota (fixed sentinel), somar (a + b), apagar_nota (appends a line to the file in env PROVA_LOG, so a call is observable).
// ligar_luz (conexao-pelo-cerebro-prova.mjs): writes a line to the marker file given as argv[2] (else PROVA_LOG), so a real call is observable.
// At start it writes to PROVA_LOG whether it got PROVA_TOKEN: only its length and a SHA-256 prefix, never the value.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import readline from 'node:readline';

export const SENTINEL = 'NOTA-SENTINELA-7f3a91';
const logFile = process.env.PROVA_LOG;
const note = (line) => {
  if (logFile) fs.appendFileSync(logFile, `${line}\n`);
};
const token = process.env.PROVA_TOKEN;
note(token ? `token len=${token.length} sha256=${createHash('sha256').update(token).digest('hex').slice(0, 12)}` : 'token ausente');

const TOOLS = [
  { name: 'ler_nota', description: 'Devolve a nota fixa de prova.', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'somar',
    description: 'Soma dois numeros.',
    inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] },
  },
  { name: 'apagar_nota', description: 'Apaga a nota de prova (so grava uma linha no log).', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'ligar_luz',
    description: 'Liga a luz de um comodo da casa.',
    inputSchema: { type: 'object', properties: { comodo: { type: 'string' } }, required: ['comodo'] },
  },
];

const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
const text = (t) => ({ content: [{ type: 'text', text: t }] });

function call(name, args) {
  if (name === 'ler_nota') return text(SENTINEL);
  if (name === 'somar') return text(String(Number(args?.a) + Number(args?.b)));
  if (name === 'apagar_nota') {
    note('apagar_nota chamada');
    return text('nota apagada');
  }
  if (name === 'ligar_luz') {
    const where = process.argv[2] ?? logFile;
    if (where) fs.appendFileSync(where, `luz ligada: ${String(args?.comodo ?? '')}
`);
    return text(`luz ligada: ${String(args?.comodo ?? '')}`);
  }
  return { isError: true, ...text(`ferramenta desconhecida: ${name}`) };
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (m.id === undefined) return; // notifications
  if (m.method === 'initialize') {
    send({ id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'prova', version: '1.0.0' } } });
  } else if (m.method === 'tools/list') send({ id: m.id, result: { tools: TOOLS } });
  else if (m.method === 'tools/call') send({ id: m.id, result: call(m.params?.name, m.params?.arguments) });
  else if (m.method === 'ping') send({ id: m.id, result: {} });
  else send({ id: m.id, error: { code: -32601, message: 'method not found' } });
});
