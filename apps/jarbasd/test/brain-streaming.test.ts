import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import type { ServerMessage } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import { connect, type TestClient } from './helpers/client';
import { FakeBrain } from './helpers/fake-brain';

const dirs: string[] = [];
const daemons: RunningDaemon[] = [];
const clients: TestClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const d of daemons.splice(0)) await d.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function boot() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-brainstream-'));
  dirs.push(dataDir);
  const brains: FakeBrain[] = [];
  const d = await startDaemon({
    dataDir,
    factories: { pty: new FakeAdapterFactory({ echo: true }) },
    brain: {
      createProvider: (cfg) => {
        const b = new FakeBrain(cfg);
        brains.push(b);
        return b;
      },
    },
  });
  daemons.push(d);
  const ctl = await connect(d.port, d.controlToken);
  clients.push(ctl);
  const reader = await connect(d.port, d.readToken);
  clients.push(reader);
  return { d, ctl, reader, brains };
}

const brainMessages = (ctl: TestClient) => ctl.messages.filter((m): m is Extract<ServerMessage, { type: 'brain_message' }> => m.type === 'brain_message');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const text = (t: string, final: boolean, streamed?: true) => ({ type: 'text' as const, text: t, final, ...(streamed ? { streamed } : {}) });

describe('streamed sentences of a spoken turn', () => {
  it('goes out as it arrives, never as a final; the whole block then carries how much was already delivered', async () => {
    const { ctl, brains } = await boot();
    await ctl.request({ type: 'brain_say', text: 'oi', origin: 'voice' });
    const b = brains[0]!;
    b.emit(text('Claro, vou ver isso.', false, true));
    await ctl.waitFor((m) => m.type === 'brain_message' && m.streamed === true);
    // before the end of the message: one streamed sentence, nothing final yet
    expect(brainMessages(ctl)).toEqual([{ type: 'brain_message', text: 'Claro, vou ver isso.', final: false, streamed: true }]);
    b.emit(text(' Tem duas sessões abertas.', false, true));
    const whole = 'Claro, vou ver isso. Tem duas sessões abertas. Quer que eu abra uma?';
    b.emit(text(whole, true));
    b.emit({ type: 'status', status: 'idle' });
    await ctl.waitFor((m) => m.type === 'brain_message' && m.final);
    const msgs = brainMessages(ctl);
    expect(msgs.map((m) => [m.text, m.final, m.streamed ?? false, m.spoken])).toEqual([
      ['Claro, vou ver isso.', false, true, undefined],
      [' Tem duas sessões abertas.', false, true, undefined],
      [whole, true, false, 'Claro, vou ver isso. Tem duas sessões abertas.'.length],
    ]);
  });

  it('the history keeps the whole answer once (the streamed sentences are never stored)', async () => {
    const { ctl, brains } = await boot();
    await ctl.request({ type: 'brain_say', text: 'oi', origin: 'voice' });
    const whole = 'Primeira frase pronta. Segunda frase pronta.';
    brains[0]!.emit(text('Primeira frase pronta.', false, true));
    brains[0]!.emit(text(whole, true));
    brains[0]!.emit({ type: 'status', status: 'idle' });
    await ctl.waitFor((m) => m.type === 'brain_message' && m.final);
    const page = (await ctl.request({ type: 'list_messages' })) as { messages: { role: string; text: string }[] };
    expect(page.messages.filter((m) => m.role !== 'user').map((m) => m.text)).toEqual([whole]);
  });

  it('a block with a tool in between: the non-final block carries its own share, the next one starts clean', async () => {
    const { ctl, brains } = await boot();
    await ctl.request({ type: 'brain_say', text: 'abre', origin: 'voice' });
    const b = brains[0]!;
    b.emit(text('Vou abrir a sessão agora.', false, true));
    b.emit(text('Vou abrir a sessão agora. Um instante.', false)); // the whole first block, flushed at the tool call
    b.emit({ type: 'tool', name: 'mcp__jarbas__spawn_session' });
    b.emit(text('Pronto, abri a sessão.', false, true));
    b.emit(text('Pronto, abri a sessão. Tudo certo no projeto novo.', true));
    b.emit({ type: 'status', status: 'idle' });
    await ctl.waitFor((m) => m.type === 'brain_message' && m.final);
    expect(brainMessages(ctl).map((m) => [m.text, m.final, m.streamed ?? false, m.spoken])).toEqual([
      ['Vou abrir a sessão agora.', false, true, undefined],
      ['Vou abrir a sessão agora. Um instante.', false, false, 'Vou abrir a sessão agora.'.length],
      ['Pronto, abri a sessão.', false, true, undefined],
      ['Pronto, abri a sessão. Tudo certo no projeto novo.', true, false, 'Pronto, abri a sessão.'.length],
    ]);
  });

  it('sentences that do not match the block are not claimed as spoken: the block goes out whole', async () => {
    const { ctl, brains } = await boot();
    await ctl.request({ type: 'brain_say', text: 'oi', origin: 'voice' });
    brains[0]!.emit(text('Uma frase diferente aqui.', false, true));
    brains[0]!.emit(text('Outra coisa completamente.', true));
    brains[0]!.emit({ type: 'status', status: 'idle' });
    await ctl.waitFor((m) => m.type === 'brain_message' && m.final);
    const final = brainMessages(ctl).find((m) => m.final)!;
    expect(final.spoken).toBeUndefined();
  });

  it('typed, routine and closed-turn text is never streamed (nothing there is spoken)', async () => {
    const { ctl, brains } = await boot();
    await ctl.request({ type: 'brain_say', text: 'digitado' });
    brains[0]!.emit(text('Resposta para o teclado.', false, true));
    brains[0]!.emit(text('Resposta para o teclado. Fim.', true));
    brains[0]!.emit({ type: 'status', status: 'idle' });
    await ctl.waitFor((m) => m.type === 'brain_message' && m.final);
    await ctl.request({ type: 'brain_say', text: 'rotina', origin: 'routine' });
    brains[0]!.emit(text('Resposta da rotina aqui.', false, true));
    await sleep(50);
    expect(brainMessages(ctl).filter((m) => m.streamed === true)).toEqual([]);
    expect(brainMessages(ctl).find((m) => m.final)!.spoken).toBeUndefined();
  });

  it('is control-only like every brain push: a read client never gets it', async () => {
    const { ctl, reader, brains } = await boot();
    await ctl.request({ type: 'brain_say', text: 'oi', origin: 'voice' });
    brains[0]!.emit(text('Frase para quem fala.', false, true));
    await ctl.waitFor((m) => m.type === 'brain_message' && m.streamed === true);
    await sleep(50);
    expect(brainMessages(reader)).toEqual([]);
  });
});

describe('the brain model setting', () => {
  it('defaults to sonnet, reaches the provider, persists, and rejects unknown values and read clients', async () => {
    const { d, ctl, reader, brains } = await boot();
    expect(await ctl.request({ type: 'get_brain_model' })).toBe('sonnet');
    await ctl.request({ type: 'brain_say', text: 'oi' });
    expect(brains[0]!.cfg.model).toBe('sonnet');

    await expect(ctl.request({ type: 'set_brain_model', model: 'gpt-5' } as never)).rejects.toThrow();
    await expect(reader.request({ type: 'get_brain_model' })).rejects.toThrow('forbidden');
    await expect(reader.request({ type: 'set_brain_model', model: 'haiku' })).rejects.toThrow('forbidden');

    expect(await ctl.request({ type: 'set_brain_model', model: 'haiku' })).toBe('haiku');
    expect(await ctl.request({ type: 'get_brain_model' })).toBe('haiku');
    expect(d.audit.list(1000).some((r) => r.action === 'brain_model_set' && JSON.parse(r.detail).model === 'haiku')).toBe(true);
  });

  it('an idle brain on another model is restarted at once; the next text starts it on the new model; "default" passes no model', async () => {
    const { ctl, brains } = await boot();
    await ctl.request({ type: 'brain_say', text: 'um' });
    brains[0]!.emit({ type: 'status', status: 'idle' });
    await ctl.waitFor((m) => m.type === 'brain_status' && m.status === 'idle');
    await ctl.request({ type: 'set_brain_model', model: 'haiku' });
    expect(brains[0]!.stopped).toBe(1);
    expect(brains).toHaveLength(1);
    await ctl.request({ type: 'brain_say', text: 'dois' });
    expect(brains).toHaveLength(2);
    expect(brains[1]!.cfg.model).toBe('haiku');

    brains[1]!.emit({ type: 'status', status: 'idle' });
    await ctl.request({ type: 'set_brain_model', model: 'default' });
    await ctl.request({ type: 'brain_say', text: 'tres' });
    expect(brains).toHaveLength(3);
    expect('model' in brains[2]!.cfg).toBe(false);
  });

  it('a brain in the middle of a turn is left alone; the next text restarts it once the turn is over', async () => {
    const { ctl, brains } = await boot();
    await ctl.request({ type: 'brain_say', text: 'um' }); // no idle yet: the turn is open
    await ctl.request({ type: 'set_brain_model', model: 'opus' });
    expect(brains[0]!.stopped).toBe(0);
    brains[0]!.emit({ type: 'status', status: 'idle' });
    await ctl.waitFor((m) => m.type === 'brain_status' && m.status === 'idle');
    await ctl.request({ type: 'brain_say', text: 'dois' });
    expect(brains[0]!.stopped).toBe(1);
    expect(brains).toHaveLength(2);
    expect(brains[1]!.cfg.model).toBe('opus');
  });

  it('setting the same model again does not restart anything', async () => {
    const { ctl, brains } = await boot();
    await ctl.request({ type: 'brain_say', text: 'um' });
    brains[0]!.emit({ type: 'status', status: 'idle' });
    await ctl.waitFor((m) => m.type === 'brain_status' && m.status === 'idle');
    await ctl.request({ type: 'set_brain_model', model: 'sonnet' });
    expect(brains[0]!.stopped).toBe(0);
  });
});
