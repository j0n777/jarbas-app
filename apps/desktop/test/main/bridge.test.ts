import type { ClientRequest, JarbasClientOptions } from '@jarbas/client';
import { PAIR_DISABLED, PAIR_LOCKED, type ServerMessage } from '@jarbas/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTONOMY_CANCELLED, AUTONOMY_COOLDOWN_MS, AUTONOMY_RISK_DETAIL, Bridge, type ClientLike, LONG_REQUEST_MS, HISTORY_GAP_TEXT, BOARD_PROPOSE_REQUEST_MS } from '../../src/main/bridge';
import { DEFAULT_LAYOUT, type MainToRenderer, MainToRenderer as M2R } from '../../src/shared/ipc';

const CONTROL = 'C'.repeat(43);
const READ = 'R'.repeat(43);
const PAIRED = 'P'.repeat(43);

class FakeClient implements ClientLike {
  requests: ClientRequest[] = [];
  timeouts: (number | undefined)[] = [];
  closed = false;
  constructor(
    readonly opts: JarbasClientOptions,
    readonly handler: (req: ClientRequest) => unknown,
  ) {}
  async connect(): Promise<void> {
    if (failConnect) throw new Error('connect failed: ECONNREFUSED');
    this.opts.onState('open');
  }
  async request(req: ClientRequest, timeoutMs?: number): Promise<unknown> {
    this.requests.push(req);
    this.timeouts.push(timeoutMs);
    return this.handler(req);
  }
  close(): void {
    this.closed = true;
  }
  push(msg: ServerMessage): void {
    this.opts.onPush(msg);
  }
}

let emitted: MainToRenderer[];
let clients: FakeClient[];
let logs: string[];
let handler: (req: ClientRequest, token: string) => unknown;
let layoutSaved: unknown[];
let pushes: ServerMessage[];
let bridge: Bridge;
let daemonAlive: boolean;
let gone: number;
let retries: number;
let failConnect: boolean;
let autonomyAsks: string[];
let autonomyAnswer: unknown;
/** When set, the native dialog stays open until it resolves. */
let autonomyPending: Promise<unknown> | undefined;
let clock: number;
let voiceMsgs: unknown[];
let routineMsgs: unknown[];
let lookMsgs: unknown[];
let controlOpens: number;
let controlCloses: number;
let catalogNow: { id: string; phrase: string }[];
let fired: string[];
let fireOk: boolean;

const flush = () => new Promise((r) => setTimeout(r, 0));
const responses = () => emitted.filter((m): m is Extract<MainToRenderer, { type: 'response' }> => m.type === 'response');
const last = <T extends MainToRenderer['type']>(type: T) => emitted.filter((m) => m.type === type).at(-1) as Extract<MainToRenderer, { type: T }> | undefined;

beforeEach(() => {
  emitted = [];
  clients = [];
  logs = [];
  layoutSaved = [];
  pushes = [];
  daemonAlive = true;
  gone = 0;
  retries = 0;
  failConnect = false;
  autonomyAsks = [];
  autonomyAnswer = false;
  autonomyPending = undefined;
  clock = 1_000_000;
  voiceMsgs = [];
  routineMsgs = [];
  lookMsgs = [];
  controlOpens = 0;
  controlCloses = 0;
  catalogNow = [];
  fired = [];
  fireOk = true;
  handler = (req) => {
    switch (req.type) {
      case 'list_sessions':
        return [];
      case 'health':
        return { uptimeMs: 1, activeSessions: 0, lastSeq: 0, protocolVersion: 4 };
      case 'pair_request':
        return { expiresAt: 1234 };
      case 'pair_confirm':
        if (req.code === '123456') return { controlToken: PAIRED };
        throw new Error('código inválido ou expirado');
      default:
        return null;
    }
  };
  bridge = new Bridge({
    emit: (m) => emitted.push(m),
    createClient: (opts) => {
      const c = new FakeClient(opts, (req) => handler(req, opts.token));
      clients.push(c);
      return c;
    },
    layout: { load: async () => DEFAULT_LAYOUT, save: async (l) => void layoutSaved.push(l) },
    pickFolder: async () => 'C:\\proj',
    onPush: (m) => pushes.push(m),
    log: (msg, x) => logs.push(`${msg} ${JSON.stringify(x ?? {})}`),
    isDaemonAlive: () => daemonAlive,
    onDaemonGone: () => void gone++,
    onRetry: () => void retries++,
    connectAttempts: 2,
    connectRetryMs: 1,
    confirmAutonomy: async (scope) => {
      autonomyAsks.push(scope);
      return (await (autonomyPending ?? autonomyAnswer)) as boolean;
    },
    now: () => clock,
    onVoice: (m) => voiceMsgs.push(m),
    onRoutines: (m) => routineMsgs.push(m),
    onVisionLook: (m) => lookMsgs.push(m),
    routineCatalog: () => catalogNow,
    fireRoutine: (id) => (fired.push(id), fireOk),
    onControlOpen: () => void controlOpens++,
    onControlClosed: () => void controlCloses++,
  });
});

const serialisedEverything = () => JSON.stringify(emitted) + logs.join('\n');

describe('Bridge — renderer input', () => {
  beforeEach(async () => {
    await bridge.attach({ port: 1, controlToken: CONTROL, readToken: READ, external: false });
  });

  it('connects with the control token and reports the connection', () => {
    expect(clients[0]!.opts.token).toBe(CONTROL);
    expect(last('conn')?.state).toBe('open');
  });

  it('forwards an allowed request and returns its result', async () => {
    bridge.handleRenderer({ type: 'request', id: 'r1', req: { type: 'list_sessions' } });
    await flush();
    expect(clients[0]!.requests).toEqual([{ type: 'list_sessions' }]);
    expect(responses()).toEqual([{ type: 'response', id: 'r1', ok: true, result: [] }]);
  });

  it('says once per connection that part of the old history was skipped by a replay', () => {
    const notices = () => emitted.filter((m) => m.type === 'notice');
    const { opts } = clients[0]!;
    opts.onReplayGap!({ afterSeq: 10, untilSeq: 500 });
    opts.onReplayGap!({ afterSeq: 500, untilSeq: 900 });
    expect(notices()).toEqual([{ type: 'notice', text: HISTORY_GAP_TEXT }]);
    opts.onReconnected!();
    opts.onReplayGap!({ afterSeq: 900, untilSeq: 1200 });
    expect(notices()).toHaveLength(2);
  });

  it('turns daemon errors into an error response', async () => {
    handler = () => {
      throw new Error('boom');
    };
    bridge.handleRenderer({ type: 'request', id: 'r2', req: { type: 'health' } });
    await flush();
    expect(responses()).toEqual([{ type: 'response', id: 'r2', ok: false, error: 'boom' }]);
  });

  it('refuses requests outside the allowlist, without touching the daemon', async () => {
    for (const req of [
      { type: 'shutdown' },
      { type: 'pair_request' },
      { type: 'respond_permission', sessionId: 's', requestId: 'r', decision: { behavior: 'allow' } },
      { type: 'remove_project', root: 'C:\\x' },
    ]) {
      bridge.handleRenderer({ type: 'request', id: `bad-${req.type}`, req });
    }
    await flush();
    expect(clients[0]!.requests).toEqual([]);
    expect(responses().map((r) => [r.id, r.ok])).toEqual([
      ['bad-shutdown', false],
      ['bad-pair_request', false],
      ['bad-respond_permission', false],
      ['bad-remove_project', false],
    ]);
  });

  it('ignores and logs unknown channels and malformed messages', async () => {
    bridge.handleRenderer({ type: 'eval', code: 'x' });
    bridge.handleRenderer(null);
    bridge.handleRenderer('shutdown');
    await flush();
    expect(emitted.filter((m) => m.type === 'response')).toEqual([]);
    expect(logs.filter((l) => l.startsWith('ipc: invalid')).length).toBe(3);
  });

  it('serves layout load/save and the folder picker', async () => {
    bridge.handleRenderer({ type: 'layout:load' });
    bridge.handleRenderer({ type: 'layout:save', layout: { ...DEFAULT_LAYOUT, zoom: 2 } });
    bridge.handleRenderer({ type: 'pick-folder', id: 'f1' });
    await flush();
    expect(last('layout')).toEqual({ type: 'layout', layout: DEFAULT_LAYOUT });
    expect(layoutSaved).toEqual([{ ...DEFAULT_LAYOUT, zoom: 2 }]);
    expect(responses()).toEqual([{ type: 'response', id: 'f1', ok: true, result: { path: 'C:\\proj' } }]);
  });

  it('register_project only for a folder the picker returned in this session', async () => {
    bridge.handleRenderer({ type: 'request', id: 'g1', req: { type: 'register_project', root: 'C:\\proj', name: 'p' } });
    await flush();
    expect(clients[0]!.requests).toEqual([]);
    expect(responses()).toEqual([{ type: 'response', id: 'g1', ok: false, error: 'escolha a pasta pelo seletor do Jarbas' }]);
    bridge.handleRenderer({ type: 'pick-folder', id: 'f1' });
    await flush();
    bridge.handleRenderer({ type: 'request', id: 'g2', req: { type: 'register_project', root: 'C:\\proj', name: 'p' } });
    bridge.handleRenderer({ type: 'request', id: 'g3', req: { type: 'register_project', root: 'C:\\other', name: 'o' } });
    await flush();
    expect(clients[0]!.requests).toEqual([{ type: 'register_project', root: 'C:\\proj', name: 'p' }]);
    expect(responses().filter((r) => r.id !== 'f1').map((r) => [r.id, r.ok]).sort()).toEqual([
      ['g1', false],
      ['g2', true],
      ['g3', false],
    ]);
  });

  it('export_obsidian only for a folder the picker returned in this session, with the long timeout', async () => {
    bridge.handleRenderer({ type: 'request', id: 'x1', req: { type: 'export_obsidian', folder: 'C:\\proj' } });
    await flush();
    expect(clients[0]!.requests).toEqual([]);
    expect(responses()).toEqual([{ type: 'response', id: 'x1', ok: false, error: 'escolha a pasta pelo seletor do Jarbas' }]);
    bridge.handleRenderer({ type: 'pick-folder', id: 'f1', purpose: 'export' });
    await flush();
    bridge.handleRenderer({ type: 'request', id: 'x2', req: { type: 'export_obsidian', folder: 'C:\\proj' } });
    bridge.handleRenderer({ type: 'request', id: 'x3', req: { type: 'export_obsidian', folder: 'C:\\outra' } });
    await flush();
    expect(clients[0]!.requests).toEqual([{ type: 'export_obsidian', folder: 'C:\\proj', windows: [] }]);
    expect(clients[0]!.timeouts).toEqual([LONG_REQUEST_MS]);
    expect(responses().filter((r) => r.id !== 'f1').map((r) => [r.id, r.ok]).sort()).toEqual([
      ['x1', false],
      ['x2', true],
      ['x3', false],
    ]);
  });

  it('set_autonomy without acknowledgeRisk goes straight to the daemon (lowering, or below "autônomo total")', async () => {
    bridge.handleRenderer({ type: 'request', id: 'a1', req: { type: 'set_autonomy', projectRoot: null, level: 'planejar' } });
    await flush();
    expect(autonomyAsks).toEqual([]);
    expect(clients[0]!.requests).toEqual([{ type: 'set_autonomy', projectRoot: null, level: 'planejar' }]);
  });

  it('acknowledgeRisk needs the native confirmation; cancelled, the daemon is never asked', async () => {
    bridge.handleRenderer({ type: 'request', id: 'a2', req: { type: 'set_autonomy', projectRoot: 'C:\\p\u202e', level: 'autonomo_total', acknowledgeRisk: true } });
    await flush();
    expect(autonomyAsks).toEqual(['Escopo: projeto C:\\p']);
    expect(clients[0]!.requests).toEqual([]);
    expect(responses()).toEqual([{ type: 'response', id: 'a2', ok: false, error: 'liberação do nível “Autônomo total” cancelada' }]);
    autonomyAnswer = true;
    clock += AUTONOMY_COOLDOWN_MS; // past the cooldown the cancel started
    bridge.handleRenderer({ type: 'request', id: 'a3', req: { type: 'set_autonomy', projectRoot: null, level: 'autonomo_total', acknowledgeRisk: true } });
    await flush();
    expect(autonomyAsks.at(-1)).toBe('Escopo: padrão global (todos os projetos que seguem o padrão, inclusive os registrados depois)');
    expect(clients[0]!.requests).toEqual([{ type: 'set_autonomy', projectRoot: null, level: 'autonomo_total', acknowledgeRisk: true }]);
  });

  const ack = (id: string, projectRoot: string | null = null) =>
    bridge.handleRenderer({ type: 'request', id, req: { type: 'set_autonomy', projectRoot, level: 'autonomo_total', acknowledgeRisk: true } });
  const refusalLogs = () => logs.filter((l) => l.startsWith('autonomy: native confirmation refused'));

  it('one native dialog at a time: a second ask while one is open is refused without a dialog or the daemon', async () => {
    let answer!: (v: boolean) => void;
    autonomyPending = new Promise((r) => {
      answer = r;
    });
    ack('c1');
    await flush();
    ack('c2');
    await flush();
    expect(autonomyAsks.length).toBe(1);
    expect(responses()).toEqual([{ type: 'response', id: 'c2', ok: false, error: AUTONOMY_CANCELLED }]);
    expect(refusalLogs()).toEqual(['autonomy: native confirmation refused {"reason":"in_flight"}']);
    answer(true);
    await flush();
    expect(clients[0]!.requests).toEqual([{ type: 'set_autonomy', projectRoot: null, level: 'autonomo_total', acknowledgeRisk: true }]);
    expect(responses().find((r) => r.id === 'c1')?.ok).toBe(true);
  });

  it('after a refusal, asks during the cooldown are refused without a dialog; after it, asked again', async () => {
    ack('d1');
    await flush();
    expect(autonomyAsks.length).toBe(1);
    clock += AUTONOMY_COOLDOWN_MS - 1;
    autonomyAnswer = true;
    ack('d2');
    await flush();
    expect(autonomyAsks.length).toBe(1);
    expect(clients[0]!.requests).toEqual([]);
    expect(responses().map((r) => [r.id, r.ok, r.ok ? undefined : r.error])).toEqual([
      ['d1', false, AUTONOMY_CANCELLED],
      ['d2', false, AUTONOMY_CANCELLED],
    ]);
    expect(refusalLogs()).toEqual(['autonomy: native confirmation refused {"reason":"cooldown"}']);
    clock += 1;
    ack('d3');
    await flush();
    expect(autonomyAsks.length).toBe(2);
    expect(clients[0]!.requests.length).toBe(1);
  });

  it('a confirmed answer starts no cooldown', async () => {
    autonomyAnswer = true;
    ack('e1');
    await flush();
    ack('e2');
    await flush();
    expect(autonomyAsks.length).toBe(2);
    expect(clients[0]!.requests.length).toBe(2);
    expect(refusalLogs()).toEqual([]);
  });

  it('only a strict true confirms: a dialog resolving to 1 is refused', async () => {
    autonomyAnswer = 1;
    ack('f1');
    await flush();
    expect(autonomyAsks.length).toBe(1);
    expect(clients[0]!.requests).toEqual([]);
    expect(responses()).toEqual([{ type: 'response', id: 'f1', ok: false, error: AUTONOMY_CANCELLED }]);
  });

  it('labels strip invisible marks (supplementary tags included) and cap at 300 code points', async () => {
    autonomyAnswer = true;
    ack('g1', `C:\\a\u00ad\u034f\u061c\u180e\ufe0f\u{e0041}b`);
    await flush();
    ack('g2', `C:\\${'\u{1f600}'.repeat(400)}`);
    await flush();
    expect(autonomyAsks[0]).toBe('Escopo: projeto C:\\ab');
    const cut = autonomyAsks[1]!.slice('Escopo: projeto '.length);
    expect(Array.from(cut).length).toBe(300);
    expect(cut).toBe(`C:\\${String.fromCodePoint(0x1f600).repeat(297)}`); // no half surrogate pair at the cut
  });

  it('labels drop lone surrogates (final review minor)', async () => {
    autonomyAnswer = true;
    ack('h1', `C:\\a\ud800b\udfffc\u{1f600}`);
    await flush();
    expect(autonomyAsks[0]).toBe(`Escopo: projeto C:\\abc\u{1f600}`);
  });

  it('the native risk detail matches the warning: brain-created sessions stopped, subfolders, unregistered roots (final review minors)', () => {
    for (const s of ['para sem perguntar as sessões que você criou', 'nível mais restritivo entre o do projeto e o padrão global', 'sessões fora de qualquer projeto registrado nunca passam de Perguntar']) {
      expect(AUTONOMY_RISK_DETAIL).toContain(s);
    }
  });

  it('a failing native dialog counts as cancelled', async () => {
    const b = new Bridge({
      emit: (m) => emitted.push(m),
      createClient: (opts) => {
        const c = new FakeClient(opts, (req) => handler(req, opts.token));
        clients.push(c);
        return c;
      },
      layout: { load: async () => DEFAULT_LAYOUT, save: async () => {} },
      pickFolder: async () => undefined,
      log: (msg, x) => logs.push(`${msg} ${JSON.stringify(x ?? {})}`),
      confirmAutonomy: async () => {
        throw new Error('sem janela');
      },
    });
    await b.attach({ port: 1, controlToken: CONTROL, readToken: READ, external: false });
    const c = clients.at(-1)!;
    b.handleRenderer({ type: 'request', id: 'a4', req: { type: 'set_autonomy', projectRoot: null, level: 'autonomo_total', acknowledgeRisk: true } });
    await flush();
    expect(c.requests).toEqual([]);
    expect(responses().at(-1)).toMatchObject({ id: 'a4', ok: false });
    b.close();
  });

  it('without a native confirmation (option absent) acknowledgeRisk is always refused', async () => {
    const b = new Bridge({
      emit: (m) => emitted.push(m),
      createClient: (opts) => {
        const c = new FakeClient(opts, (req) => handler(req, opts.token));
        clients.push(c);
        return c;
      },
      layout: { load: async () => DEFAULT_LAYOUT, save: async () => {} },
      pickFolder: async () => undefined,
      log: () => {},
    });
    await b.attach({ port: 1, controlToken: CONTROL, readToken: READ, external: false });
    const c = clients.at(-1)!;
    b.handleRenderer({ type: 'request', id: 'a5', req: { type: 'set_autonomy', projectRoot: 'C:\\p', level: 'autonomo_total', acknowledgeRisk: true } });
    await flush();
    expect(c.requests).toEqual([]);
    expect(responses().at(-1)).toEqual({ type: 'response', id: 'a5', ok: false, error: 'liberação do nível “Autônomo total” cancelada' });
    b.close();
  });

  it('forwards pushes (and hands them to the notifier) but never response messages', () => {
    const c = clients[0]!;
    c.push({ type: 'brain_status', status: 'idle' });
    c.push({ type: 'response', reqId: 'c1', result: { controlToken: CONTROL } });
    expect(emitted.filter((m) => m.type === 'push')).toEqual([{ type: 'push', msg: { type: 'brain_status', status: 'idle' } }]);
    expect(pushes).toEqual([{ type: 'brain_status', status: 'idle' }]);
  });

  it('drops a response that would carry a credential', async () => {
    handler = () => ({ leaked: `xx${CONTROL}xx` });
    bridge.handleRenderer({ type: 'request', id: 'r3', req: { type: 'health' } });
    await flush();
    expect(serialisedEverything()).not.toContain(CONTROL);
    // the request still gets an answer, just not the poisoned one
    expect(responses()).toEqual([{ type: 'response', id: 'r3', ok: false, error: 'resposta bloqueada' }]);
  });

  it('redacts a credential inside a push instead of dropping it (seq continuity) and logs the seq', () => {
    clients[0]!.push({ type: 'brain_message', text: `token ${READ}`, final: true });
    clients[0]!.push({ type: 'event', stored: { seq: 41, sessionId: 's', ts: 1, event: { type: 'output', stream: 'stdout', text: `a${CONTROL}b` } } });
    expect(serialisedEverything()).not.toContain(CONTROL);
    expect(serialisedEverything()).not.toContain(READ);
    const fwd = emitted.filter((m) => m.type === 'push').map((m) => (m as Extract<MainToRenderer, { type: 'push' }>).msg);
    expect(fwd).toEqual([
      { type: 'brain_message', text: 'token [REDACTED]', final: true },
      { type: 'event', stored: { seq: 41, sessionId: 's', ts: 1, event: { type: 'output', stream: 'stdout', text: 'a[REDACTED]b' } } },
    ]);
    expect(logs.some((l) => l.includes('redacted') && l.includes('41'))).toBe(true);
  });

  it('output:sync answers with a snapshot of each session tail (same seq), redacted', () => {
    const out = (seq: number, sessionId: string, text: string) =>
      clients[0]!.push({ type: 'event', stored: { seq, sessionId, ts: 1, event: { type: 'output', stream: 'stdout', text } } });
    out(1, 's1', 'hel');
    out(2, 's1', 'lo');
    out(3, 's2', `k${CONTROL}`);
    emitted = [];
    bridge.handleRenderer({ type: 'output:sync' });
    expect(emitted).toEqual([
      { type: 'output:snapshot', sessionId: 's1', seq: 2, text: 'hello' },
      { type: 'output:snapshot', sessionId: 's2', seq: 3, text: 'k[REDACTED]' },
    ]);
    expect(serialisedEverything()).not.toContain(CONTROL);
    for (const m of emitted) expect(M2R.safeParse(m).success).toBe(true);
  });

  it('a credential split across two chunks never leaves in a snapshot', () => {
    const out = (seq: number, text: string) =>
      clients[0]!.push({ type: 'event', stored: { seq, sessionId: 's', ts: 1, event: { type: 'output', stream: 'stdout', text } } });
    out(1, `a${CONTROL.slice(0, 20)}`);
    out(2, `${CONTROL.slice(20)}b`);
    emitted = [];
    bridge.handleRenderer({ type: 'output:sync' });
    expect(serialisedEverything()).not.toContain(CONTROL);
    expect(emitted).toEqual([{ type: 'output:snapshot', sessionId: 's', seq: 2, text: 'a[REDACTED]b' }]);
  });

  it('attaching to a new daemon forgets the old tails', async () => {
    clients[0]!.push({ type: 'event', stored: { seq: 1, sessionId: 's', ts: 1, event: { type: 'output', stream: 'stdout', text: 'x' } } });
    await bridge.attach({ port: 2, controlToken: 'D'.repeat(43), readToken: READ, external: false });
    emitted = [];
    bridge.handleRenderer({ type: 'output:sync' });
    expect(emitted.filter((m) => m.type === 'output:snapshot')).toEqual([]);
  });

  it('daemon:retry while connected does nothing (no reconnect storm from the renderer)', () => {
    bridge.handleRenderer({ type: 'daemon:retry' });
    expect(retries).toBe(0);
    expect(clients.length).toBe(1);
  });

  it('only the main process can request a daemon shutdown', async () => {
    await bridge.requestShutdown();
    expect(clients[0]!.requests).toEqual([{ type: 'shutdown' }]);
  });

  it('re-attaching to a restarted daemon closes the old client', async () => {
    await bridge.attach({ port: 2, controlToken: 'D'.repeat(43), readToken: READ, external: false });
    expect(clients[0]!.closed).toBe(true);
    expect(clients[1]!.opts.port).toBe(2);
  });

  it('brain_say, brain_reset, new_conversation and the deletions wait up to 120 s (they may queue behind a 90 s rotation); the rest keeps the default', async () => {
    const reqs = [
      { type: 'brain_say', text: 'oi' },
      { type: 'new_conversation' },
      { type: 'brain_reset' },
      { type: 'delete_conversation', id: 'c1' },
      { type: 'delete_all_history' },
      { type: 'list_memories' },
    ];
    reqs.forEach((req, i) => bridge.handleRenderer({ type: 'request', id: `t${i}`, req }));
    await flush();
    expect(clients.at(-1)!.timeouts.slice(-6)).toEqual([120_000, 120_000, 120_000, 120_000, 120_000, undefined]);
  });

  it('voice_set / voice_download / voice_stop_speaking go to the voice service, never to the daemon', () => {
    bridge.handleRenderer({ type: 'voice_set', enabled: true });
    bridge.handleRenderer({ type: 'voice_download', item: 'ggml-small' });
    bridge.handleRenderer({ type: 'voice_stop_speaking' });
    bridge.handleRenderer({ type: 'voice_setup', action: 'record' });
    expect(voiceMsgs).toEqual([
      { type: 'voice_set', enabled: true },
      { type: 'voice_download', item: 'ggml-small' },
      { type: 'voice_stop_speaking' },
      { type: 'voice_setup', action: 'record' },
    ]);
    expect(clients[0]!.requests).toEqual([]);
  });

  it('a malformed voice message reaches neither the voice service nor the daemon', () => {
    bridge.handleRenderer({ type: 'voice_set' });
    bridge.handleRenderer({ type: 'voice_download', item: '../x' });
    bridge.handleRenderer({ type: 'voice_set', settings: { autonomy: 'autonomo_total' } });
    expect(voiceMsgs).toEqual([]);
    expect(clients[0]!.requests).toEqual([]);
  });

  it('Plan 3R: routines_set / routines_delete / routines_run go to the routine service, never to the daemon; malformed ones nowhere', () => {
    const routine = { id: 'r-1', name: 'Bom dia', enabled: true, trigger: { kind: 'phrase', text: 'bom dia Jarbas' }, actions: [{ kind: 'briefing' }] };
    bridge.handleRenderer({ type: 'routines_set', routine });
    bridge.handleRenderer({ type: 'routines_run', id: 'r-1' });
    bridge.handleRenderer({ type: 'routines_delete', id: 'r-1' });
    expect(routineMsgs).toEqual([{ type: 'routines_set', routine }, { type: 'routines_run', id: 'r-1' }, { type: 'routines_delete', id: 'r-1' }]);
    bridge.handleRenderer({ type: 'routines_set', routine: { ...routine, lastRunAt: 5 } });
    bridge.handleRenderer({ type: 'routines_set', routine: { ...routine, actions: [{ kind: 'shell', command: 'dir' }] } });
    expect(routineMsgs).toHaveLength(3);
    expect(clients[0]!.requests).toEqual([]);
  });

  it('"olhar pela câmera": vision_look_set goes to the vision service only, never to the daemon; a malformed one nowhere', () => {
    bridge.handleRenderer({ type: 'vision_look_set', enabled: true });
    bridge.handleRenderer({ type: 'vision_look_set', enabled: false });
    expect(lookMsgs).toEqual([
      { type: 'vision_look_set', enabled: true },
      { type: 'vision_look_set', enabled: false },
    ]);
    bridge.handleRenderer({ type: 'vision_look_set', enabled: 'sim' } as never);
    bridge.handleRenderer({ type: 'vision_look_set', enabled: true, extra: 1 } as never);
    expect(lookMsgs).toHaveLength(2);
    expect(clients[0]!.requests).toEqual([]);
  });

  it('brainSeesImages: only the Claude brain receives images; an API brain, an invalid setting or an unreachable daemon is "no"', async () => {
    const settings = (provider: string, extra: object = {}) => ({ provider, apis: [], customUrl: '', ...extra });
    handler = (req) => (req.type === 'get_brain_settings' ? settings('claude') : null);
    expect(await bridge.brainSeesImages()).toBe(true);
    handler = (req) => (req.type === 'get_brain_settings' ? settings('openai') : null);
    expect(await bridge.brainSeesImages()).toBe(false);
    handler = (req) => (req.type === 'get_brain_settings' ? settings('claude', { providerInvalid: true }) : null);
    expect(await bridge.brainSeesImages()).toBe(false);
    handler = () => ({ nonsense: true });
    expect(await bridge.brainSeesImages()).toBe(false);
    handler = () => {
      throw new Error('daemon down');
    };
    expect(await bridge.brainSeesImages()).toBe(false);
  });

  it('Plan 3R: the runner\'s daemon calls go through the control client with the exact shapes; set_autonomy never carries acknowledgeRisk', async () => {
    await bridge.listProjects();
    await bridge.listTasks();
    await bridge.listBrainRequests();
    await bridge.getAutonomy().catch(() => {});
    await bridge.setAutonomyLevel('planejar');
    await bridge.spawnSession({ kind: 'pty', preset: 'claude', projectRoot: 'C:\\p', title: 't' });
    await bridge.newConversation();
    const reqs = clients.at(-1)!.requests;
    expect(reqs.map((r) => r.type)).toEqual(['list_projects', 'list_tasks', 'list_brain_requests', 'get_autonomy', 'set_autonomy', 'spawn_session', 'new_conversation']);
    expect(reqs[4]).toEqual({ type: 'set_autonomy', projectRoot: null, level: 'planejar' });
    expect(clients.at(-1)!.timeouts.at(-1)).toBe(120_000);
  });

  it('the renderer cannot claim a spoken origin: brain_say with origin is refused without touching the daemon', async () => {
    bridge.handleRenderer({ type: 'request', id: 'v1', req: { type: 'brain_say', text: 'confirmo 3', origin: 'voice' } });
    bridge.handleRenderer({ type: 'request', id: 'v2', req: { type: 'brain_say', text: 'confirmo 3', origin: 'typed' } });
    await flush();
    expect(responses().map((r) => [r.id, r.ok, r.ok ? undefined : r.error])).toEqual([
      ['v1', false, 'pedido não permitido'],
      ['v2', false, 'pedido não permitido'],
    ]);
    expect(clients[0]!.requests).toEqual([]);
  });

  it('the renderer cannot send voice_event (main sends it through its own client only)', async () => {
    bridge.handleRenderer({ type: 'request', id: 'e1', req: { type: 'voice_event', event: 'wake', detail: { by: 'clap' } } });
    await flush();
    expect(responses()).toEqual([{ type: 'response', id: 'e1', ok: false, error: 'pedido não permitido' }]);
    expect(clients[0]!.requests).toEqual([]);
  });

  it('sayRoutine sends brain_say with origin routine and the long timeout (a separate method from sayVoice)', async () => {
    handler = () => null;
    expect(await bridge.sayRoutine('resuma o dia')).toBeNull();
    expect(clients[0]!.requests.at(-1)).toEqual({ type: 'brain_say', text: 'resuma o dia', origin: 'routine' });
    expect(clients[0]!.timeouts.at(-1)).toBe(LONG_REQUEST_MS);
  });

  it('the renderer cannot claim the routine origin either', async () => {
    bridge.handleRenderer({ type: 'request', id: 'r1', req: { type: 'brain_say', text: 'oi', origin: 'routine' } });
    await flush();
    expect(responses()).toEqual([{ type: 'response', id: 'r1', ok: false, error: 'pedido não permitido' }]);
    expect(clients[0]!.requests).toEqual([]);
  });

  it('sayVoice sends brain_say with origin voice and the long timeout; brainStop sends brain_stop', async () => {
    handler = (req) => (req.type === 'brain_say' ? { notice: 'pedido #3 confirmado' } : null);
    expect(await bridge.sayVoice('confirmo 3')).toEqual({ notice: 'pedido #3 confirmado' });
    expect(clients[0]!.requests.at(-1)).toEqual({ type: 'brain_say', text: 'confirmo 3', origin: 'voice' });
    expect(clients[0]!.timeouts.at(-1)).toBe(LONG_REQUEST_MS);
    handler = () => null;
    expect(await bridge.sayVoice('abre o terminal')).toBeNull();
    // a turn opened by the follow-up window says so (the daemon treats it as voice and tells the brain)
    expect(await bridge.sayVoice('e amanhã?', { followUp: true })).toBeNull();
    expect(clients[0]!.requests.at(-1)).toEqual({ type: 'brain_say', text: 'e amanhã?', origin: 'voice_followup' });
    expect(await bridge.sayVoice('e depois?', { followUp: false })).toBeNull();
    expect(clients[0]!.requests.at(-1)).toEqual({ type: 'brain_say', text: 'e depois?', origin: 'voice' });
    await bridge.brainStop();
    expect(clients[0]!.requests.at(-1)).toEqual({ type: 'brain_stop' });
  });

  it('listSessions asks the daemon through main\'s own client; a malformed answer is an empty list (final fix wave M7)', async () => {
    const info = { id: 's1', nodeId: 'n1', kind: 'pty', preset: 'shell', projectRoot: 'C:\\x', title: 'infra', role: 'worker', status: 'running', createdAt: 1, updatedAt: 2 };
    handler = (req) => (req.type === 'list_sessions' ? [info] : null);
    const got = await bridge.listSessions();
    expect(clients[0]!.requests.at(-1)).toEqual({ type: 'list_sessions' });
    expect(got.map((s) => [s.id, s.title])).toEqual([['s1', 'infra']]);
    handler = () => [{ id: 7 }];
    expect(await bridge.listSessions()).toEqual([]);
  });

  it('listSessionsStrict (Plan 3E windows): the same request, but a malformed answer rejects (never an empty list that would close every session window)', async () => {
    const info = { id: 's1', nodeId: 'n1', kind: 'pty', preset: 'shell', projectRoot: 'C:\\x', title: 'infra', role: 'worker', status: 'running', createdAt: 1, updatedAt: 2 };
    handler = (req) => (req.type === 'list_sessions' ? [info] : null);
    expect((await bridge.listSessionsStrict()).map((s) => s.id)).toEqual(['s1']);
    expect(clients[0]!.requests.at(-1)).toEqual({ type: 'list_sessions' });
    handler = () => [{ id: 7 }];
    await expect(bridge.listSessionsStrict()).rejects.toThrow('resposta de sessões inválida');
    handler = () => [];
    expect(await bridge.listSessionsStrict()).toEqual([]);
  });

  it('voiceEvent sends a control-only voice_event (codes only) through main\'s client', async () => {
    await bridge.voiceEvent('turn', { chars: 12, ms: 900, model: 'small' });
    expect(clients[0]!.requests.at(-1)).toEqual({ type: 'voice_event', event: 'turn', detail: { chars: 12, ms: 900, model: 'small' } });
  });

  it('onControlOpen fires when the control connection opens (the voice flushes its queued events)', () => {
    expect(controlOpens).toBe(1);
  });

  it('send() validates and scans voice messages for credentials like every other emit', () => {
    expect(bridge.send({ type: 'voice_utterance', ref: 'voice:1', text: 'abre o terminal' })).toBe(true);
    expect(bridge.send({ type: 'voice_utterance', ref: 'voice:2', text: `token ${CONTROL}` })).toBe(false);
    expect(serialisedEverything()).not.toContain(CONTROL);
  });
});

describe('Bridge — voice without a control connection', () => {
  it('sayVoice, brainStop and voiceEvent reject with the "sem conexão" text when not connected', async () => {
    await expect(bridge.sayVoice('oi')).rejects.toThrow('sem conexão com o Jarbas');
    await expect(bridge.brainStop()).rejects.toThrow('sem conexão com o Jarbas');
    await expect(bridge.voiceEvent('wake', { by: 'clap' })).rejects.toThrow('sem conexão com o Jarbas');
    await expect(bridge.listSessions()).rejects.toThrow('sem conexão com o Jarbas');
    await expect(bridge.listSessionsStrict()).rejects.toThrow('sem conexão com o Jarbas');
  });

  it('a read-only (pairing) connection never carries voice', async () => {
    await bridge.attach({ port: 7, readToken: READ, external: true });
    await expect(bridge.sayVoice('oi')).rejects.toThrow('sem conexão com o Jarbas');
    await expect(bridge.voiceEvent('wake', { by: 'clap' })).rejects.toThrow('sem conexão com o Jarbas');
    expect(clients[0]!.requests).toEqual([]);
    expect(controlOpens).toBe(0);
  });
});

describe('Bridge — pairing with a daemon that is already running', () => {
  beforeEach(async () => {
    await bridge.attach({ port: 7, readToken: READ, external: true });
  });

  it('connects with the read token and asks the UI to pair', () => {
    expect(clients[0]!.opts.token).toBe(READ);
    expect(last('pairing')).toEqual({ type: 'pairing', state: 'needed' });
    expect(last('conn')?.state).toBe('pairing');
  });

  it('pairs: pair_request, then pair_confirm, then reconnects with the minted control token', async () => {
    bridge.handleRenderer({ type: 'pairing:start' });
    await flush();
    expect(clients[0]!.requests).toEqual([{ type: 'pair_request' }]);
    expect(last('pairing')).toEqual({ type: 'pairing', state: 'waiting', expiresAt: 1234 });

    bridge.handleRenderer({ type: 'request', id: 'p1', req: { type: 'pair_confirm', code: '000000' } });
    await flush();
    expect(responses().at(-1)).toEqual({ type: 'response', id: 'p1', ok: false, error: 'código inválido ou expirado' });
    expect(last('pairing')?.state).toBe('waiting');

    bridge.handleRenderer({ type: 'request', id: 'p2', req: { type: 'pair_confirm', code: '123456' } });
    await flush();
    await flush();
    expect(responses().at(-1)).toEqual({ type: 'response', id: 'p2', ok: true, result: { paired: true } });
    expect(clients[0]!.closed).toBe(true);
    expect(clients[1]!.opts.token).toBe(PAIRED);
    expect(clients[1]!.opts.port).toBe(7);
    expect(last('pairing')).toEqual({ type: 'pairing', state: 'done' });
    expect(last('conn')?.state).toBe('open');

    for (const m of emitted) expect(M2R.safeParse(m).success).toBe(true);
    const all = serialisedEverything();
    for (const t of [CONTROL, READ, PAIRED]) expect(all).not.toContain(t);
  });

  it('reports a lockout and a disabled pairing (exact daemon messages)', async () => {
    let err = PAIR_LOCKED;
    handler = (req) => {
      if (req.type === 'pair_request') throw new Error(err);
      return null;
    };
    bridge.handleRenderer({ type: 'pairing:start' });
    await flush();
    expect(last('pairing')).toMatchObject({ type: 'pairing', state: 'locked', detail: PAIR_LOCKED });
    err = PAIR_DISABLED;
    bridge.handleRenderer({ type: 'pairing:start' });
    await flush();
    expect(last('pairing')).toMatchObject({ state: 'locked', detail: PAIR_DISABLED });
    err = 'arquivo bloqueado pelo antivirus';
    bridge.handleRenderer({ type: 'pairing:start' });
    await flush();
    expect(last('pairing')).toMatchObject({ state: 'needed' });
  });

  it('an external daemon that died: detach and hand over to the supervisor', () => {
    daemonAlive = false;
    clients[0]!.opts.onState('closed');
    expect(clients[0]!.closed).toBe(true);
    expect(gone).toBe(1);
    expect(last('conn')?.state).toBe('reconnecting');
  });

  it('an external daemon still alive after a drop: keep reconnecting', () => {
    clients[0]!.opts.onState('closed');
    expect(clients[0]!.closed).toBe(false);
    expect(gone).toBe(0);
  });

  it('a paired (still external) daemon that died is handed over too', async () => {
    bridge.handleRenderer({ type: 'pairing:start' });
    await flush();
    bridge.handleRenderer({ type: 'request', id: 'p2', req: { type: 'pair_confirm', code: '123456' } });
    await flush();
    await flush();
    daemonAlive = false;
    clients[1]!.opts.onState('closed');
    expect(gone).toBe(1);
  });

  it('pair_confirm outside pairing mode is refused', async () => {
    await bridge.attach({ port: 1, controlToken: CONTROL, readToken: READ, external: false });
    bridge.handleRenderer({ type: 'request', id: 'p9', req: { type: 'pair_confirm', code: '123456' } });
    await flush();
    expect(responses().at(-1)).toMatchObject({ id: 'p9', ok: false });
    expect(clients.at(-1)!.requests).toEqual([]);
  });

  it('read mode never lets the main process send shutdown to a daemon it does not own', async () => {
    await bridge.requestShutdown();
    expect(clients[0]!.requests).toEqual([]);
  });
});

describe('Bridge — connection state', () => {
  it('shows reconnecting when the client drops and open again after replay', async () => {
    const onReconnected = vi.fn();
    await bridge.attach({ port: 1, controlToken: CONTROL, readToken: READ, external: false });
    const c = clients[0]!;
    c.opts.onState('closed');
    expect(last('conn')?.state).toBe('reconnecting');
    c.opts.onState('connecting');
    expect(last('conn')?.state).toBe('reconnecting');
    c.opts.onState('open');
    c.opts.onReconnected?.();
    onReconnected();
    expect(last('conn')?.state).toBe('open');
  });

  it('onControlClosed fires once on each edge out of open (drop, detach); never for a read-only connection', async () => {
    await bridge.attach({ port: 1, controlToken: CONTROL, readToken: READ, external: false });
    const c = clients[0]!;
    expect(controlCloses).toBe(0);
    c.opts.onState('closed');
    c.opts.onState('connecting');
    expect(controlCloses).toBe(1);
    c.opts.onReconnected?.();
    expect(controlOpens).toBe(2);
    bridge.detach('reconnecting', 'parou');
    expect(controlCloses).toBe(2);
    await bridge.attach({ port: 7, readToken: READ, external: true });
    expect(controlCloses).toBe(2);
  });

  it('resendState repeats the current state for a reloaded renderer', async () => {
    await bridge.attach({ port: 7, readToken: READ, external: true });
    emitted = [];
    bridge.resendState();
    expect(emitted.map((m) => m.type).sort()).toEqual(['conn', 'pairing']);
  });

  it('our own daemon dropping never triggers the external hand-over', async () => {
    daemonAlive = false;
    await bridge.attach({ port: 1, controlToken: CONTROL, readToken: READ, external: false });
    clients[0]!.opts.onState('closed');
    expect(gone).toBe(0);
  });

  it('detach closes the client', async () => {
    await bridge.attach({ port: 1, controlToken: CONTROL, readToken: READ, external: false });
    bridge.detach('reconnecting', 'o Jarbas caiu');
    expect(clients[0]!.closed).toBe(true);
    expect(last('conn')).toEqual({ type: 'conn', state: 'reconnecting', detail: 'o Jarbas caiu' });
  });
});

const out = (c: FakeClient, seq: number, text: string, sessionId = 's') =>
  c.push({ type: 'event', stored: { seq, sessionId, ts: 1, event: { type: 'output', stream: 'stdout', text } } });
const snapshots = () => {
  emitted = [];
  bridge.handleRenderer({ type: 'output:sync' });
  return emitted.filter((m) => m.type === 'output:snapshot');
};

describe('Bridge — no output lost across a daemon restart or a client switch', () => {
  it('a restarted daemon on the same data dir: the new client continues from the last forwarded seq; tails kept', async () => {
    await bridge.attach({ port: 1, controlToken: CONTROL, readToken: READ, external: false, dataDir: 'D' });
    expect(clients[0]!.opts.sinceSeq).toBeUndefined();
    out(clients[0]!, 1, 'a');
    out(clients[0]!, 2, 'b');
    await bridge.attach({ port: 2, controlToken: 'D'.repeat(43), readToken: READ, external: false, dataDir: 'D' });
    expect(clients[1]!.opts.sinceSeq).toBe(2);
    expect(snapshots()).toEqual([{ type: 'output:snapshot', sessionId: 's', seq: 2, text: 'ab' }]);
    // replayed / live events continue the same tail
    out(clients[1]!, 3, 'c');
    expect(snapshots()).toEqual([{ type: 'output:snapshot', sessionId: 's', seq: 3, text: 'abc' }]);
  });

  it('a daemon on another data dir starts fresh (no sinceSeq, tails cleared)', async () => {
    await bridge.attach({ port: 1, controlToken: CONTROL, readToken: READ, external: false, dataDir: 'D' });
    out(clients[0]!, 5, 'x');
    await bridge.attach({ port: 2, controlToken: 'D'.repeat(43), readToken: READ, external: false, dataDir: 'E' });
    expect(clients[1]!.opts.sinceSeq).toBeUndefined();
    expect(snapshots()).toEqual([]);
  });

  it('a daemon whose event database was reset (seq below ours): tails cleared, the numbering starts over', async () => {
    await bridge.attach({ port: 1, controlToken: CONTROL, readToken: READ, external: false, dataDir: 'D' });
    out(clients[0]!, 9, 'old');
    await bridge.attach({ port: 2, controlToken: 'D'.repeat(43), readToken: READ, external: false, dataDir: 'D' });
    expect(clients[1]!.opts.sinceSeq).toBe(9);
    clients[1]!.opts.onSeqReset?.();
    expect(snapshots()).toEqual([]);
    out(clients[1]!, 1, 'new');
    expect(snapshots()).toEqual([{ type: 'output:snapshot', sessionId: 's', seq: 1, text: 'new' }]);
    await bridge.attach({ port: 3, controlToken: 'E'.repeat(43), readToken: READ, external: false, dataDir: 'D' });
    expect(clients[2]!.opts.sinceSeq).toBe(1);
  });

  it('read → control after pairing: the control client continues from what the read client forwarded', async () => {
    await bridge.attach({ port: 7, readToken: READ, external: true, dataDir: 'D' });
    out(clients[0]!, 4, 'seen while pairing');
    bridge.handleRenderer({ type: 'pairing:start' });
    await flush();
    bridge.handleRenderer({ type: 'request', id: 'p', req: { type: 'pair_confirm', code: '123456' } });
    await flush();
    await flush();
    expect(clients[1]!.opts.token).toBe(PAIRED);
    expect(clients[1]!.opts.sinceSeq).toBe(4);
    expect(snapshots()).toEqual([{ type: 'output:snapshot', sessionId: 's', seq: 4, text: 'seen while pairing' }]);
  });
});

describe('Bridge — retry after a bridge-level error', () => {
  it('re-attaches to the same daemon with the paired control token (no new pairing)', async () => {
    await bridge.attach({ port: 7, readToken: READ, external: true, dataDir: 'D' });
    bridge.handleRenderer({ type: 'pairing:start' });
    await flush();
    failConnect = true;
    bridge.handleRenderer({ type: 'request', id: 'p', req: { type: 'pair_confirm', code: '123456' } });
    await new Promise((r) => setTimeout(r, 30));
    expect(last('conn')?.state).toBe('error');
    failConnect = false;
    const before = clients.length;
    bridge.handleRenderer({ type: 'daemon:retry' });
    await new Promise((r) => setTimeout(r, 10));
    expect(retries).toBe(0);
    expect(clients.length).toBe(before + 1);
    expect(clients.at(-1)!.opts.token).toBe(PAIRED);
    expect(clients.at(-1)!.opts.port).toBe(7);
    expect(last('conn')?.state).toBe('open');
    expect(serialisedEverything()).not.toContain(PAIRED);
  });

  it('re-attaches to our own daemon with its control token', async () => {
    failConnect = true;
    await bridge.attach({ port: 1, controlToken: CONTROL, readToken: READ, external: false });
    expect(last('conn')?.state).toBe('error');
    failConnect = false;
    bridge.handleRenderer({ type: 'daemon:retry' });
    await flush();
    expect(clients.at(-1)!.opts.token).toBe(CONTROL);
    expect(last('conn')?.state).toBe('open');
  });

  it('a daemon that is gone: hands over to the main process (start a new one)', async () => {
    failConnect = true;
    await bridge.attach({ port: 1, controlToken: CONTROL, readToken: READ, external: false });
    const before = clients.length;
    daemonAlive = false;
    bridge.handleRenderer({ type: 'daemon:retry' });
    await flush();
    expect(retries).toBe(1);
    expect(clients.length).toBe(before);
  });

  it('after the supervisor gave up (no daemon at all): hands over to the main process', async () => {
    bridge.detach('error', 'o Jarbas não consegue iniciar');
    bridge.handleRenderer({ type: 'daemon:retry' });
    expect(retries).toBe(1);
  });
});

describe('Bridge: the Jev router and the routine catalog', () => {
  const CATALOG = [{ id: 'bom-dia', phrase: 'bom dia' }];
  beforeEach(async () => {
    await bridge.attach({ port: 1, controlToken: CONTROL, readToken: READ, external: false });
  });

  it('a typed brain_say goes with the catalog (only when there is one); the renderer cannot send routines itself', async () => {
    handler = () => null;
    bridge.handleRenderer({ type: 'request', id: 't1', req: { type: 'brain_say', text: 'oi' } });
    await flush();
    expect(clients[0]!.requests.at(-1)).toEqual({ type: 'brain_say', text: 'oi' });
    catalogNow = CATALOG;
    bridge.handleRenderer({ type: 'request', id: 't2', req: { type: 'brain_say', text: 'abre o dia' } });
    await flush();
    expect(clients[0]!.requests.at(-1)).toEqual({ type: 'brain_say', text: 'abre o dia', routines: CATALOG });
    clients[0]!.requests.length = 0;
    bridge.handleRenderer({ type: 'request', id: 't3', req: { type: 'brain_say', text: 'x', routines: [{ id: 'evil', phrase: 'p' }] } as never });
    await flush();
    expect(responses().at(-1)).toEqual({ type: 'response', id: 't3', ok: false, error: 'pedido não permitido' });
    expect(clients[0]!.requests).toEqual([]);
  });

  it('when the daemon answers {routine}, main runs it and the renderer gets null; no second brain_say', async () => {
    catalogNow = CATALOG;
    handler = (req) => (req.type === 'brain_say' ? { routine: 'bom-dia' } : null);
    bridge.handleRenderer({ type: 'request', id: 't1', req: { type: 'brain_say', text: 'bom diaaa' } });
    await flush();
    expect(fired).toEqual(['bom-dia']);
    expect(responses().at(-1)).toEqual({ type: 'response', id: 't1', ok: true, result: null });
    expect(clients[0]!.requests.filter((r) => r.type === 'brain_say')).toHaveLength(1);
  });

  it('a routine refused by main (changed meanwhile): the text goes to the brain as today, without a catalog', async () => {
    catalogNow = CATALOG;
    fireOk = false;
    let n = 0;
    handler = (req) => (req.type === 'brain_say' ? (++n === 1 ? { routine: 'bom-dia' } : null) : null);
    bridge.handleRenderer({ type: 'request', id: 't1', req: { type: 'brain_say', text: 'bom diaaa' } });
    await flush();
    const says = clients[0]!.requests.filter((r) => r.type === 'brain_say');
    expect(says).toEqual([{ type: 'brain_say', text: 'bom diaaa', routines: CATALOG }, { type: 'brain_say', text: 'bom diaaa', skipRouter: true }]);
    expect(responses().at(-1)).toEqual({ type: 'response', id: 't1', ok: true, result: null });
  });

  it('the renderer cannot claim skipRouter (the resend flag is the main process own): refused without touching the daemon', async () => {
    handler = () => null;
    bridge.handleRenderer({ type: 'request', id: 't1', req: { type: 'brain_say', text: 'x', skipRouter: true } as never });
    await flush();
    expect(responses().at(-1)).toEqual({ type: 'response', id: 't1', ok: false, error: 'pedido não permitido' });
    expect(clients[0]!.requests).toEqual([]);
  });

  it('sayVoice attaches the catalog, runs a picked routine and answers {routine}; a refused one is re-sent plainly', async () => {
    catalogNow = CATALOG;
    handler = (req) => (req.type === 'brain_say' ? { routine: 'bom-dia' } : null);
    expect(await bridge.sayVoice('bom diaaa')).toEqual({ routine: 'bom-dia' });
    expect(clients[0]!.requests.at(-1)).toEqual({ type: 'brain_say', text: 'bom diaaa', origin: 'voice', routines: CATALOG });
    expect(fired).toEqual(['bom-dia']);
    fireOk = false;
    let n = 0;
    handler = (req) => (req.type === 'brain_say' ? (++n === 1 ? { routine: 'bom-dia' } : { notice: 'n' }) : null);
    expect(await bridge.sayVoice('bom diaaa', { followUp: true })).toEqual({ notice: 'n' });
    expect(clients[0]!.requests.at(-1)).toEqual({ type: 'brain_say', text: 'bom diaaa', origin: 'voice_followup', skipRouter: true });
  });

  it('sayRoutine never carries a catalog (a routine does not trigger routines)', async () => {
    catalogNow = CATALOG;
    handler = () => null;
    await bridge.sayRoutine('resuma');
    expect(clients[0]!.requests.at(-1)).toEqual({ type: 'brain_say', text: 'resuma', origin: 'routine' });
  });

  it('a throwing catalog is an empty one: the send still happens', async () => {
    const b = new Bridge({
      emit: () => {},
      createClient: (opts) => {
        const c = new FakeClient(opts, () => null);
        clients.push(c);
        return c;
      },
      layout: { load: async () => DEFAULT_LAYOUT, save: async () => {} },
      pickFolder: async () => undefined,
      log: () => {},
      routineCatalog: () => {
        throw new Error('boom');
      },
    });
    await b.attach({ port: 1, controlToken: CONTROL, readToken: READ, external: false });
    clients.at(-1)!.requests.length = 0;
    await b.sayVoice('oi');
    expect(clients.at(-1)!.requests.at(-1)).toEqual({ type: 'brain_say', text: 'oi', origin: 'voice' });
  });
});


describe('session board', () => {
  it('board_propose waits for the model: a longer timeout than any other board request', async () => {
    await bridge.attach({ port: 1, controlToken: CONTROL, readToken: READ, external: false });
    bridge.handleRenderer({ type: 'request', id: 'p1', req: { type: 'board_propose', mode: 'ai' } });
    bridge.handleRenderer({ type: 'request', id: 'p2', req: { type: 'get_session_board' } });
    await flush();
    expect(clients[0]!.timeouts).toEqual([BOARD_PROPOSE_REQUEST_MS, undefined]);
  });
});
