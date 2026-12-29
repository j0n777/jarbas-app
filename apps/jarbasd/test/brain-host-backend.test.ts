import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BrainStartError } from '@jarbas/brain';
import type { ServerMessage } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { BrainHost, type BrainHostOptions, NEW_CONVERSATION_NOTICE } from '../src/brain-host';
import { BrainCredential } from '../src/mcp-route';
import { FakeBrain } from './helpers/fake-brain';

const SID = '2f0e3c1a-0b7d-4a8e-9a39-3f7a3c0d9b11';
const SID2 = '7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f';
const dirs: string[] = [];
const hosts: BrainHost[] = [];
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function host(opts: Partial<BrainHostOptions> & { saved?: string | undefined; onCreate?: (b: FakeBrain, n: number) => void } = {}) {
  const { saved: initial, onCreate, ...rest } = opts;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-host-backend-'));
  dirs.push(dataDir);
  const brains: FakeBrain[] = [];
  const pushes: ServerMessage[] = [];
  const audits: string[] = [];
  let saved: string | undefined = 'saved' in opts ? initial : SID;
  const h = new BrainHost({
    dataDir,
    createProvider: (cfg) => {
      const b = new FakeBrain(cfg);
      onCreate?.(b, brains.length);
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

const statuses = (pushes: ServerMessage[]) => pushes.filter((m): m is Extract<ServerMessage, { type: 'brain_status' }> => m.type === 'brain_status');

describe('BrainHost: a provider that says "conversation gone" from start()', () => {
  it('drops the saved id, says so with the notice (idle, never an error) and starts a fresh conversation with the same text, once', async () => {
    const { h, brains, pushes, audits, saved } = host({
      onCreate: (b, n) => {
        if (n === 0) b.failStart = new BrainStartError('conversa para retomada não encontrada', 'exited_before_init');
      },
    });
    await h.say('continua');
    expect(brains).toHaveLength(2);
    expect(brains[0]!.startedWith).toEqual({ resumeId: SID });
    expect(brains[1]!.startedWith).toEqual({});
    expect(brains[1]!.said.join('\n')).toContain('continua');
    expect(saved()).toBeUndefined();
    expect(audits.filter((a) => a === 'brain_session_reset')).toHaveLength(1);
    const notices = statuses(pushes).filter((m) => m.detail !== undefined);
    expect(notices).toEqual([{ type: 'brain_status', status: 'idle', detail: NEW_CONVERSATION_NOTICE }]);
    expect(statuses(pushes).some((m) => m.status === 'error')).toBe(false);
  });

  it('does not count as a resume failure, and a fresh start that throws it is just an error (no loop)', async () => {
    const gone = () => new BrainStartError('x', 'exited_before_init');
    const { h, brains, audits } = host({
      saved: undefined,
      onCreate: (b) => {
        b.failStart = gone();
      },
    });
    await expect(h.say('oi')).rejects.toThrow('x');
    await expect(h.say('oi de novo')).rejects.toThrow('x');
    expect(brains).toHaveLength(2);
    expect(audits).not.toContain('brain_session_reset');
  });

  it('the provider factory may be async', async () => {
    const brains: FakeBrain[] = [];
    const { h } = host({
      saved: undefined,
      createProvider: async (cfg) => {
        await new Promise((r) => setTimeout(r, 20));
        const b = new FakeBrain(cfg);
        brains.push(b);
        return b;
      },
    });
    await h.say('oi');
    expect(brains).toHaveLength(1);
    expect(brains[0]!.said.join('\n')).toContain('oi');
  });

  it('a factory that rejects (no key, say) fails the text with its message and leaves no config or credential behind', async () => {
    const credential = new BrainCredential();
    const { h } = host({
      saved: undefined,
      credential,
      createProvider: async () => {
        throw new Error('falta a chave da API');
      },
    });
    await expect(h.say('oi')).rejects.toThrow('falta a chave da API');
    expect(credential.verify('x')).toBe(false);
    expect(fs.existsSync(h.mcpConfigPath)).toBe(false);
  });
});

describe('BrainHost: backend revision', () => {
  it('an idle brain started under another backend is replaced and its conversation resumed', async () => {
    let backend = 'api:openai:m1';
    const { h, brains, pushes } = host({ backend: () => backend, saved: undefined });
    await h.say('um');
    brains[0]!.sid = SID2;
    brains[0]!.emit({ type: 'status', status: 'idle' });
    backend = 'api:openai:m2';
    await h.modelChanged();
    expect(brains[0]!.stopped).toBe(1);
    expect(statuses(pushes).some((m) => m.status === 'stopped')).toBe(true);
    await h.say('dois');
    expect(brains).toHaveLength(2);
    expect(brains[1]!.startedWith).toEqual({ resumeId: SID2 });
  });

  it('a brain in the middle of a turn finishes it on the old backend; the next text restarts it', async () => {
    let backend = 'a';
    const { h, brains } = host({ backend: () => backend, saved: undefined });
    await h.say('longa');
    backend = 'b';
    await h.modelChanged();
    expect(brains[0]!.stopped).toBe(0);
    brains[0]!.sid = SID2;
    brains[0]!.emit({ type: 'text', text: 'pronto', final: true });
    brains[0]!.emit({ type: 'status', status: 'idle' });
    await h.say('proxima');
    expect(brains[0]!.stopped).toBe(1);
    expect(brains).toHaveLength(2);
    expect(brains[1]!.startedWith).toEqual({ resumeId: SID2 });
  });

  it('the same backend never restarts; a backend() that throws reads as unchanged-empty without breaking the brain', async () => {
    const { h, brains } = host({ backend: () => 'same', saved: undefined });
    await h.say('um');
    brains[0]!.emit({ type: 'status', status: 'idle' });
    await h.modelChanged();
    await h.say('dois');
    expect(brains).toHaveLength(1);
    expect(brains[0]!.stopped).toBe(0);

    let throwing = false;
    const t = host({
      saved: undefined,
      backend: () => {
        if (throwing) throw new Error('boom');
        return 'x';
      },
    });
    await t.h.say('um');
    t.brains[0]!.emit({ type: 'status', status: 'idle' });
    throwing = true;
    await t.h.modelChanged();
    await t.h.say('dois');
    expect(t.brains.length).toBeLessThanOrEqual(2);
  });
});
