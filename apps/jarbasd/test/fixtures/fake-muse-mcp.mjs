// FAKE `muse-assistant mcp`: a minimal MCP stdio server. Behaviour comes from arguments (the bridge strips the env).
//   --fake-log=FILE  one JSON line per start (argv, env names, pid) and per tools/call
//   --variant=NAME   see below
import fs from 'node:fs';
import readline from 'node:readline';

const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const log = arg('fake-log');
const variant = arg('variant') ?? 'prompt';
const record = (entry) => log && fs.appendFileSync(log, `${JSON.stringify(entry)}\n`);

record({ start: true, argv: process.argv.slice(2), env: Object.keys(process.env), pid: process.pid });
process.stderr.write('STDERR-SECRET-5b1e C:\\Users\\someone\\muse\n');
if (variant === 'crash') process.exit(1);

const string = { type: 'string' };
const schemas = {
  prompt: { type: 'object', properties: { prompt: string, session: string, newThread: { type: 'boolean' } } },
  message: { type: 'object', properties: { message: string, session: string }, required: ['message'] },
  required: { type: 'object', properties: { input: string, sessionId: string }, required: ['input'] },
  unusable: { type: 'object', properties: { payload: { type: 'object' } }, required: ['payload'] },
  extra: { type: 'object', properties: { message: string, mode: { type: 'string', enum: ['a'] } }, required: ['message', 'mode'] },
};

const text = (t, extra = {}) => ({ content: [{ type: 'text', text: t }], ...extra });

function status() {
  if (variant === 'logged-out' || variant === 'error-logged-out') return text(JSON.stringify({ loggedIn: false }));
  if (variant === 'status-words') return text('you are logged in, probably');
  return text(JSON.stringify({ authenticated: true }));
}

function chat(args) {
  const said = args.prompt ?? args.message ?? args.input;
  switch (variant) {
    case 'error':
    case 'error-logged-out':
      return text(`boom STDERR-SECRET-5b1e ${said}`, { isError: true });
    case 'rpc-error':
      return undefined;
    case 'empty':
      return text('  \n ');
    case 'big':
      return text('x'.repeat(20_000));
    case 'dirty':
      return { content: [{ type: 'text', text: '\u001b[31mred\u001b[0m\u202e one' }, { type: 'image', data: 'AA==', mimeType: 'image/png' }, { type: 'text', text: 'two' }] };
    case 'thread':
      return text('ok', { structuredContent: { sessionId: 'th-99' } });
    default:
      return text(`echo: ${said}`);
  }
}

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake-muse', version: '0' } } });
  } else if (method === 'tools/list') {
    const tools = [{ name: 'muse_status', inputSchema: { type: 'object' } }];
    if (variant !== 'no-tool') tools.push({ name: 'muse_chat', inputSchema: schemas[variant] ?? schemas.prompt });
    send({ id, result: { tools } });
  } else if (method === 'tools/call') {
    record({ call: params.name, arguments: params.arguments ?? {} });
    if (params.name === 'muse_status') return send({ id, result: status() });
    if (variant === 'hang') return;
    const result = chat(params.arguments);
    if (result) send({ id, result });
    else send({ id, error: { code: -32000, message: 'STDERR-SECRET-5b1e' } });
  }
});
