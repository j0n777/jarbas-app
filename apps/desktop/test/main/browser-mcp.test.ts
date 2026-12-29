import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserMcpServer, type BrowserTools, describeVer } from '../../src/main/browser/mcp-server';

const tools = (): BrowserTools => ({
  abrir: vi.fn(async (url: string) => ({ url, title: 'Página' })),
  ver: vi.fn(async () => ({ png: 'UE5H', largura: 1280, altura: 720, url: 'https://x.test/', title: 'X', elementos: [{ n: 1, papel: 'button', nome: 'Curtir', x: 10, y: 20, w: 30, h: 40 }] })),
  clicar: vi.fn(async () => ({ clicked: true, text: 'Cliquei em «Curtir».' })),
  digitar: vi.fn(async () => {}),
  tecla: vi.fn(async () => {}),
  rolar: vi.fn(async () => {}),
  voltar: vi.fn(async () => ({ url: 'https://x.test/', moved: true })),
});

let server: BrowserMcpServer | undefined;
afterEach(async () => {
  await server?.stop();
  server = undefined;
});

async function start(t: BrowserTools) {
  server = new BrowserMcpServer(t, () => {});
  return server.start();
}

describe('Navegador MCP server', () => {
  it('listens on loopback with a random 128-bit token', async () => {
    const ep = await start(tools());
    expect(ep.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(ep.token).toMatch(/^[0-9a-f]{32}$/);
    expect(server?.endpoint()).toEqual(ep);
  });

  it('answers 401 to a request without the right Bearer, before any MCP handling', async () => {
    const t = tools();
    const ep = await start(t);
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'navegador_abrir', arguments: { url: 'x.com' } } });
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    for (const auth of [undefined, 'Bearer nope', `Bearer ${ep.token}x`, ep.token]) {
      const r = await fetch(ep.url, { method: 'POST', headers: { ...headers, ...(auth ? { authorization: auth } : {}) }, body });
      expect(r.status).toBe(401);
    }
    expect((await fetch(ep.url, { method: 'GET', headers: { authorization: 'Bearer nope' } })).status).toBe(401);
    expect(t.abrir).not.toHaveBeenCalled();
  });

  it('after stop() the endpoint is gone', async () => {
    await start(tools());
    await server?.stop();
    expect(server?.endpoint()).toBeUndefined();
  });

  it('lists the seven tools with Portuguese descriptions and no literal URL, and runs them', async () => {
    const t = tools();
    const ep = await start(t);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(ep.url), { requestInit: { headers: { authorization: `Bearer ${ep.token}` } } }));
    try {
      const { tools: listed } = await client.listTools();
      expect(listed.map((x) => x.name).sort()).toEqual(['navegador_abrir', 'navegador_clicar', 'navegador_digitar', 'navegador_rolar', 'navegador_tecla', 'navegador_ver', 'navegador_voltar']);
      for (const x of listed) {
        expect(x.description?.length).toBeGreaterThan(10);
        // the descriptions (tool and fields) carry no literal URL; the schema's own $schema marker is not one of them
        expect(JSON.stringify(x).replace(/"\$schema":"[^"]*"/, '')).not.toMatch(/https?:\/\//);
      }

      const ver = await client.callTool({ name: 'navegador_ver', arguments: {} });
      const c = ver.content as { type: string; data?: string; mimeType?: string; text?: string }[];
      expect(c[0]).toMatchObject({ type: 'image', data: 'UE5H', mimeType: 'image/png' });
      expect(c[1]!.text).toContain('[1] button «Curtir» x=10 y=20 30x40');

      const click = await client.callTool({ name: 'navegador_clicar', arguments: { n: 1 } });
      expect(click.isError).toBeFalsy();
      expect(t.clicar).toHaveBeenCalledWith({ n: 1 });

      // a cancelled final click is reported as not done
      (t.clicar as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ clicked: false, text: 'NÃO CLICADO. O usuário clicou em Cancelar.' });
      const cancelled = await client.callTool({ name: 'navegador_clicar', arguments: { n: 2, final: true } });
      expect(cancelled.isError).toBe(true);
      expect((cancelled.content as { text: string }[])[0]!.text).toMatch(/^NÃO CLICADO/);

      // bad input never reaches the tool
      const bad = await client.callTool({ name: 'navegador_clicar', arguments: { x: 5 } });
      expect(bad.isError).toBe(true);
      expect(t.clicar).toHaveBeenCalledTimes(2);

      await client.callTool({ name: 'navegador_abrir', arguments: { url: 'instagram.com' } });
      expect(t.abrir).toHaveBeenCalledWith('instagram.com');
      await client.callTool({ name: 'navegador_rolar', arguments: { direcao: 'baixo', quantidade: 2 } });
      expect(t.rolar).toHaveBeenCalledWith('baixo', 2);
    } finally {
      await client.close();
    }
  });

  it('describeVer says where the page is and lists every element', () => {
    const text = describeVer({ png: '', largura: 1, altura: 1, url: 'https://x.test/', title: '', elementos: [] });
    expect(text).toContain('(sem título) — https://x.test/');
    expect(text).toContain('Nenhum elemento clicável');
  });
});
