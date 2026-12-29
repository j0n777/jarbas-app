// TEST ONLY: stands in for whisper-server (v1.9.2 behaviour as read from its README/server.cpp): every route lives under
// `--request-path`; GET <prefix>/health → 200 {"status":"ok"}; POST <prefix>/inference reads a multipart body and answers
// the text `ouvido <n bytes of wav>` (response_format=text). Anything outside the prefix → 404.
// Flags after the script path (before the real argv): `leaky` (also answers 200 on the UNprefixed /health, like a server
// that ignored --request-path), `slow` (inference takes 3 s), `die` (exits 1 at once), `argv-out=<file>` (writes argv as JSON).
import fs from 'node:fs';
import http from 'node:http';

const raw = process.argv.slice(2);
const opts = new Set(raw.filter((a) => ['leaky', 'slow', 'die'].includes(a)));
const out = raw.find((a) => a.startsWith('argv-out='))?.slice('argv-out='.length);
const real = raw.filter((a) => !['leaky', 'slow', 'die'].includes(a) && !a.startsWith('argv-out='));
const at = (flag) => {
  const i = real.indexOf(flag);
  return i >= 0 ? real[i + 1] : undefined;
};
if (out) fs.writeFileSync(out, JSON.stringify(real));
if (opts.has('die')) process.exit(1);
const host = at('--host');
const port = Number(at('--port'));
const prefix = at('--request-path') ?? '';

const server = http.createServer((req, res) => {
  const url = req.url ?? '';
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'GET' && url === `${prefix}/health`) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end('{"status":"ok"}');
  }
  if (opts.has('leaky') && req.method === 'GET' && (url === '/health' || url === '/')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end('{"status":"ok"}');
  }
  if (req.method === 'POST' && url === `${prefix}/inference`) {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const ct = String(req.headers['content-type'] ?? '');
      const text = body.toString('latin1');
      const hasFile = /name="file"/.test(text) && /RIFF/.test(text);
      const fmt = /name="response_format"\r\n\r\n(\w+)/.exec(text)?.[1];
      const reply = () => {
        if (!ct.startsWith('multipart/form-data') || !hasFile) {
          res.writeHead(400);
          return res.end('bad request');
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(` ouvido ${body.length} ${fmt ?? ''}\n`);
      };
      if (opts.has('slow')) setTimeout(reply, 3000);
      else reply();
    });
    return;
  }
  res.writeHead(404);
  res.end('not found');
});
server.listen(port, host);
