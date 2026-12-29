import type { SessionInfo, SessionStatus } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { MONITOR_BUSY, MonitorWatcher, parseMonitorResult } from '../src/monitor-watch';
import { handleSkillMessage, monitorName } from '../src/skill-routes';

describe('parseMonitorResult (Lote G)', () => {
  it('SEM MUDANÇA (also without the cedilla) is unchanged; MUDOU carries a one-line summary', () => {
    expect(parseMonitorResult('● coletei\nRESULTADO: SEM MUDANÇA\n')).toEqual({ kind: 'unchanged' });
    expect(parseMonitorResult('RESULTADO: sem mudanca')).toEqual({ kind: 'unchanged' });
    expect(parseMonitorResult('RESULTADO: MUDOU — o preço caiu de R$ 3.000 para R$ 2.700\n>')).toEqual({ kind: 'changed', summary: 'o preço caiu de R$ 3.000 para R$ 2.700' });
  });
  it('the LAST result line wins (the terminal also shows what came before); no line, an empty summary or noise is inconclusive', () => {
    expect(parseMonitorResult('RESULTADO: MUDOU — a\nRESULTADO: SEM MUDANÇA')).toEqual({ kind: 'unchanged' });
    expect(parseMonitorResult('RESULTADO: SEM MUDANÇA\nRESULTADO: MUDOU — b')).toEqual({ kind: 'changed', summary: 'b' });
    expect(parseMonitorResult('nada')).toEqual({ kind: 'inconclusive' });
    expect(parseMonitorResult('RESULTADO: MUDOU —')).toEqual({ kind: 'inconclusive' });
  });
  it('a long summary is cut and whitespace collapsed', () => {
    const v = parseMonitorResult(`RESULTADO: MUDOU — ${'x  '.repeat(400)}`);
    expect(v.kind).toBe('changed');
    if (v.kind === 'changed') expect(v.summary.length).toBeLessThanOrEqual(300);
  });
});

class Clock {
  now_ = 0;
  timers: { at: number; fn: () => void; dead: boolean }[] = [];
  now() {
    return this.now_;
  }
  setTimeout(fn: () => void, ms: number) {
    const t = { at: this.now_ + ms, fn, dead: false };
    this.timers.push(t);
    return () => void (t.dead = true);
  }
  async advance(ms: number) {
    const end = this.now_ + ms;
    for (;;) {
      const next = this.timers.filter((t) => !t.dead && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      next.dead = true;
      this.now_ = next.at;
      next.fn();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    }
    this.now_ = end;
  }
}

function setup(o: { output?: string; idleAfter?: number; status?: SessionStatus } = {}) {
  const clock = new Clock();
  let polls = 0;
  const stopped: string[] = [];
  const notices: [string, string][] = [];
  const audits: Record<string, unknown>[] = [];
  let status: SessionStatus = o.status ?? 'running';
  const info = (): SessionInfo => ({ id: 's1', status }) as SessionInfo;
  const w = new MonitorWatcher({
    manager: {
      get: () => info(),
      isIdle: () => ++polls > (o.idleAfter ?? 2),
      readSession: () => ({ status, title: '', preset: 'claude', projectRoot: '', output: o.output ?? 'RESULTADO: SEM MUDANÇA' }),
      stop: async (id: string) => {
        stopped.push(id);
        status = 'stopped';
      },
    } as never,
    notify: (n, t) => notices.push([n, t]),
    audit: (_a, d) => audits.push(d),
    clock,
  });
  return { w, clock, stopped, notices, audits, setStatus: (s: SessionStatus) => (status = s) };
}

describe('MonitorWatcher (Lote G)', () => {
  it('no change: the session is closed and NOTHING is said', async () => {
    const t = setup();
    t.w.watch('s1', 'preco');
    expect(t.w.busy()).toBe(true);
    await t.clock.advance(60_000);
    expect(t.stopped).toEqual(['s1']);
    expect(t.notices).toEqual([]);
    expect(t.audits).toEqual([{ result: 'unchanged' }]);
    expect(t.w.busy()).toBe(false);
  });

  it('a change is told once, with the monitor name and the summary', async () => {
    const t = setup({ output: 'RESULTADO: MUDOU — nova versão 2.0' });
    t.w.watch('s1', 'versao');
    await t.clock.advance(60_000);
    expect(t.notices).toEqual([['versao', 'nova versão 2.0']]);
    expect(t.stopped).toEqual(['s1']);
  });

  it('one monitor at a time: a second watch is refused with the fixed code, and works again after the first ends', async () => {
    const t = setup();
    t.w.watch('s1', 'a');
    expect(() => t.w.watch('s2', 'b')).toThrow(MONITOR_BUSY);
    await t.clock.advance(60_000);
    expect(() => t.w.watch('s2', 'b')).not.toThrow();
  });

  it('no clear result is shown to the user, not swallowed; a session that ended by itself is read too', async () => {
    const t = setup({ output: 'sem nada útil' });
    t.w.watch('s1', 'x');
    await t.clock.advance(60_000);
    expect(t.notices).toHaveLength(1);
    expect(t.notices[0]![1]).toContain('sem um resultado claro');
    const u = setup({ output: 'RESULTADO: MUDOU — acabou', idleAfter: 1000 });
    u.w.watch('s1', 'x');
    u.setStatus('done');
    await u.clock.advance(10_000);
    expect(u.notices).toEqual([['x', 'acabou']]);
    expect(u.stopped).toEqual([]);
  });

  it('a session that never goes idle is closed after 10 minutes and the user is told', async () => {
    const t = setup({ output: 'ainda pensando', idleAfter: 1_000_000 });
    t.w.watch('s1', 'lento');
    await t.clock.advance(11 * 60_000);
    expect(t.stopped).toEqual(['s1']);
    expect(t.notices).toEqual([['lento', 'o monitor passou de 10 minutos sem terminar e foi encerrado']]);
    expect(t.audits).toEqual([{ result: 'timeout' }]);
  });
});

describe('the run_skill route and the monitor (Lote G)', () => {
  it('monitorName reads "nome-curto: ..." and falls back to monitor', () => {
    expect(monitorName('preco-gpu: https://x.example')).toBe('preco-gpu');
    expect(monitorName('sem dois pontos')).toBe('monitor');
    expect(monitorName(undefined)).toBe('monitor');
  });

  const deps = (watcher: { busy(): boolean; watch(id: string, n: string): void }, ran: string[]) => ({
    skills: { record: () => ({}) } as never,
    runner: { block: () => undefined, run: async (q: { name: string }) => (ran.push(q.name), { id: 'sess-1' }) } as never,
    monitor: watcher as never,
    projects: { findByCanonical: () => ({ root: 'r', realRoot: 'r', displayRoot: 'r', name: 'n', createdAt: 1 }) },
  });
  const msg = (over: Record<string, unknown>) => ({ type: 'run_skill', reqId: 'q', name: 'monitor', projectRoot: 'r', args: 'preco: x', via: 'rotina', ...over }) as never;

  it('only the monitor skill started by a routine is watched; a busy watcher refuses BEFORE any session opens', async () => {
    const watched: string[] = [];
    const ran: string[] = [];
    let busy = false;
    const w = { busy: () => busy, watch: (id: string, n: string) => void watched.push(`${id}:${n}`) };
    await handleSkillMessage(msg({}), deps(w, ran));
    expect(watched).toEqual(['sess-1:preco']);
    await handleSkillMessage(msg({ via: undefined }), deps(w, ran));
    await handleSkillMessage(msg({ name: 'outra' }), deps(w, ran));
    expect(watched).toEqual(['sess-1:preco']);
    busy = true;
    ran.length = 0;
    await expect(handleSkillMessage(msg({}), deps(w, ran))).rejects.toThrow(/^monitor_busy:/);
    expect(ran).toEqual([]);
  });
});
