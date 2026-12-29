// TEST FIXTURE (local-model e2e only): answers like llama-server for the few routes Jarbas uses, and nothing else.
// The e2e packs this script into a "runtime" zip; the desktop launches it INSTEAD of llama-server.exe (JARBAS_TEST_LOCAL_MODEL=fake),
// run by the Electron binary as Node, with llama-server's own arguments (-m, -a, -c, -np, -ngl, --jinja, --reasoning, --host, --port).
// It writes two files into its working directory (the runtime folder) so the e2e can see what happened: the pid and the arguments.
import fs from 'node:fs';
import http from 'node:http';

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const host = arg('--host') ?? '127.0.0.1';
const port = Number(arg('--port'));
const ctx = Number(arg('-c') ?? 4096);
const alias = arg('-a') ?? 'unnamed';
const startedAt = Date.now();
/** Like a real server loading a model: /health answers 503 for the first moments. */
const LOADING_MS = 1200;
let health = 0;

fs.writeFileSync('fake-llama-server.args.json', JSON.stringify(args));
fs.writeFileSync('fake-llama-server.pid', String(process.pid));
process.stderr.write(`fake llama-server: loading ${alias}\n`);

const json = (res, code, body) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    if (req.method === 'GET' && req.url === '/health') {
      health++;
      return Date.now() - startedAt < LOADING_MS ? json(res, 503, { error: { message: 'Loading model' } }) : json(res, 200, { status: 'ok' });
    }
    if (req.method === 'GET' && req.url === '/props') return json(res, 200, { default_generation_settings: { n_ctx: ctx } });
    if (req.method === 'GET' && req.url === '/v1/models') return json(res, 200, { data: [{ id: alias }] });
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      fs.appendFileSync('fake-llama-server.requests.jsonl', `${JSON.stringify({ model: body.model, tools: (body.tools ?? []).map((t) => t.function?.name), messages: body.messages?.length })}\n`);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta = (d) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: d }] })}\n\n`);
      delta({ content: 'resposta do modelo local falso' });
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 5 } })}\n\n`);
      return res.end('data: [DONE]\n\n');
    }
    res.writeHead(404).end();
  });
});
server.on('error', (e) => {
  process.stderr.write(`couldn't bind HTTP server socket, hostname: ${host}, port: ${port} (${e.code})\n`);
  process.exit(1);
});
server.listen(port, host);
process.on('SIGTERM', () => process.exit(0));
