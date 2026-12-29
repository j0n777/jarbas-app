import { describe, expect, it } from 'vitest';
import {
  AUTONOMY_LABEL,
  AUTONOMY_LEVELS,
  AutonomyState,
  autonomyRank,
  autonomyRule,
  BrainRequest,
  ClientMessage,
  ConfirmRisk,
  DEFAULT_AUTONOMY,
  HOOK_CWD_MAX,
  HookToolPayload,
  lexicalRoot,
  PROTOCOL_VERSION,
  resolveSessionLevel,
  ServerMessage,
} from '../src/index';

const ok = (m: unknown) => ClientMessage.safeParse(m).success;
const request = { id: 'r1', action: 'send_to_session', sessionId: 's1', summary: 'x', createdAt: 1, expiresAt: 2 };

describe('protocol v5 (part 3) — autonomy', () => {
  it('is on version 6 (Plan 3B)', () => {
    expect(PROTOCOL_VERSION).toBe(9);
  });

  it('has the four levels, most restrictive first, with PT-BR labels; automatico is the default', () => {
    expect(AUTONOMY_LEVELS).toEqual(['planejar', 'perguntar', 'automatico', 'autonomo_total']);
    expect(AUTONOMY_LABEL).toEqual({ planejar: 'Planejar', perguntar: 'Perguntar', automatico: 'Automático', autonomo_total: 'Autônomo total' });
    expect(DEFAULT_AUTONOMY).toBe('automatico'); // 17/11: the brain judges risk first; cards are for real risk
    expect(autonomyRank('planejar')).toBeLessThan(autonomyRank('perguntar'));
    expect(autonomyRank('automatico')).toBeLessThan(autonomyRank('autonomo_total'));
    expect(autonomyRule('automatico')).toBe('autonomy:automatico');
  });

  it('validates the state: a global level and bounded per-project overrides', () => {
    expect(AutonomyState.safeParse({ global: 'perguntar', projects: { 'c:\\p': 'planejar' } }).success).toBe(true);
    expect(AutonomyState.safeParse({ global: 'tudo', projects: {} }).success).toBe(false);
    expect(AutonomyState.safeParse({ global: 'perguntar', projects: { 'c:\\p': 'herdar' } }).success).toBe(false);
    const many = Object.fromEntries(Array.from({ length: 1001 }, (_, i) => [`/p${i}`, 'perguntar']));
    expect(AutonomyState.safeParse({ global: 'perguntar', projects: many }).success).toBe(false);
  });

  it('get_autonomy and set_autonomy (project or global; a null level = follow the global default)', () => {
    expect(ok({ type: 'get_autonomy', reqId: 'r' })).toBe(true);
    expect(ok({ type: 'set_autonomy', reqId: 'r', projectRoot: null, level: 'automatico' })).toBe(true);
    expect(ok({ type: 'set_autonomy', reqId: 'r', projectRoot: 'C:\\p', level: null })).toBe(true);
    expect(ok({ type: 'set_autonomy', reqId: 'r', projectRoot: 'C:\\p', level: 'autonomo_total', acknowledgeRisk: true })).toBe(true);
    // projectRoot is required (null = the global default), the level is one of the four (or null)
    expect(ok({ type: 'set_autonomy', reqId: 'r', level: 'perguntar' })).toBe(false);
    expect(ok({ type: 'set_autonomy', reqId: 'r', projectRoot: null, level: 'yolo' })).toBe(false);
    expect(ok({ type: 'set_autonomy', reqId: 'r', projectRoot: '', level: 'perguntar' })).toBe(false);
  });

  it('the autonomy_update push carries the whole state', () => {
    const push = (m: unknown) => ServerMessage.safeParse(m).success;
    expect(push({ type: 'autonomy_update', state: { global: 'planejar', projects: {} } })).toBe(true);
    expect(push({ type: 'autonomy_update', state: { global: 'planejar' } })).toBe(false);
  });

  it('a brain request may carry its visible number and the destructive risk (reasons bounded)', () => {
    expect(BrainRequest.safeParse({ ...request, number: 7, risk: { kind: 'destructive', reasons: ['apaga arquivos ou pastas (rm)'] } }).success).toBe(true);
    expect(BrainRequest.safeParse({ ...request, number: 0 }).success).toBe(false);
    expect(ConfirmRisk.safeParse({ kind: 'destructive', reasons: [] }).success).toBe(false);
    expect(ConfirmRisk.safeParse({ kind: 'unparseable', reasons: ['x'.repeat(201)] }).success).toBe(false);
    expect(ConfirmRisk.safeParse({ kind: 'destructive', reasons: Array.from({ length: 9 }, () => 'x') }).success).toBe(false);
    // the shape before 3M-3 stays valid (fixtures, older daemons)
    expect(BrainRequest.safeParse(request).success).toBe(true);
  });
});

describe("the hook payload carries the shell's folder (final review I2)", () => {
  it('cwd is optional, a non-empty bounded string', () => {
    const pre = { tool_name: 'Bash', tool_input: { command: 'ls' }, hook_event_name: 'PreToolUse' };
    expect(HookToolPayload.safeParse(pre).success).toBe(true);
    expect(HookToolPayload.parse({ ...pre, cwd: '/p/.git' }).cwd).toBe('/p/.git');
    expect(HookToolPayload.safeParse({ ...pre, cwd: '' }).success).toBe(false);
    expect(HookToolPayload.safeParse({ ...pre, cwd: 'x'.repeat(HOOK_CWD_MAX + 1) }).success).toBe(false);
    expect(HookToolPayload.safeParse({ ...pre, cwd: 7 }).success).toBe(false);
  });
});

describe('the session level rule shared with the interface (final review I1)', () => {
  it('normalises roots lexically (Windows: separators and case; POSIX: case kept)', () => {
    expect(lexicalRoot(String.raw`C:/Proj//Sub\.\x\..\\`, true)).toBe(String.raw`c:\proj\sub`);
    expect(lexicalRoot('C:', true)).toBe('c:\\');
    expect(lexicalRoot(String.raw`\\Srv\Share\a`, true)).toBe(String.raw`\\srv\share\a`);
    expect(lexicalRoot('/Home/u/./p/', false)).toBe('/Home/u/p');
    expect(lexicalRoot(String.raw`/a/b\c`, false)).toBe(String.raw`/a/b\c`);
  });

  const outer = { root: String.raw`c:\w\b`, realRoot: String.raw`C:\W\B`, displayRoot: String.raw`C:\W\B` };
  const inner = { root: String.raw`c:\w\b\a`, realRoot: String.raw`C:\W\B\A`, displayRoot: String.raw`C:\W\B\A` };
  const win = { windows: true };

  it('an inner project that follows the default is capped by a stricter outer project; its own level wins', () => {
    expect(resolveSessionLevel(inner.realRoot, [outer, inner], { [outer.root]: 'perguntar' }, 'autonomo_total', win)).toBe('perguntar');
    expect(resolveSessionLevel(inner.realRoot, [outer, inner], { [outer.root]: 'perguntar', [inner.root]: 'autonomo_total' }, 'autonomo_total', win)).toBe('autonomo_total');
    expect(resolveSessionLevel(inner.realRoot, [outer, inner], {}, 'automatico', win)).toBe('automatico');
  });

  it('a subfolder gets the more restrictive of the deepest own level and the global default, on a separator boundary', () => {
    const own = (root: string) => (root === outer.root ? 'autonomo_total' : undefined);
    expect(resolveSessionLevel(String.raw`c:/w/b/pkg`, [outer], own, 'perguntar', win)).toBe('perguntar');
    expect(resolveSessionLevel(String.raw`C:\W\B\pkg`, [outer], own, 'autonomo_total', win)).toBe('autonomo_total');
    // a sibling sharing the prefix is outside the project (not "planejar"): outside every one, at most "perguntar" (I3)
    expect(resolveSessionLevel(String.raw`C:\W\B2`, [outer], { [outer.root]: 'planejar' }, 'automatico', win)).toBe('perguntar');
    expect(resolveSessionLevel(String.raw`C:\W\B2`, [outer], { [outer.root]: 'planejar' }, 'planejar', win)).toBe('planejar');
    expect(resolveSessionLevel(String.raw`C:\W\B\x`, [outer], { [outer.root]: 'planejar' }, 'automatico', win)).toBe('planejar');
  });

  it('own levels are looked up as own properties only', () => {
    const p = { root: '__proto__' };
    expect(resolveSessionLevel('__proto__', [p], {}, 'planejar', { windows: false })).toBe('planejar');
  });
});

describe('a brain request with a long message (body, click only)', () => {
  it('body is optional and capped at 4000; reviewOnly is only ever true', () => {
    expect(BrainRequest.parse({ ...request, body: 'a\nb', reviewOnly: true })).toMatchObject({ body: 'a\nb', reviewOnly: true });
    expect(BrainRequest.safeParse({ ...request, body: 'x'.repeat(4000) }).success).toBe(true);
    expect(BrainRequest.safeParse({ ...request, body: 'x'.repeat(4001) }).success).toBe(false);
    expect(BrainRequest.safeParse({ ...request, reviewOnly: false }).success).toBe(false);
  });
});
