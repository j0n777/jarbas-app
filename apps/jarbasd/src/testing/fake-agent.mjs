// TEST ONLY (Plan 3S-2): stands in for `claude` under JARBAS_TEST_AGENTS=fake. Appends its argv (never its env) to
// JARBAS_FAKE_AGENT_LOG, prints a prompt, echoes typed lines, and exits on `exit` or stdin EOF.
//
// Plan permissoes (Task 15): a typed line `hook <Tool> <text>` makes it ask the daemon for a permission exactly like Claude
// Code does: it runs the session's real hook script (the command of the `--settings` file it was started with, with the
// PTY's own JARBAS_HOOK_* env) with a PreToolUse payload, and records the answer in `<JARBAS_FAKE_AGENT_LOG>.hooks`
// (one JSON line: tool, decision, reason; never the text). `<Tool>` is Bash (text = the command), WebFetch (text = the
// url), BashUnsandboxed (Bash with dangerouslyDisableSandbox) or any other name (text ignored, empty input). `n` in the
// record counts the `hook` lines, so a test knows which request was answered.
//
// With a file `<JARBAS_FAKE_AGENT_LOG>.demo` (the phone demo video) it does not echo what is typed and says in plain
// Portuguese what it asks and what happened.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const log = process.env.JARBAS_FAKE_AGENT_LOG;
const demo = !!log && fs.existsSync(`${log}.demo`);
if (demo) process.stdin.setRawMode?.(true);
if (log) fs.appendFileSync(log, `${JSON.stringify({ at: Date.now(), argv: process.argv.slice(2) })}\n`);

/** The hook script of this launch: the second quoted word of the PreToolUse command in the `--settings` file. */
function hookScript() {
  const i = process.argv.indexOf('--settings');
  if (i < 0) return undefined;
  try {
    const settings = JSON.parse(fs.readFileSync(process.argv[i + 1], 'utf8'));
    const command = settings.hooks.PreToolUse[0].hooks[0].command;
    return /^"[^"]+"\s+"([^"]+)"$/.exec(command)?.[1];
  } catch {
    return undefined;
  }
}

function askHook(tool, text, n) {
  const script = hookScript();
  if (!script) return;
  const unsandboxed = tool === 'BashUnsandboxed';
  const name = unsandboxed ? 'Bash' : tool;
  const input = name === 'Bash' ? { command: text, ...(unsandboxed ? { dangerouslyDisableSandbox: true } : {}) } : name === 'WebFetch' ? { url: text } : {};
  const payload = JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'fake', tool_name: name, tool_input: input, tool_use_id: `fake-${Date.now()}-${n}` });
  const child = spawn(process.execPath, [script], { env: process.env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.on('close', () => {
    let reply = {};
    try {
      reply = JSON.parse(out).hookSpecificOutput ?? {};
    } catch {
      // an unreadable answer is recorded as such
    }
    const decision = reply.permissionDecision ?? 'none';
    if (log) fs.appendFileSync(`${log}.hooks`, `${JSON.stringify({ at: Date.now(), n, tool: name, decision, reason: reply.permissionDecisionReason ?? '' })}\n`);
    const said = decision === 'allow' ? '✓ Liberado. Rodando o comando… pronto.' : '✗ Recusado. Não rodei nada.';
    process.stdout.write(demo ? `${said}\r\n` : `hook:${decision}\r\n`);
  });
  child.stdin.end(payload);
}

process.stdout.write(demo ? 'Agente de demonstração pronto.\r\n' : 'fake claude pronto>');
let buf = '';
let hooks = 0;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.search(/\r|\n/)) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line === 'exit') process.exit(0);
    const m = /^hook (\S+)(?: (.*))?$/.exec(line);
    if (m) {
      if (demo) process.stdout.write(`\r\n● Posso rodar este comando?\r\n  ${m[2] ?? ''}\r\n`);
      askHook(m[1], m[2] ?? '', ++hooks);
      continue;
    }
    if (line) process.stdout.write(`eco:${line}\r\n`);
  }
});
process.stdin.on('end', () => process.exit(0));
setInterval(() => {}, 1000);
