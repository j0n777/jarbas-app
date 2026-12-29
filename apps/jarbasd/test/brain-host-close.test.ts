import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSystemPrompt, CLOSING_TURN_TEXT, JARBAS_SYSTEM_PROMPT, MAX_SYSTEM_PROMPT } from '@jarbas/brain';
import type { ServerMessage } from '@jarbas/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrainHost, type BrainHostOptions, NEW_CONVERSATION_NOTICE } from '../src/brain-host';
import { BrainCredential } from '../src/mcp-route';
import { FAKE_SUMMARY, FakeBrain } from './helpers/fake-brain';

const SID = '2f0e3c1a-0b7d-4a8e-9a39-3f7a3c0d9b11';
const dirs: string[] = [];
const hosts: BrainHost[] = [];
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function host(opts: Partial<BrainHostOptions> & { saved?: string | undefined; silent?: boolean } = {}) {
  const { saved: initial, silent, ...rest } = opts;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-host-'));
  dirs.push(dataDir);
  const brains: FakeBrain[] = [];
  const pushes: ServerMessage[] = [];
  const audits: string[] = [];
  let saved: string | undefined = 'saved' in opts ? initial : SID;
  const h = new BrainHost({
    dataDir,
    createProvider: (cfg) => {
      const b = new FakeBrain(cfg);
      if (silent) b.closingAnswer = undefined;
      brains.push(b);
      return b;
    },
    credential: new BrainCredential(),
    mcpUrl: () => 'http://127.0.0.1:1/mcp',
    session: { get: () => saved, set: (id) => void (saved = id), clear: () => void (saved = undefined) },
    broadcast: (m) => pushes.push(m),
    audit: (_actor, action) => audits.push(action),
    onBrainGone: () => {},
    log: () => {},
    ...rest,
  });
  hosts.push(h);
  return { h, brains, pushes, audits, saved: () => saved };
}

/** A FakeBrain whose start() only returns once `release()` is called. */
class SlowStartBrain extends FakeBrain {
  release!: () => void;
  readonly gate = new Promise<void>((r) => (this.release = r));
  override async start(opts: { resumeId?: string }): Promise<void> {
    await this.gate;
    return super.start(opts);
  }
}

describe('BrainHost.closeConversation (spec 3M §2.2)', () => {
  it('resumes the saved conversation for the closing turn, captures the summary without relaying it, and stops', async () => {
    const { h, brains, pushes, audits } = host();
    expect(await h.closeConversation(CLOSING_TURN_TEXT, 5000)).toBe(FAKE_SUMMARY);
    expect(brains).toHaveLength(1);
    expect(brains[0]!.startedWith).toEqual({ resumeId: SID });
    expect(brains[0]!.said).toEqual([CLOSING_TURN_TEXT]);
    expect(brains[0]!.stopped).toBe(1);
    expect(pushes.some((m) => m.type === 'brain_message')).toBe(false);
    expect(audits).toContain('brain_closing_turn');
  });

  it('waits for the turn in flight before sending the closing text', async () => {
    const { h, brains } = host();
    await h.say('primeira');
    const closing = h.closeConversation(CLOSING_TURN_TEXT, 5000);
    await new Promise((r) => setTimeout(r, 20));
    expect(brains[0]!.said).toEqual(['primeira']);
    brains[0]!.emit({ type: 'text', text: 'resposta', final: true });
    brains[0]!.emit({ type: 'status', status: 'idle' });
    expect(await closing).toBe(FAKE_SUMMARY);
    expect(brains[0]!.said).toEqual(['primeira', CLOSING_TURN_TEXT]);
  });

  it('a brain that never answers: resolves undefined at the deadline, and the brain is still stopped', async () => {
    const { h, brains } = host({ silent: true });
    const t0 = Date.now();
    expect(await h.closeConversation(CLOSING_TURN_TEXT, 150)).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(brains[0]!.stopped).toBe(1);
  });

  it('a failure during the closing turn resolves undefined', async () => {
    const { h, brains } = host({ silent: true });
    const closing = h.closeConversation(CLOSING_TURN_TEXT, 5000);
    await vi.waitFor(() => expect(brains[0]?.said).toEqual([CLOSING_TURN_TEXT]));
    brains[0]!.emit({ type: 'status', status: 'error', reason: 'turn_failed', detail: 'falhou' });
    expect(await closing).toBeUndefined();
  });

  it('without a running brain nor a saved conversation there is nothing to close', async () => {
    const { h, brains } = host({ saved: undefined });
    expect(await h.closeConversation(CLOSING_TURN_TEXT, 5000)).toBeUndefined();
    expect(brains).toHaveLength(0);
  });

  it('the deadline covers a resume start that never completes; the brain is stopped', async () => {
    const brains: SlowStartBrain[] = [];
    const { h } = host({
      createProvider: (cfg) => {
        const b = new SlowStartBrain(cfg);
        brains.push(b);
        return b;
      },
    });
    const t0 = Date.now();
    expect(await h.closeConversation(CLOSING_TURN_TEXT, 150)).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(brains).toHaveLength(1);
    expect(brains[0]!.stopped).toBe(1);
    expect(brains[0]!.said).toEqual([]);
    brains[0]!.release();
  });

  it('the deadline covers waiting behind another start in the queue', async () => {
    const brains: SlowStartBrain[] = [];
    const { h } = host({
      createProvider: (cfg) => {
        const b = new SlowStartBrain(cfg);
        brains.push(b);
        return b;
      },
    });
    const saying = h.say('oi').catch((err: unknown) => err);
    await vi.waitFor(() => expect(brains).toHaveLength(1));
    const t0 = Date.now();
    expect(await h.closeConversation(CLOSING_TURN_TEXT, 150)).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(1000);
    // once the stuck start completes, the late closing task still stops that brain
    brains[0]!.release();
    await saying;
    await vi.waitFor(() => expect(brains[0]!.stopped).toBe(1));
    expect(brains[0]!.said).not.toContain(CLOSING_TURN_TEXT);
  });

  it('two texts answered by a single result (merged): fails safe at the deadline, a later answer is still relayed', async () => {
    const { h, brains, pushes } = host();
    await h.say('primeira');
    await h.say('segunda');
    brains[0]!.emit({ type: 'text', text: 'resposta às duas', final: true });
    brains[0]!.emit({ type: 'status', status: 'idle' });
    const closing = h.closeConversation(CLOSING_TURN_TEXT, 300);
    await new Promise((r) => setTimeout(r, 50));
    // something still answering the second text before the deadline goes to the clients, as any answer
    brains[0]!.emit({ type: 'text', text: 'mais sobre a segunda', final: false });
    const t0 = Date.now();
    expect(await closing).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(brains[0]!.said).toEqual(['primeira', 'segunda']); // the closing text never went out
    expect(brains[0]!.stopped).toBe(1);
    const relayed = pushes.filter((m) => m.type === 'brain_message').map((m) => (m as { text: string }).text);
    expect(relayed).toEqual(['resposta às duas', 'mais sobre a segunda']);
  });

  it('two texts answered by two results: the closing text waits for both, the summary is its own answer', async () => {
    const { h, brains, pushes } = host();
    await h.say('primeira');
    await h.say('segunda');
    const closing = h.closeConversation(CLOSING_TURN_TEXT, 5000);
    await new Promise((r) => setTimeout(r, 20));
    brains[0]!.emit({ type: 'text', text: 'resposta 1', final: true });
    brains[0]!.emit({ type: 'status', status: 'idle' });
    await new Promise((r) => setTimeout(r, 20));
    expect(brains[0]!.said).toEqual(['primeira', 'segunda']);
    brains[0]!.emit({ type: 'text', text: 'resposta 2', final: true });
    brains[0]!.emit({ type: 'status', status: 'idle' });
    expect(await closing).toBe(FAKE_SUMMARY);
    expect(brains[0]!.said).toEqual(['primeira', 'segunda', CLOSING_TURN_TEXT]);
    const relayed = pushes.filter((m) => m.type === 'brain_message').map((m) => (m as { text: string }).text);
    expect(relayed).toEqual(['resposta 1', 'resposta 2']);
  });

  it('a stale result after the closing text (an earlier turn) is relayed, is not the summary and does not clear the taint', async () => {
    let ends = 0;
    const { h, brains, pushes } = host({ silent: true, onTurnEnd: () => void ends++ });
    await h.say('primeira');
    // white-box: let the closing text go out while that turn is still counted (unreachable through the public API,
    // which waits for every counted turn first) to exercise the accounting that protects the capture
    (h as unknown as { waitTurns: () => Promise<boolean> }).waitTurns = async () => true;
    const closing = h.closeConversation(CLOSING_TURN_TEXT, 5000);
    await vi.waitFor(() => expect(brains[0]!.said).toEqual(['primeira', CLOSING_TURN_TEXT]));
    expect(ends).toBe(0); // an earlier turn is pending: the taint is kept
    expect(h.inClosingTurn()).toBe(false);
    brains[0]!.emit({ type: 'text', text: 'resposta atrasada', final: true });
    brains[0]!.emit({ type: 'status', status: 'idle' });
    expect(ends).toBe(0);
    expect(h.inClosingTurn()).toBe(true);
    brains[0]!.emit({ type: 'text', text: 'RESUMO', final: true });
    brains[0]!.emit({ type: 'status', status: 'idle' });
    expect(await closing).toBe('RESUMO');
    expect(ends).toBeGreaterThan(0);
    const relayed = pushes.filter((m) => m.type === 'brain_message').map((m) => (m as { text: string }).text);
    expect(relayed).toEqual(['resposta atrasada']);
  });

  it('the closing turn consumes its own place in the origins FIFO: it never shifts the origin of a real turn', async () => {
    const { h, brains, pushes } = host({ silent: true });
    await h.say('primeira');
    brains[0]!.emit({ type: 'status', status: 'idle' });
    const closing = h.closeConversation(CLOSING_TURN_TEXT, 5000);
    await vi.waitFor(() => expect(brains[0]!.said).toEqual(['primeira', CLOSING_TURN_TEXT]));
    // white-box (say() queues behind the closing task, so a real text cannot get in here): a spoken text is handed to the
    // provider while the closing turn is still running; the closing result comes first, then that turn's own
    const priv = h as unknown as { current: unknown; deliver(b: unknown, text: string, origin: string): Promise<void> };
    await priv.deliver(priv.current, '[sistema Jarbas: canal voz · x]\nconversa de outra pessoa', 'voice');
    brains[0]!.emit({ type: 'text', text: 'RESUMO', final: true });
    brains[0]!.emit({ type: 'status', status: 'idle' });
    // same tick (the closing promise has not resumed yet, the instance is still live): the spoken turn answers silence
    brains[0]!.emit({ type: 'text', text: '<silencio/>', final: true });
    brains[0]!.emit({ type: 'status', status: 'idle' });
    expect(await closing).toBe('RESUMO');
    expect(pushes.filter((m) => m.type === 'brain_message')).toEqual([{ type: 'brain_message', text: '', final: true, silent: true }]);
  });

  it('inClosingTurn() is true only while the closing turn itself runs', async () => {
    const { h, brains } = host({ silent: true });
    await h.say('oi');
    expect(h.inClosingTurn()).toBe(false);
    const closing = h.closeConversation(CLOSING_TURN_TEXT, 5000);
    await new Promise((r) => setTimeout(r, 20));
    expect(h.inClosingTurn()).toBe(false); // still waiting for the turn in flight
    brains[0]!.emit({ type: 'status', status: 'idle' });
    await vi.waitFor(() => expect(h.inClosingTurn()).toBe(true));
    brains[0]!.emit({ type: 'text', text: 'RESUMO', final: true });
    expect(await closing).toBe('RESUMO');
    expect(h.inClosingTurn()).toBe(false);
  });

  it('a vanished conversation during the closing turn is not recovered into a fresh one', async () => {
    const { h, brains, pushes, saved } = host({ silent: true });
    const closing = h.closeConversation(CLOSING_TURN_TEXT, 5000);
    await vi.waitFor(() => expect(brains[0]?.said).toEqual([CLOSING_TURN_TEXT]));
    brains[0]!.emit({ type: 'status', status: 'error', reason: 'exited_before_init', detail: 'sumiu' });
    expect(await closing).toBeUndefined();
    await new Promise((r) => setTimeout(r, 20));
    expect(brains).toHaveLength(1);
    expect(brains[0]!.stopped).toBe(1);
    expect(pushes.some((m) => m.type === 'brain_status' && m.detail === NEW_CONVERSATION_NOTICE)).toBe(false);
    expect(saved()).toBeUndefined();
  });

  it('the turn taint is cleared before the closing text is delivered', async () => {
    let ends = 0;
    const endsAtSay: number[] = [];
    const { h } = host({
      onTurnEnd: () => void ends++,
      createProvider: (cfg) => {
        const b = new FakeBrain(cfg);
        const say = b.say.bind(b);
        b.say = (text) => {
          endsAtSay.push(ends);
          return say(text);
        };
        return b;
      },
    });
    expect(await h.closeConversation(CLOSING_TURN_TEXT, 5000)).toBe(FAKE_SUMMARY);
    expect(endsAtSay).toEqual([1]);
  });
});

describe('BrainHost — Plan 3M-1 hooks', () => {
  it('the opening pack goes with the first text of a fresh conversation only', async () => {
    const fresh = host({ saved: undefined, openingPack: () => 'PACOTE' });
    await fresh.h.say('oi');
    await fresh.h.say('tudo bem?');
    expect(fresh.brains[0]!.startedWith).toEqual({});
    expect(fresh.brains[0]!.said).toEqual(['PACOTE\n\noi', 'tudo bem?']);
    const resumed = host({ openingPack: () => 'PACOTE' });
    await resumed.h.say('oi');
    expect(resumed.brains[0]!.said).toEqual(['oi']);
    const empty = host({ saved: undefined, openingPack: () => undefined });
    await empty.h.say('oi');
    expect(empty.brains[0]!.said).toEqual(['oi']);
  });

  it('the channel marker is the very first line of a fresh conversation too: the pack goes after it', async () => {
    const { h, brains } = host({ saved: undefined, openingPack: () => 'PACOTE' });
    await h.say('oi', 'voice');
    await h.say('tudo bem?');
    const [first, second] = brains[0]!.saidRaw;
    expect(first!.split('\n')[0]).toMatch(/^\[sistema Jarbas: canal voz · /);
    expect(first!.split('\n').slice(1).join('\n')).toBe('PACOTE\n\noi');
    expect(second!.split('\n')[0]).toMatch(/^\[sistema Jarbas: canal texto · /);
  });

  it('starts the provider with systemPrompt(); usage goes to onUsage; turn ends to onTurnEnd', async () => {
    const usages: number[] = [];
    let ends = 0;
    const { h, brains } = host({ onUsage: (n) => usages.push(n), onTurnEnd: () => void ends++, systemPrompt: () => 'PROMPT COM ALMA' });
    await h.say('oi');
    expect(brains[0]!.cfg.systemPrompt).toBe('PROMPT COM ALMA');
    brains[0]!.emit({ type: 'usage', contextTokens: 1234 });
    brains[0]!.emit({ type: 'status', status: 'idle' });
    expect(usages).toEqual([1234]);
    expect(ends).toBe(1);
  });

  it('an Alma that makes the prompt too long (NFKC expansion) falls back to the base prompt, audited without text', async () => {
    const prompt = buildSystemPrompt('ﷺ'.repeat(2000));
    expect(prompt.length).toBeGreaterThan(MAX_SYSTEM_PROMPT);
    const { h, brains, audits } = host({ systemPrompt: () => prompt });
    await h.say('oi');
    expect(brains[0]!.cfg.systemPrompt).toBe(JARBAS_SYSTEM_PROMPT);
    expect(audits).toContain('brain_soul_too_long');
    expect(audits).not.toContain('brain_system_prompt_invalid');
  });

  it('an empty or throwing prompt builder falls back to the base prompt, audited with its own reason', async () => {
    const details: Record<string, unknown>[] = [];
    const audit = (_actor: string, action: string, detail: Record<string, unknown>) => {
      if (action === 'brain_system_prompt_invalid') details.push(detail);
    };
    const failing = host({
      audit,
      systemPrompt: () => {
        throw new Error('alma ilegível');
      },
    });
    await failing.h.say('oi');
    expect(failing.brains[0]!.cfg.systemPrompt).toBe(JARBAS_SYSTEM_PROMPT);
    const empty = host({ audit, systemPrompt: () => '' });
    await empty.h.say('oi');
    expect(empty.brains[0]!.cfg.systemPrompt).toBe(JARBAS_SYSTEM_PROMPT);
    expect(details).toEqual([{ reason: 'build_failed' }, { reason: 'empty' }]);
  });

  it('forget stops the brain and clears the saved conversation, without a closing turn', async () => {
    const { h, brains, saved } = host();
    await h.say('oi');
    await h.forget();
    expect(brains[0]!.stopped).toBe(1);
    expect(brains[0]!.said).toEqual(['oi']);
    expect(saved()).toBeUndefined();
  });
});
