import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { encodeClaudeProjectDir } from '@jarbas/core';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import type { HandoffSummary } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import type { BrainSetup } from '../src/brain-host';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import { SCRIPTED_SUMMARY_PREFIX, scriptedBrainSetup, scriptedSummarize } from '../src/testing/scripted-brain';
import { connect, type TestClient } from './helpers/client';

const UUID_A = '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d';
const dirs: string[] = [];
const daemons: RunningDaemon[] = [];
const clients: TestClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const d of daemons.splice(0)) await d.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const line = (o: unknown) => `${JSON.stringify(o)}\n`;

async function boot(brain?: BrainSetup) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-handoff-'));
  dirs.push(base);
  const home = path.join(base, 'home');
  const proj = path.join(base, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  const dir = path.join(home, '.claude', 'projects', encodeClaudeProjectDir(proj));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${UUID_A}.jsonl`), [
    line({ type: 'user', cwd: proj, timestamp: '2026-10-01T12:00:01.000Z', message: { role: 'user', content: 'Corrige o login do app' } }),
    line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'secret.env' } }] } }),
    line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'TOKEN=abc' }] } }),
    line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Corrigido em auth.ts' }] } }),
  ].join(''));
  const d = await startDaemon({ dataDir: path.join(base, 'data'), factories: { pty: new FakeAdapterFactory() }, external: { homeDir: home, resumable: { claude: false, codex: false } }, ...(brain ? { brain } : {}) });
  daemons.push(d);
  const ctl = await connect(d.port, d.controlToken);
  clients.push(ctl);
  return { base, d, ctl };
}
const auditOf = (d: RunningDaemon, action: string) => d.audit.list(1000).filter((e) => e.action === action);

describe('handoff_summary (spec 3S-2 §1)', () => {
  it('summarizes the excerpt (tools omitted) with the scripted summarizer; audits handoff_summary {provider, chars} only; stores nothing', async () => {
    const t = await boot(scriptedBrainSetup());
    const r = (await t.ctl.request({ type: 'handoff_summary', provider: 'claude', externalId: UUID_A })) as HandoffSummary;
    expect(r).toMatchObject({ provider: 'claude', externalId: UUID_A, title: 'Corrige o login do app' });
    expect(r.summary.startsWith(SCRIPTED_SUMMARY_PREFIX)).toBe(true);
    expect(r.summary).toContain('Objetivo: Corrige o login do app');
    expect(r.chars).toBe('Usuário: Corrige o login do app\n\nAssistente: Corrigido em auth.ts'.length);
    const rows = auditOf(t.d, 'handoff_summary');
    expect(rows.map((e) => JSON.parse(e.detail))).toEqual([{ provider: 'claude', chars: r.chars }]);
    // nothing of the summary or the transcript reaches the audit or the database
    const all = t.d.audit.list(1000).map((e) => e.detail).join('\n');
    expect(all).not.toContain('Corrige');
    expect(all).not.toContain('TOKEN=abc');
    expect(all).not.toContain('auth.ts');
    expect(fs.readFileSync(path.join(t.base, 'data', 'jarbas.db')).includes('resumo de teste')).toBe(false);
    // the registered chat conversations summarize too
    await t.ctl.request({ type: 'register_chat_export', replace: true, conversations: [{ externalId: 'c1', title: 'Plano do site', startedAt: 1, updatedAt: 2, messages: 2, excerpt: 'Usuário: faz o plano do site\n\nAssistente: pronto' }] });
    const chat = (await t.ctl.request({ type: 'handoff_summary', provider: 'claude-chat', externalId: 'c1' })) as HandoffSummary;
    expect(chat.summary).toContain('Objetivo: faz o plano do site');
    expect(chat.cwd).toBeUndefined();
    expect(auditOf(t.d, 'chat_export_registered').map((e) => JSON.parse(e.detail))).toEqual([{ conversations: 1, replace: true }]);
    expect(auditOf(t.d, 'chat_export_registered')[0]!.detail).not.toContain('Plano');
    // a read client cannot register nor summarize
    const rd = await connect(t.d.port, t.d.readToken);
    clients.push(rd);
    await expect(rd.request({ type: 'register_chat_export', replace: true, conversations: [] })).rejects.toThrow('forbidden');
    await expect(rd.request({ type: 'handoff_summary', provider: 'claude', externalId: UUID_A })).rejects.toThrow('forbidden');
  });

  it('without a brain: summary_failed; unknown id: not_found; both audited external_refused', async () => {
    const t = await boot();
    await expect(t.ctl.request({ type: 'handoff_summary', provider: 'claude', externalId: UUID_A })).rejects.toThrow('summary_failed');
    const s = await boot(scriptedBrainSetup());
    await expect(s.ctl.request({ type: 'handoff_summary', provider: 'claude', externalId: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d' })).rejects.toThrow('not_found');
    expect(auditOf(t.d, 'external_refused').map((e) => JSON.parse(e.detail))).toEqual([{ code: 'summary_failed' }]);
    expect(auditOf(s.d, 'external_refused').map((e) => JSON.parse(e.detail))).toEqual([{ code: 'not_found' }]);
  });

  it('one summary at a time (busy); a summarizer that throws is summary_failed', async () => {
    let release: () => void = () => {};
    const slow: BrainSetup = { ...scriptedBrainSetup(), summarize: () => new Promise<string>((r) => (release = () => r('ok'))) };
    const t = await boot(slow);
    const first = t.ctl.request({ type: 'handoff_summary', provider: 'claude', externalId: UUID_A });
    await new Promise((r) => setTimeout(r, 50));
    await expect(t.ctl.request({ type: 'handoff_summary', provider: 'claude', externalId: UUID_A })).rejects.toThrow('busy');
    release();
    expect(((await first) as HandoffSummary).summary).toBe('ok');
    const failing: BrainSetup = { ...scriptedBrainSetup(), summarize: async () => { throw new Error('claude caiu'); } };
    const f = await boot(failing);
    await expect(f.ctl.request({ type: 'handoff_summary', provider: 'claude', externalId: UUID_A })).rejects.toThrow('summary_failed');
    // the summarizer's failure released the lock too: the next one is summary_failed again, never busy
    await expect(f.ctl.request({ type: 'handoff_summary', provider: 'claude', externalId: UUID_A })).rejects.toThrow('summary_failed');
  });

  it('a failed request (not_found) releases the one-at-a-time lock on the same daemon', async () => {
    const t = await boot(scriptedBrainSetup());
    await expect(t.ctl.request({ type: 'handoff_summary', provider: 'claude', externalId: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d' })).rejects.toThrow('not_found');
    const ok = (await t.ctl.request({ type: 'handoff_summary', provider: 'claude', externalId: UUID_A })) as HandoffSummary;
    expect(ok.summary.startsWith(SCRIPTED_SUMMARY_PREFIX)).toBe(true);
  });

  it('scriptedSummarize is deterministic and bounded', async () => {
    const s = await scriptedSummarize('Usuário: x'.repeat(2000), { workDir: os.tmpdir() });
    expect(s.length).toBeLessThanOrEqual(4000);
    expect(await scriptedSummarize('Assistente: só eu', { workDir: os.tmpdir() })).toContain('Objetivo: (sem mensagem do usuário)');
  });
});
