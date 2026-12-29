import { describe, expect, it } from 'vitest';
import { ClientMessage, MCP_RESERVED_SLUGS } from '../src';

const ok = { type: 'browser_endpoint_set', reqId: 'r1', url: 'http://127.0.0.1:5123/mcp', token: '0123456789abcdef0123456789abcdef' };

describe('browser_endpoint_set', () => {
  it('accepts a url and a 32-hex token', () => {
    expect(ClientMessage.safeParse(ok).success).toBe(true);
  });
  it('refuses a bad token, a non-url, an oversized url and extra keys', () => {
    expect(ClientMessage.safeParse({ ...ok, token: 'ABCDEF0123456789abcdef0123456789' }).success).toBe(false);
    expect(ClientMessage.safeParse({ ...ok, token: 'abc' }).success).toBe(false);
    expect(ClientMessage.safeParse({ ...ok, url: 'not a url' }).success).toBe(false);
    expect(ClientMessage.safeParse({ ...ok, url: `http://127.0.0.1:5000/${'a'.repeat(200)}` }).success).toBe(false);
    expect(ClientMessage.safeParse({ ...ok, extra: 1 }).success).toBe(false);
  });
  it('reserves the navegador slug', () => {
    expect(MCP_RESERVED_SLUGS.has('navegador')).toBe(true);
  });
});
