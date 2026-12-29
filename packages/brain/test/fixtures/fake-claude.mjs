// Fake `claude -p --input-format stream-json --output-format stream-json` for the provider tests.
// Shapes mirror the real CLI 2.1.287 (probed with an isolated CLAUDE_CONFIG_DIR):
// - `control_request` initialize / mcp_status are answered before any user turn;
// - `system/init` is only emitted once the first user message arrives.
// Env: FAKE_SCENARIO, FAKE_ARGV_OUT (argv dump), FAKE_STDIN_OUT (every stdin line appended),
// FAKE_MCP (mcp_status servers JSON), FAKE_TOOLS / FAKE_INIT_MCP (init fields JSON), FAKE_PERM.
import fs from 'node:fs';
import readline from 'node:readline';

const scenario = process.env.FAKE_SCENARIO ?? 'normal';
if (process.env.FAKE_ARGV_OUT) {
  fs.writeFileSync(
    process.env.FAKE_ARGV_OUT,
    JSON.stringify({
      argv: process.argv.slice(2),
      cwd: process.cwd(),
      envKeys: Object.keys(process.env),
      mcpToolTimeout: process.env.MCP_TOOL_TIMEOUT,
      mcpTimeout: process.env.MCP_TIMEOUT,
    }),
  );
}
const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const JARBAS = [{ name: 'jarbas', status: 'connected', source: 'dynamic' }];
const mcpStatus = process.env.FAKE_MCP ? JSON.parse(process.env.FAKE_MCP) : JARBAS.map((s) => ({ ...s, status: 'pending' }));
const initTools = process.env.FAKE_TOOLS ? JSON.parse(process.env.FAKE_TOOLS) : ['mcp__jarbas__list_sessions'];
const initMcp = process.env.FAKE_INIT_MCP ? JSON.parse(process.env.FAKE_INIT_MCP) : JARBAS;
const perm = process.env.FAKE_PERM ?? 'default';
const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (scenario === 'hang') {
  // ignore stdin EOF and SIGTERM: only a tree kill gets rid of us
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
}

let first = true;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (process.env.FAKE_STDIN_OUT) fs.appendFileSync(process.env.FAKE_STDIN_OUT, `${line}\n`);
  const msg = JSON.parse(line);
  if (msg.type === 'control_request') {
    if (scenario === 'nocontrol') return;
    const sub = msg.request.subtype;
    const response =
      sub === 'initialize'
        ? { commands: [], current_permission_mode: perm, account: { tokenSource: 'none' } }
        : sub === 'mcp_status'
          ? { mcpServers: mcpStatus }
          : undefined;
    out({
      type: 'control_response',
      response: response
        ? { subtype: 'success', request_id: msg.request_id, response }
        : { subtype: 'error', request_id: msg.request_id, error: `Unsupported control request subtype: ${sub}` },
    });
    return;
  }
  const text = msg.message.content[0].text;
  if (scenario === 'noinit') return; // swallows the turn: no init, no output
  if (scenario === 'early') {
    out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'antes do init' }] } });
    return;
  }
  if (first) {
    first = false;
    out({ type: 'system', subtype: 'init', session_id: SESSION, tools: initTools, mcp_servers: initMcp, permissionMode: perm, model: 'fake' });
  }
  if (scenario === 'exit') process.exit(3);
  if (scenario === 'error') {
    out({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      result: 'falhou com sk-ant-api03-SECRETSECRETSECRET',
      session_id: SESSION,
    });
    return;
  }
  if (scenario === 'auth') {
    out({
      type: 'assistant',
      message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'Not logged in · Please run /login' }] },
      error: 'authentication_failed',
      is_api_error_message: true,
      session_id: SESSION,
    });
    out({ type: 'result', subtype: 'success', is_error: true, terminal_reason: 'api_error', result: 'Not logged in · Please run /login' });
    return;
  }
  if (scenario === 'bigline') {
    process.stdout.write(`{"type":"assistant","pad":"${'x'.repeat(5 * 1024 * 1024)}"}\r\n`);
  }
  out({ type: 'stream_event', event: { whatever: true } }); // unknown type
  process.stdout.write('not json at all\n');
  out({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        { type: 'text', text: `ok: ${text}` },
        { type: 'tool_use', id: 't1', name: 'mcp__jarbas__list_sessions', input: {} },
        ...(scenario === 'unlisted_tool' ? [{ type: 'tool_use', id: 't2', name: 'mcp__jarbas__approve_everything', input: {} }] : []),
      ],
    },
  });
  out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'pronto' }] } });
  // a result line split across chunks, with CRLF
  const result = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'pronto', session_id: SESSION });
  process.stdout.write(result.slice(0, 20));
  await sleep(30);
  process.stdout.write(`${result.slice(20)}\r\n`);
});
rl.on('close', () => {
  if (scenario !== 'hang') process.exit(0);
});
