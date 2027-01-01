import { describe, expect, it } from 'vitest';
import { createApi } from '../src/api';

const answering = (status: number, body: unknown) => createApi((async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch);

describe('a refusal on the phone', () => {
  it('shows the reason the PC gave, cut and as plain text', async () => {
    await expect(answering(409, { error: 'bad_request', message: 'o agente está ocupado.' }).say('oi')).rejects.toThrow('O agente está ocupado.');
    await expect(answering(409, { error: 'bad_request', message: 'x'.repeat(900) }).say('oi')).rejects.toThrow(/^Xx{299}$/);
  });

  it('falls back to its own sentence without a usable reason', async () => {
    for (const message of [undefined, '', 7, { a: 1 }]) await expect(answering(403, { error: 'pc_only', message }).say('oi')).rejects.toThrow('Esse só no PC.');
  });
});
