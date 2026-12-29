import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolError } from '../../src/main/browser/controller';
import { BrowserMcpServer, type BrowserTools, type PcTools } from '../../src/main/browser/mcp-server';

const browserTools = (): BrowserTools => ({
  abrir: vi.fn(async (url: string) => ({ url, title: 'Página' })),
  ver: vi.fn(async () => ({ png: 'UE5H', largura: 1280, altura: 720, url: 'https://x.test/', title: 'X', elementos: [] })),
  clicar: vi.fn(async () => ({ clicked: true, text: 'ok' })),
  digitar: vi.fn(async () => {}),
  tecla: vi.fn(async () => {}),
  rolar: vi.fn(async () => {}),
  voltar: vi.fn(async () => ({ url: 'https://x.test/', moved: true })),
});

const pcTools = (): PcTools => ({
  ver: vi.fn(async () => ({
    jpg: 'SlBFRw==',
    largura: 1280,
    altura: 720,
    tela: 1,
    telas: 1,
    janela: { title: 'Bloco', proc: 'notepad' },
    elementos: [{ n: 1, papel: 'botão', nome: 'OK', x: 1, y: 2, w: 3, h: 4 }],
    semLista: false,
  })),
  clicar: vi.fn(async () => ({ clicked: true, text: 'Cliquei em «OK».' })),
  digitar: vi.fn(async () => {}),
  preencher: vi.fn(async () => {}),
  ocioso: vi.fn(async () => ({ segundos: 42, usando: false })),
  tecla: vi.fn(async () => ({ clicked: true, text: 'Apertei enter.' })),
  rolar: vi.fn(async () => {}),
  janelas: vi.fn(async () => [{ n: 1, title: 'Bloco', proc: 'notepad', min: false }]),
  focar: vi.fn(async () => 'Janela em primeiro plano.'),
});

const PC_NAMES = ['pc_clicar', 'pc_digitar', 'pc_focar', 'pc_janelas', 'pc_ocioso', 'pc_preencher', 'pc_rolar', 'pc_tecla', 'pc_ver'];
const NAV_NAMES = ['navegador_abrir', 'navegador_clicar', 'navegador_digitar', 'navegador_rolar', 'navegador_tecla', 'navegador_ver', 'navegador_voltar'];

let server: BrowserMcpServer | undefined;
let client: Client | undefined;
afterEach(async () => {
  await client?.close();
  await server?.stop();
  client = undefined;
  server = undefined;
});

async function connect(b: BrowserTools, pc?: PcTools) {
  server = new BrowserMcpServer(b, () => {}, pc);
  const ep = await server.start();
  client = new Client({ name: 'test', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(ep.url), { requestInit: { headers: { authorization: `Bearer ${ep.token}` } } }));
  return client;
}
type Content = { type: string; data?: string; mimeType?: string; text?: string }[];

describe('Computador MCP tools', () => {
  it('lists the nine pc_* tools next to the seven navegador_* tools', async () => {
    const c = await connect(browserTools(), pcTools());
    const { tools } = await c.listTools();
    expect(tools.map((x) => x.name).sort()).toEqual([...NAV_NAMES, ...PC_NAMES].sort());
    for (const x of tools.filter((t) => t.name.startsWith('pc_'))) {
      expect(x.description?.length).toBeGreaterThan(10);
      expect(JSON.stringify(x).replace(/"\$schema":"[^"]*"/, '')).not.toMatch(/https?:\/\//);
    }
  });

  it('without a PcTools it lists only the navegador tools', async () => {
    const c = await connect(browserTools());
    const { tools } = await c.listTools();
    expect(tools.map((x) => x.name).sort()).toEqual(NAV_NAMES);
  });

  it('pc_ver returns a JPEG image and the text listing', async () => {
    const pc = pcTools();
    const c = await connect(browserTools(), pc);
    const r = await c.callTool({ name: 'pc_ver', arguments: { tela: 1 } });
    const content = r.content as Content;
    expect(content[0]).toMatchObject({ type: 'image', data: 'SlBFRw==', mimeType: 'image/jpeg' });
    expect(content[1]!.text).toContain('[1] botão «OK» x=1 y=2 3x4');
    expect(pc.ver).toHaveBeenCalledWith(1, undefined);
    await c.callTool({ name: 'pc_ver', arguments: {} });
    expect(pc.ver).toHaveBeenLastCalledWith(undefined, undefined);
    await c.callTool({ name: 'pc_ver', arguments: { janela: 2 } });
    expect(pc.ver).toHaveBeenLastCalledWith(undefined, 2);
  });

  it('pc_ver with print:false returns only the text listing (no image tokens)', async () => {
    const c = await connect(browserTools(), pcTools());
    const r = await c.callTool({ name: 'pc_ver', arguments: { print: false } });
    const content = r.content as Content;
    expect(content).toHaveLength(1);
    expect(content[0]).toMatchObject({ type: 'text' });
    expect(content[0]!.text).toContain('[1] botão «OK»');
  });

  it('pc_clicar: valid args reach the tool; invalid args are isError and never reach it; a cancelled click is isError', async () => {
    const pc = pcTools();
    const c = await connect(browserTools(), pc);
    const ok = await c.callTool({ name: 'pc_clicar', arguments: { n: 1, final: true } });
    expect(ok.isError).toBeFalsy();
    expect(pc.clicar).toHaveBeenCalledWith({ n: 1, final: true });

    for (const args of [{ x: 5 }, {}, { n: 1, x: 2, y: 3 }]) {
      const bad = await c.callTool({ name: 'pc_clicar', arguments: args });
      expect(bad.isError, JSON.stringify(args)).toBe(true);
    }
    expect(pc.clicar).toHaveBeenCalledTimes(1);

    (pc.clicar as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ clicked: false, text: 'NÃO FEITO. O usuário cancelou.' });
    const cancelled = await c.callTool({ name: 'pc_clicar', arguments: { n: 2 } });
    expect(cancelled.isError).toBe(true);
    expect((cancelled.content as Content)[0]!.text).toMatch(/^NÃO FEITO/);
  });

  it('pc_tecla, pc_digitar, pc_rolar, pc_janelas and pc_focar pass their arguments through', async () => {
    const pc = pcTools();
    const c = await connect(browserTools(), pc);
    await c.callTool({ name: 'pc_tecla', arguments: { nome: 'ctrl+l', vezes: 2 } });
    expect(pc.tecla).toHaveBeenCalledWith('ctrl+l', 2, undefined);
    await c.callTool({ name: 'pc_digitar', arguments: { texto: 'oi' } });
    expect(pc.digitar).toHaveBeenCalledWith('oi');
    await c.callTool({ name: 'pc_rolar', arguments: { direcao: 'baixo', quantidade: 2, x: 5, y: 6 } });
    expect(pc.rolar).toHaveBeenCalledWith('baixo', 2, 5, 6);
    const j = await c.callTool({ name: 'pc_janelas', arguments: {} });
    expect((j.content as Content)[0]!.text).toContain('[1] «Bloco» (notepad)');
    const f = await c.callTool({ name: 'pc_focar', arguments: { n: 1 } });
    expect((f.content as Content)[0]!.text).toBe('Janela em primeiro plano.');
    expect(pc.focar).toHaveBeenCalledWith(1);

    // invalid: rolar with x but no y, digitar empty, focar without n
    expect((await c.callTool({ name: 'pc_rolar', arguments: { direcao: 'baixo', x: 5 } })).isError).toBe(true);
    expect((await c.callTool({ name: 'pc_digitar', arguments: { texto: '' } })).isError).toBe(true);
    expect((await c.callTool({ name: 'pc_focar', arguments: {} })).isError).toBe(true);
    expect(pc.rolar).toHaveBeenCalledTimes(1);
    expect(pc.digitar).toHaveBeenCalledTimes(1);
    expect(pc.focar).toHaveBeenCalledTimes(1);
  });

  it('pc_preencher passes n and texto through and rejects bad input; pc_ocioso reports the seconds', async () => {
    const pc = pcTools();
    const c = await connect(browserTools(), pc);
    expect((await c.callTool({ name: 'pc_preencher', arguments: { n: 3, texto: 'Maria' } })).isError).toBeFalsy();
    expect(pc.preencher).toHaveBeenCalledWith(3, 'Maria');
    expect((await c.callTool({ name: 'pc_preencher', arguments: { n: 3, texto: '' } })).isError).toBe(true);
    expect((await c.callTool({ name: 'pc_preencher', arguments: { texto: 'x' } })).isError).toBe(true);
    expect(pc.preencher).toHaveBeenCalledTimes(1);
    const o = await c.callTool({ name: 'pc_ocioso', arguments: {} });
    expect((o.content as Content)[0]!.text).toMatch(/há 42 s/);
    expect((o.content as Content)[0]!.text).toMatch(/não está usando/);
  });

  it('a ToolError shows its message; any other error is a generic Portuguese sentence', async () => {
    const pc = pcTools();
    const c = await connect(browserTools(), pc);
    (pc.digitar as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new ToolError('O Jarbas não digita em cmd.'));
    const a = await c.callTool({ name: 'pc_digitar', arguments: { texto: 'x' } });
    expect(a.isError).toBe(true);
    expect((a.content as Content)[0]!.text).toBe('O Jarbas não digita em cmd.');

    (pc.ver as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('C:\\secret\\path exploded'));
    const b = await c.callTool({ name: 'pc_ver', arguments: {} });
    expect(b.isError).toBe(true);
    expect((b.content as Content)[0]!.text).not.toContain('secret');
    expect((b.content as Content)[0]!.text).toMatch(/falhou/);
  });
});

describe('Computador MCP: pc_tela (experimental Windows-MCP engine only)', () => {
  const withEngine = (motor: 'jarbas' | 'windows-mcp'): PcTools => ({ ...pcTools(), motor: () => motor, tela: vi.fn(async () => ({ data: 'UE5H', mimeType: 'image/png', text: 'Print da tela (Windows-MCP).' })) });

  it('is listed only while the engine is windows-mcp (the server is rebuilt per request, so a setting change shows at once)', async () => {
    const c1 = await connect(browserTools(), withEngine('jarbas'));
    expect((await c1.listTools()).tools.map((x) => x.name)).not.toContain('pc_tela');
    await client?.close();
    await server?.stop();
    const c2 = await connect(browserTools(), withEngine('windows-mcp'));
    expect((await c2.listTools()).tools.map((x) => x.name).sort()).toEqual([...NAV_NAMES, ...PC_NAMES, 'pc_tela'].sort());
  });

  it('returns an image block plus a short text; an engine error is isError', async () => {
    const pc = withEngine('windows-mcp');
    const c = await connect(browserTools(), pc);
    const r = await c.callTool({ name: 'pc_tela', arguments: {} });
    const content = r.content as Content;
    expect(content[0]).toMatchObject({ type: 'image', data: 'UE5H', mimeType: 'image/png' });
    expect(content[1]!.text).toContain('Print da tela');
    (pc.tela as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new ToolError('sem motor'));
    const bad = await c.callTool({ name: 'pc_tela', arguments: {} });
    expect(bad.isError).toBe(true);
  });

  it('pc_ver of the experimental engine sends a PNG print and a note travels in the text; pc_digitar appends the engine note', async () => {
    const pc = withEngine('windows-mcp');
    (pc.ver as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ jpg: 'UE5H', mime: 'image/png', motor: 'windows-mcp', nota: 'NOTA-DO-MOTOR', largura: 1920, altura: 1080, tela: 1, telas: 0, janela: { title: 'B', proc: 'p' }, elementos: [{ n: 1, papel: 'botão', nome: 'OK', x: 5, y: 6 }], semLista: false });
    (pc.digitar as ReturnType<typeof vi.fn>).mockResolvedValueOnce('AVISO-DO-MOTOR');
    const c = await connect(browserTools(), pc);
    const v = await c.callTool({ name: 'pc_ver', arguments: {} });
    const content = v.content as Content;
    expect(content[0]).toMatchObject({ type: 'image', mimeType: 'image/png' });
    expect(content[1]!.text).toContain('NOTA-DO-MOTOR');
    expect(content[1]!.text).toContain('[1] botão «OK» x=5 y=6');
    const d = await c.callTool({ name: 'pc_digitar', arguments: { texto: 'oi' } });
    expect((d.content as Content)[0]!.text).toContain('AVISO-DO-MOTOR');
  });
});
