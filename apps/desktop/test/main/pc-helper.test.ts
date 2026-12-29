import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HelperDown, PcHelper } from '../../src/main/pc/helper';
import { HELPER_CSHARP } from '../../src/main/pc/helper-source';

type Req = { id: number; op: string; [k: string]: unknown };

/** A fake PowerShell: prints the ready line, then answers every request line via `onReq` (undefined = stay silent). */
function fakeChild(onReq: (req: Req, reply: (o: Record<string, unknown>) => void) => void, opts: { ready?: boolean } = {}) {
  const em = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; exitCode: number | null; kill: () => void };
  em.stdin = new PassThrough();
  em.stdout = new PassThrough();
  em.stderr = new PassThrough();
  em.exitCode = null;
  em.kill = vi.fn(() => {
    em.exitCode = 1;
  });
  const requests: Req[] = [];
  let buf = '';
  em.stdin.on('data', (c: Buffer) => {
    buf += c.toString('utf8');
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      const req = JSON.parse(line) as Req;
      requests.push(req);
      onReq(req, (o) => em.stdout.write(`${JSON.stringify({ id: req.id, ...o })}\n`));
    }
  });
  if (opts.ready !== false) setTimeout(() => em.stdout.write('{"ready":true}\n'), 0);
  return { child: em as unknown as ChildProcessWithoutNullStreams, em, requests };
}

const dirs: string[] = [];
function make(onReq: Parameters<typeof fakeChild>[0], opts: { ready?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-pc-'));
  dirs.push(dir);
  const f = fakeChild(onReq, opts);
  const spawnFn = vi.fn(() => f.child);
  const logs: string[] = [];
  const helper = new PcHelper({ dir, log: (m) => void logs.push(m), forbidPids: [11, 22], blockTypeProcs: ['cmd', 'wt'], blockPointerProcs: ['cmd', 'osk'], spawnFn, systemRoot: 'C:\\Windows' });
  return { helper, spawnFn, logs, dir, ...f };
}
const echo: Parameters<typeof fakeChild>[0] = (req, reply) => reply({ ok: true, echo: req.op });

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('PcHelper', () => {
  it('starts Windows PowerShell by absolute path, uses an EncodedCommand, writes only the .cs, then sends config', async () => {
    const t = make(echo);
    const r = await t.helper.call('fg');
    expect(r).toMatchObject({ ok: true, echo: 'fg' });
    const [exe, args] = t.spawnFn.mock.calls[0] as unknown as [string, string[]];
    expect(exe).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand']);
    expect(args).not.toContain('-File');
    expect(fs.existsSync(path.join(t.dir, 'jarbas-pc.ps1'))).toBe(false);
    const csPath = path.join(t.dir, 'jarbas-pc.cs');
    expect(fs.readFileSync(csPath, 'utf8')).toBe(HELPER_CSHARP);
    const script = Buffer.from(args[3]!, 'base64').toString('utf16le');
    const sha = createHash('sha256').update(Buffer.from(HELPER_CSHARP, 'utf8')).digest('hex');
    expect(script).toContain(csPath);
    expect(script).toContain(sha);
    expect(script).toContain(`if ($hash -ne '${sha}') { exit 3 }`);
    expect(t.requests[0]).toMatchObject({ op: 'config', forbidPids: [11, 22], blockTypeProcs: ['cmd', 'wt'], blockPointerProcs: ['cmd', 'osk'] });
    expect(t.requests[1]).toMatchObject({ op: 'fg' });
    t.helper.stop();
  });

  it('routes replies to their request by id, even out of order', async () => {
    const held: { req: Req; reply: (o: Record<string, unknown>) => void }[] = [];
    const t = make((req, reply) => {
      if (req.op === 'config') return reply({ ok: true });
      held.push({ req, reply });
    });
    const a = t.helper.call('shot');
    const b = t.helper.call('windows');
    for (let i = 0; i < 100 && held.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    expect(held).toHaveLength(2);
    held[1]!.reply({ ok: true, who: 'second' });
    held[0]!.reply({ ok: true, who: 'first' });
    expect(await a).toMatchObject({ who: 'first' });
    expect(await b).toMatchObject({ who: 'second' });
    expect(t.spawnFn).toHaveBeenCalledTimes(1);
    t.helper.stop();
  });

  it('reuses the process for later calls and ignores garbage and unknown ids', async () => {
    const t = make(echo);
    await t.helper.call('fg');
    t.em.stdout.write('not json\n{"id":999,"ok":true}\n');
    expect(await t.helper.call('windows')).toMatchObject({ echo: 'windows' });
    expect(t.spawnFn).toHaveBeenCalledTimes(1);
    t.helper.stop();
  });

  it('a call that times out rejects with HelperDown and kills the helper; the next call starts a fresh one', async () => {
    let silent = true;
    const t = make((req, reply) => {
      if (req.op === 'config' || !silent) return reply({ ok: true });
    });
    await expect(t.helper.call('probe', {}, 40)).rejects.toThrow(HelperDown);
    expect(t.em.kill).toHaveBeenCalled();
    silent = false;
    // second spawn returns the same fake (already "killed"); good enough to prove a new start is attempted
    t.em.exitCode = null;
    const again = t.helper.call('fg');
    setTimeout(() => t.em.stdout.write('{"ready":true}\n'), 5);
    await expect(again).resolves.toMatchObject({ ok: true });
    expect(t.spawnFn).toHaveBeenCalledTimes(2);
    t.helper.stop();
  });

  it('an exit while a call is pending rejects it', async () => {
    const t = make((req, reply) => {
      if (req.op === 'config') reply({ ok: true });
    });
    const p = t.helper.call('elements', {}, 5000);
    p.catch(() => {});
    await new Promise((r) => setTimeout(r, 30));
    t.em.exitCode = 1;
    t.em.emit('exit', 1);
    await expect(p).rejects.toThrow(HelperDown);
    expect(t.logs.some((l) => l.includes('exited'))).toBe(true);
  });

  it('a spawn error rejects the call with HelperDown', async () => {
    const t = make(echo, { ready: false });
    const p = t.helper.call('fg');
    p.catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    t.em.emit('error', new Error('ENOENT'));
    await expect(p).rejects.toThrow(HelperDown);
  });

  it('stop() rejects pending calls', async () => {
    const t = make((req, reply) => {
      if (req.op === 'config') reply({ ok: true });
    });
    const p = t.helper.call('shot', {}, 5000);
    p.catch(() => {});
    await new Promise((r) => setTimeout(r, 30));
    t.helper.stop();
    await expect(p).rejects.toThrow(/stopped/);
    expect(t.em.kill).toHaveBeenCalled();
  });

  it('refuses a SystemRoot that is not a plain drive path', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-pc-'));
    dirs.push(dir);
    const f = fakeChild(echo);
    const helper = new PcHelper({ dir, log: () => {}, forbidPids: [], blockTypeProcs: [], blockPointerProcs: [], spawnFn: () => f.child, systemRoot: 'C:\\Win dows; calc' });
    await expect(helper.call('fg')).rejects.toThrow(HelperDown);
  });
});

describe('helper source', () => {
  it('has the idle, invoke and set_value ops with the unsigned tick math and the pattern fallbacks', () => {
    for (const op of ['case "idle"', 'case "invoke"', 'case "set_value"']) expect(HELPER_CSHARP).toContain(op);
    expect(HELPER_CSHARP).toContain('GetLastInputInfo');
    expect(HELPER_CSHARP).toContain('unchecked(now - li.dwTime)');
    for (const pat of ['InvokePattern', 'TogglePattern', 'SelectionItemPattern', 'ValuePattern']) expect(HELPER_CSHARP).toContain(pat);
    expect(HELPER_CSHARP).toContain('"no_pattern"');
    expect(HELPER_CSHARP).toContain('IsPassword');
    // input actions report their start and end tick; patterns do not; elements are tied to the recorded window
    expect(HELPER_CSHARP).toContain('res["t0"] = (long)t0; res["t1"] = (long)GetTickCount();');
    expect(HELPER_CSHARP).toContain('op == "click" || op == "type" || op == "key" || op == "scroll" || op == "focus"');
    expect(HELPER_CSHARP).toContain('LastHwnd.ToInt64() != hwnd');
    expect(HELPER_CSHARP).toContain('LastIds = new List<int[]>();');
    expect(HELPER_CSHARP).toContain('ct == ControlType.ListItem || ct == ControlType.DataItem || ct == ControlType.TreeItem');
    // both new input ops obey the same forbidden-process lists as click and type
    expect(HELPER_CSHARP).toContain('ElGuard(el, BlockPointerProcs)');
    expect(HELPER_CSHARP).toContain('ElGuard(el, BlockTypeProcs)');
  });
});
