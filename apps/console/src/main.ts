import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { getPlatform, killTree, system32 } from '@jarbas/platform';
import type { AutonomyState, BrainRequest, MemoryProposal, SessionInfo, StoredEvent, Task, TaskDetail } from '@jarbas/protocol';
import { BrainSayResult, TERMINAL_STATUSES } from '@jarbas/protocol';
import { attachSession } from './attach';
import { formatAutonomy } from './autonomy-display';
import {
  BoundedBuffer,
  formatBrainMessage,
  formatBrainRequest,
  formatBrainStatus,
  formatMemoryProposal,
  formatPairedClient,
  formatProposalResolved,
  resolveRequestId,
} from './brain-display';
import { ControlClient } from './client';
import { type Command, HELP, parseCommand } from './commands';
import { formatTaskDetail, formatTaskLine } from './task-display';
import { askHint, PendingTracker, type PendingRequest, collectSessionOutput } from './pending';
import { consoleDataDir, voiceStatus } from './voice-status';
import { quote, sanitize, sanitizeBlock } from '@jarbas/client';

const SHUTDOWN_WAIT_MS = 10_000;
const READY_TIMEOUT_MS = 20_000;
const SUMMARY_MAX = 300;
const here = path.dirname(fileURLToPath(import.meta.url));
const daemonEntry = path.resolve(here, '../../jarbasd/src/main.ts');
const repoRoot = path.resolve(here, '../../..');

const say = (s: string) => process.stdout.write(`${s}\n`);
const short = (id: string) => sanitize(id.slice(0, 8));
/** Everything that can be influenced by an agent/model or a project goes through this before it is printed. */
const S = (t: string, max = 200) => sanitize(t, max);

// ---- process-level state, installed before the daemon is spawned ----
let child: ChildProcess | undefined;
let exited: Promise<number | null> | undefined;
let phase: 'starting' | 'repl' | 'closing' = 'starting';
let signalCount = 0;
let quitRequested = false;
let wakeLoop: (() => void) | undefined;
let closeRl: (() => void) | undefined;
let attachAbort: AbortController | undefined;

const childAlive = () => child !== undefined && child.exitCode === null && child.signalCode === null;

async function hardKill(): Promise<void> {
  if (!child?.pid || !childAlive()) return;
  try {
    await killTree(child.pid);
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

function killSync(): void {
  if (!child?.pid || !childAlive()) return;
  if (process.platform === 'win32') {
    let taskkill: string | undefined;
    try {
      taskkill = system32('taskkill.exe'); // never a PATH lookup; untrusted SystemRoot fails closed
    } catch {
      taskkill = undefined;
    }
    if (taskkill) spawnSync(taskkill, ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else child.kill('SIGKILL'); // direct child only, without running any external program
  } else child.kill('SIGKILL');
}

const restoreTty = () => {
  try {
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
  } catch {
    /* stdin already gone */
  }
};

function fatal(what: string, err: unknown): void {
  process.stderr.write(`\nfatal (${what}): ${S(err instanceof Error ? (err.stack ?? err.message) : String(err), 1000)}\n`);
  restoreTty();
  void hardKill().finally(() => process.exit(1));
}

function onSignal(): void {
  signalCount++;
  if (phase === 'starting' || phase === 'closing' || signalCount >= 2) {
    // Not in the REPL yet, already shutting down, or the user insists: hard-kill the tree and leave.
    restoreTty();
    void hardKill().finally(() => process.exit(130));
    return;
  }
  quitRequested = true;
  attachAbort?.abort();
  closeRl?.();
  wakeLoop?.();
}

process.on('uncaughtException', (e) => fatal('uncaughtException', e));
process.on('unhandledRejection', (e) => fatal('unhandledRejection', e));
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, onSignal);
process.on('exit', () => {
  restoreTty();
  killSync(); // last resort: never leave the daemon behind
});

interface Ready {
  port: number;
  controlToken: string;
}

/** Spawn jarbasd and wait for its stdout `ready` line. The line (it carries the token) is never echoed. */
function startDaemon(extraArgs: string[]): Promise<Ready> {
  child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--import', 'tsx', daemonEntry, '--exit-on-stdin-close', ...extraArgs],
    { cwd: repoRoot, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
  );
  const c = child;
  c.stdin?.on('error', () => {});
  exited = new Promise<number | null>((r) => c.once('exit', (code) => r(code)));
  let stderrTail = '';
  c.stderr?.on('data', (d: Buffer) => {
    stderrTail = (stderrTail + d.toString()).slice(-4000);
  });
  return new Promise((resolve, reject) => {
    let buf = '';
    let settled = false;
    const timer = setTimeout(() => {
      fail('timed out waiting for the daemon to become ready');
      void hardKill();
    }, READY_TIMEOUT_MS);
    const fail = (msg: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(msg));
    };
    c.stdout?.on('data', (d: Buffer) => {
      if (settled) return; // after ready: drain only
      buf += d.toString();
      let nl: number;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        let msg: { type?: string; port?: number; controlToken?: string; message?: string; pid?: number };
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.type === 'ready' && typeof msg.port === 'number' && typeof msg.controlToken === 'string') {
          settled = true;
          clearTimeout(timer);
          resolve({ port: msg.port, controlToken: msg.controlToken });
          return;
        }
        if (msg.type === 'already_running') return fail(`already_running:${typeof msg.pid === 'number' ? msg.pid : '?'}`);
        if (msg.type === 'error') return fail(`daemon error: ${msg.message ?? 'unknown'}`);
      }
    });
    c.once('exit', (code) => {
      // Exit code 3 = already_running (the stdout line may race the exit event).
      fail(code === 3 ? 'already_running:?' : `daemon exited (code ${code}) before ready${stderrTail ? `\n${stderrTail.trim()}` : ''}`);
    });
  });
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args[0] === '--') args.shift();
  let ready: Ready;
  try {
    ready = await startDaemon(args);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await hardKill();
    if (msg.startsWith('already_running')) {
      const pid = msg.split(':')[1];
      say(`Another process (pid ${pid}) already controls the daemon, and its control token cannot be recovered (pairing arrives in Plan 3).`);
      say(pid && pid !== '?' ? `Close that console/app, or stop pid ${pid}, then start again.` : 'Close the other console/app, then start again.');
      return 3;
    }
    say(`Failed to start the daemon: ${S(msg, 1000)}`);
    return 1;
  }
  const exitedP = exited as Promise<number | null>;

  let client: ControlClient;
  try {
    client = await ControlClient.connect(ready.port, ready.controlToken);
  } catch (e) {
    say(`Could not connect to the daemon: ${S(e instanceof Error ? e.message : String(e))}`);
    await hardKill();
    return 1;
  }

  let rl: readline.Interface | undefined;
  let attached = false;
  let shuttingDown = false;
  const tracker = new PendingTracker();
  /** Session id -> preset, so Claude asks are pointed at attach (filled from list_sessions and session_update). */
  const presets = new Map<string, string>();

  const notify = (msg: string) => {
    if (attached || shuttingDown) return;
    if (rl) {
      process.stdout.write('\r\u001b[K');
      say(msg);
      rl.prompt(true);
    } else say(msg);
  };
  const pendingLine = (p: PendingRequest) =>
    `[${short(p.sessionId)}] request ${S(p.id, 64)}: ${S(p.tool, 64)} - ${S(p.summary, SUMMARY_MAX)}`;

  // ---- Jarbas (brain) ----
  const brainRequests = new Map<string, BrainRequest>();
  /** Brain text that arrived while attached; printed after detach. */
  const brainBacklog = new BoundedBuffer<string>(50);
  /** The readline may already be closed (EOF); re-prompting then throws. */
  const promptSafe = () => {
    try {
      rl?.prompt(true);
    } catch {
      /* closed */
    }
  };
  const brainNotice = (text: string) => {
    if (attached || shuttingDown) return;
    process.stdout.write(`\r\u001b[K${text}\n`);
    promptSafe();
  };
  const onBrainPush = (m: { type: string } & Record<string, unknown>) => {
    switch (m.type) {
      case 'brain_message': {
        if (m.silent === true || m.streamed === true) return; // streamed: a sentence for the voice; the whole block follows
        const line = formatBrainMessage(m.text as string);
        if (attached) brainBacklog.push(line);
        else brainNotice(line);
        return;
      }
      case 'brain_status': {
        const t = formatBrainStatus(m.status as never, m.detail as string | undefined);
        if (t === undefined) return;
        if (m.status === 'error' && attached) {
          process.stderr.write(`\u0007\r\n${t.slice(0, 300)}\r\n`);
          return;
        }
        return brainNotice(t);
      }
      case 'brain_request': {
        const r = m.request as BrainRequest;
        brainRequests.set(r.id, r);
        if (attached) {
          process.stderr.write(`\u0007\r\nJarbas pede confirmação ${S(r.id, 64)} (veja 'requests' após sair do attach)\r\n`);
          return;
        }
        return brainNotice(formatBrainRequest(r));
      }
      case 'brain_request_resolved':
        brainRequests.delete(m.requestId as string);
        return brainNotice(`Jarbas: pedido ${S(m.requestId as string, 64)} ${m.approved ? 'aprovado' : 'recusado'}${m.by === 'timeout' ? ' (tempo esgotado)' : ''}`);
      default:
    }
  };

  const handleEvent = (e: StoredEvent) => {
    tracker.apply(e);
    const { sessionId, event } = e;
    switch (event.type) {
      case 'status':
        return notify(`[${short(sessionId)}] status: ${event.status}`);
      case 'permission_request': {
        const line = `[${short(sessionId)}] PERMISSION REQUEST ${S(event.request.id, 64)}: ${S(event.request.tool, 64)} - ${S(event.request.summary, SUMMARY_MAX)}`;
        if (attached) {
          // One line on stderr (with bell) so the attached terminal stream stays intact.
          process.stderr.write(`\u0007\r\n${line.slice(0, 200)} (answer in the terminal, or see 'pending' after detaching)\r\n`);
          return;
        }
        return notify(`${line}\n${askHint(presets.get(sessionId), short(sessionId), S(event.request.id, 64))}`);
      }
      case 'error':
        return notify(`[${short(sessionId)}] error: ${S(event.message, SUMMARY_MAX)}`);
      case 'done':
        return notify(`[${short(sessionId)}] done${event.summary ? `: ${S(event.summary, SUMMARY_MAX)}` : ''}`);
      default:
    }
  };

  // Rebuild the pending list from history; live events that arrive meanwhile are applied afterwards.
  let replaying = true;
  const liveBuf: StoredEvent[] = [];
  client.onPush((m) => {
    if (m.type === 'session_update') presets.set(m.session.id, m.session.preset);
    if (m.type === 'memory_proposal') {
      if (attached) process.stderr.write(`\u0007\r\nJarbas propõe memória #${m.proposal.id} (veja 'propostas' após sair do attach)\r\n`);
      else brainNotice(formatMemoryProposal(m.proposal));
      return;
    }
    if (m.type === 'memory_proposal_resolved') return brainNotice(formatProposalResolved(m.id, m.status, m.by));
    if (m.type.startsWith('brain_')) return onBrainPush(m as never);
    if (m.type === 'paired_client') {
      if (attached) process.stderr.write(`\u0007\r\n${formatPairedClient(m.at)}\r\n`);
      else brainNotice(formatPairedClient(m.at));
      return;
    }
    if (m.type !== 'event') return;
    if (replaying) liveBuf.push(m.stored);
    else handleEvent(m.stored);
  });
  let lastReplayed = 0;
  try {
    for (const s of (await client.request({ type: 'list_sessions' })) as SessionInfo[]) presets.set(s.id, s.preset);
  } catch {
    /* hints fall back to approve/deny wording */
  }
  try {
    await collectSessionOutput(
      async (sinceSeq) => (await client.request({ type: 'replay', sinceSeq, limit: 1000 })) as { events: StoredEvent[]; hasMore: boolean },
      '',
      0,
      {
        maxPages: 200,
        onEvent: (e) => {
          lastReplayed = e.seq;
          tracker.apply(e);
        },
      },
    );
  } catch (e) {
    say(`(could not load history: ${S(e instanceof Error ? e.message : String(e))})`);
  }
  replaying = false;
  for (const e of liveBuf) if (e.seq > lastReplayed) handleEvent(e);

  try {
    for (const r of (await client.request({ type: 'list_brain_requests' })) as BrainRequest[]) brainRequests.set(r.id, r);
  } catch {
    /* brain unavailable: 'j' will say why */
  }

  const gracefulShutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    phase = 'closing';
    say('Shutting down the daemon...');
    try {
      await client.request({ type: 'shutdown' }, 5000);
    } catch {
      /* connection may close first */
    }
    child?.stdin?.end();
    const timedOut = await Promise.race([exitedP.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), SHUTDOWN_WAIT_MS))]);
    if (timedOut) {
      say(`Daemon did not exit within ${SHUTDOWN_WAIT_MS / 1000}s; killing it.`);
      await hardKill();
    }
    client.close();
  };

  client.onClose(() => {
    if (!shuttingDown) say('\nConnection to the daemon was lost.');
  });
  void exitedP.then((code) => {
    if (!shuttingDown) {
      say(`\nThe daemon exited unexpectedly (code ${code}).`);
      restoreTty();
      process.exit(1);
    }
  });

  const listSessions = async () => (await client.request({ type: 'list_sessions' })) as SessionInfo[];
  const resolveSession = async (prefix: string): Promise<SessionInfo> => {
    const all = await listSessions();
    const hits = all.filter((s) => s.id.startsWith(prefix));
    if (hits.length === 1 && hits[0]) return hits[0];
    throw new Error(hits.length === 0 ? `no session matches '${S(prefix, 40)}'` : `'${S(prefix, 40)}' is ambiguous (${hits.map((h) => short(h.id)).join(', ')})`);
  };
  const replayFn = async (sinceSeq: number) =>
    (await client.request({ type: 'replay', sinceSeq, limit: 1000 })) as { events: StoredEvent[]; hasMore: boolean };

  const run = async (cmd: Command): Promise<boolean> => {
    switch (cmd.kind) {
      case 'noop':
        return false;
      case 'error':
        say(cmd.message);
        return false;
      case 'help':
        say(HELP);
        return false;
      case 'voice-status':
        // read-only: <dataDir>/voice of the daemon this console started (codes, paths, hashes; never audio or text)
        for (const line of await voiceStatus(consoleDataDir(process.argv.slice(2), getPlatform().dataDir()), { now: Date.now })) say(S(line, 400));
        return false;
      case 'quit':
        return true;
      case 'autonomy': {
        const state = (await client.request({ type: 'get_autonomy' })) as AutonomyState;
        const ps = (await client.request({ type: 'list_projects' })) as Array<{ root: string; displayRoot?: string; name: string }>;
        for (const line of formatAutonomy(state, ps)) say(line);
        return false;
      }
      case 'ls': {
        const all = await listSessions();
        if (all.length === 0) say('(no sessions)');
        for (const s of all) say(`${short(s.id)}  ${s.status.padEnd(12)} ${S(s.preset, 20).padEnd(7)} ${S(s.title, 80)}  ${S(s.projectRoot, 200)}`);
        return false;
      }
      case 'jnew':
        // a rotation: closing turn (up to 90 s), then the next message starts a new conversation
        await client.request({ type: 'brain_reset' }, 120_000);
        say('Jarbas: nova conversa (a anterior foi resumida e fechada)');
        return false;
      case 'j': {
        // resolves once the daemon accepted (queued) the text; the answer streams in as brain pushes
        const r = BrainSayResult.safeParse(await client.request({ type: 'brain_say', text: cmd.text }, 120_000));
        say(r.success && r.data?.notice !== undefined ? `Jarbas (sistema): ${S(r.data.notice ?? '', 500)}` : 'Jarbas: enviado');
        return false;
      }
      case 'proposals': {
        const list = (await client.request({ type: 'list_memory_proposals' })) as MemoryProposal[];
        if (list.length === 0) say('(nenhuma proposta de memória pendente)');
        for (const p of list) say(formatMemoryProposal(p, { bell: false }));
        return false;
      }
      case 'mapprove':
      case 'mreject': {
        const p = (await client.request({ type: 'resolve_memory_proposal', id: cmd.id, approve: cmd.kind === 'mapprove' })) as MemoryProposal;
        say(`proposta #${p.id}: ${S(p.status, 20)}`);
        return false;
      }
      case 'jstop':
        await client.request({ type: 'brain_stop' });
        say('Jarbas: parado (a conversa foi mantida)');
        return false;
      case 'requests': {
        const list = (await client.request({ type: 'list_brain_requests' })) as BrainRequest[];
        brainRequests.clear();
        for (const r of list) brainRequests.set(r.id, r);
        if (list.length === 0) say('(nenhum pedido pendente do Jarbas)');
        for (const r of list) say(formatBrainRequest(r, { bell: false }));
        return false;
      }
      case 'confirm':
      case 'reject': {
        const list = (await client.request({ type: 'list_brain_requests' })) as BrainRequest[];
        const requestId = resolveRequestId(list.map((r) => r.id), cmd.id);
        const target = list.find((r) => r.id === requestId);
        if (cmd.kind === 'confirm' && (target?.risk || target?.reviewOnly)) {
          // decided 2026-11-02: a destructive request is confirmed only by the click on the card (never typed text); a long
          // text too, because the console does not show it whole
          say(`${target.risk ? 'pedido destrutivo' : 'texto longo'}: só o clique no botão Confirmar do cartão (barra do topo) libera; aqui só dá para recusar (reject ${S(requestId, 64)})`);
          return false;
        }
        await client.request({ type: 'brain_confirm', requestId, approve: cmd.kind === 'confirm' });
        brainRequests.delete(requestId);
        say(`${cmd.kind === 'confirm' ? 'confirmado' : 'recusado'} ${S(requestId, 64)}`);
        return false;
      }
      case 'pending': {
        const list = tracker.list();
        if (list.length === 0) say('(no pending permission requests)');
        for (const p of list) say(pendingLine(p));
        if (list.length > 0) say("approve/deny apply to manager-level requests; Claude terminal asks are answered inside 'attach'.");
        return false;
      }
      case 'tasks': {
        const list = (await client.request({ type: 'list_tasks', includeArchived: cmd.all })) as Task[];
        if (list.length === 0) say('(nenhuma tarefa)');
        for (const t of list) say(formatTaskLine(t));
        return false;
      }
      case 'task-show': {
        const detail = (await client.request({ type: 'get_task', id: cmd.id })) as TaskDetail;
        for (const line of formatTaskDetail(detail)) say(line);
        return false;
      }
      case 'task-new': {
        const t = (await client.request({ type: 'create_task', title: cmd.title, ...(cmd.root !== undefined ? { projectRoot: cmd.root } : {}) })) as Task;
        say(`criada: ${formatTaskLine(t)}`);
        return false;
      }
      case 'task-status': {
        const t = (await client.request({ type: 'update_task', id: cmd.id, status: cmd.status })) as Task;
        say(formatTaskLine(t));
        return false;
      }
      case 'projects': {
        const ps = (await client.request({ type: 'list_projects' })) as Array<{ root: string; displayRoot?: string; name: string }>;
        if (ps.length === 0) say('(no projects)');
        for (const p of ps) say(`${S(p.name, 80)}  ${S(p.displayRoot ?? p.root)}`);
        return false;
      }
      case 'add-project': {
        const p = (await client.request({ type: 'register_project', root: cmd.root, name: cmd.name })) as { root: string; displayRoot?: string; name: string };
        say(`registered ${S(p.name, 80)} at ${S(p.displayRoot ?? p.root)}`);
        return false;
      }
      case 'rules': {
        const r = (await client.request({ type: 'get_rules', projectRoot: cmd.root })) as { allowCommands?: string[] } | null;
        const list = r?.allowCommands ?? [];
        say(list.length ? list.map((c) => `allow: ${quote(c)}`).join('\n') : '(no allow rules)');
        return false;
      }
      case 'allow-cmd': {
        const r = (await client.request({ type: 'get_rules', projectRoot: cmd.root })) as { allowCommands?: string[] } | null;
        const list = [...(r?.allowCommands ?? [])];
        if (!list.includes(cmd.command)) list.push(cmd.command);
        await client.request({ type: 'set_rules', projectRoot: cmd.root, allowCommands: list });
        say(`rule stored: allow ${quote(cmd.command)} - matches that exact command or anything starting with it plus a space (${list.length} allowed command${list.length === 1 ? '' : 's'})`);
        return false;
      }
      case 'new': {
        const spec = {
          kind: 'pty' as const,
          preset: cmd.preset,
          projectRoot: cmd.root,
          title: cmd.title,
          ...(cmd.prompt !== undefined ? { initialPrompt: cmd.prompt } : {}),
        };
        const s = (await client.request({ type: 'spawn_session', spec })) as SessionInfo;
        say(`started ${short(s.id)} (${S(s.preset, 20)}) ${s.status}`);
        return false;
      }
      case 'say': {
        const s = await resolveSession(cmd.id);
        await client.request({ type: 'send_input', sessionId: s.id, text: cmd.text });
        return false;
      }
      case 'stop': {
        const s = await resolveSession(cmd.id);
        await client.request({ type: 'stop_session', sessionId: s.id });
        say(`stopping ${short(s.id)}`);
        return false;
      }
      case 'approve':
      case 'deny': {
        const s = await resolveSession(cmd.id);
        await client.request({
          type: 'respond_permission',
          sessionId: s.id,
          requestId: cmd.requestId,
          decision: { behavior: cmd.kind === 'approve' ? 'allow' : 'deny' },
        });
        say(`${cmd.kind === 'approve' ? 'approved' : 'denied'} ${S(cmd.requestId, 64)}`);
        return false;
      }
      case 'log': {
        const s = await resolveSession(cmd.id);
        const health = (await client.request({ type: 'health' })) as { lastSeq: number };
        const outs = await collectSessionOutput(replayFn, s.id, cmd.n, { startSeq: Math.max(0, health.lastSeq - 20_000) });
        for (const e of outs) if (e.event.type === 'output') process.stdout.write(sanitizeBlock(e.event.text));
        say('');
        return false;
      }
      case 'attach': {
        // A signal that arrived while this command was being parsed/resolved means quit: never enter raw mode then.
        if (quitRequested) return true;
        const s = await resolveSession(cmd.id);
        if (quitRequested) return true;
        if (TERMINAL_STATUSES.includes(s.status)) {
          say(`session ${short(s.id)} is already ${s.status}`);
          return false;
        }
        const old = rl;
        rl = undefined;
        old?.close();
        attached = true;
        attachAbort = new AbortController();
        let why: string;
        try {
          why = await attachSession(client, s, process.stdin, (t) => process.stdout.write(t), { keepRaw: true, signal: attachAbort.signal });
        } catch (e) {
          why = `attach failed: ${S(e instanceof Error ? e.message : String(e))}`;
        } finally {
          attached = false;
        }
        say(`\n[${why}]`);
        const open = tracker.forSession(s.id);
        if (open.length > 0) {
          say(`${open.length} open permission request(s) for this session:`);
          for (const p of open) say(pendingLine(p));
        }
        const missed = brainBacklog.drain();
        if (missed.length > 0) {
          say('Jarbas disse durante o attach:');
          for (const l of missed) say(l);
        }
        const openBrain = [...brainRequests.values()];
        if (openBrain.length > 0) {
          say(`${openBrain.length} pedido(s) do Jarbas aguardando confirmação:`);
          for (const r of openBrain) say(formatBrainRequest(r, { bell: false }));
        }
        return false;
      }
    }
  };

  phase = 'repl';
  say("Jarbas console. Type 'help' for commands.");

  const lineQueue: string[] = [];
  let ended = false;
  let wake: (() => void) | undefined;
  wakeLoop = () => wake?.();
  const nextLine = async (): Promise<string | undefined> => {
    for (;;) {
      if (quitRequested) return undefined;
      const l = lineQueue.shift();
      if (l !== undefined) return l;
      if (ended) return undefined;
      await new Promise<void>((r) => (wake = r));
    }
  };
  const openRl = () => {
    const i = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'jarbas> ' });
    rl = i;
    closeRl = () => i.close();
    i.on('line', (l) => {
      lineQueue.push(l);
      wake?.();
    });
    i.on('SIGINT', onSignal);
    i.on('close', () => {
      if (rl === i) ended = true; // EOF / Ctrl+C (attach clears rl first)
      wake?.();
    });
    i.prompt();
  };
  openRl();

  while (childAlive()) {
    const line = await nextLine();
    if (line === undefined) break;
    let quit = false;
    try {
      quit = await run(parseCommand(line));
    } catch (e) {
      say(`error: ${S(e instanceof Error ? e.message : String(e), 500)}`);
    }
    if (quit || quitRequested) break;
    if (!rl) {
      ended = false;
      openRl();
    } else rl.prompt();
  }
  rl?.close();
  restoreTty();
  await gracefulShutdown();
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e) => fatal('main', e),
);
