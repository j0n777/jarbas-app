import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VAULT_PROMPT_LINE } from '@jarbas/brain';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import { callMcpTool } from '../src/testing/mcp-call';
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

function tmpBase(): string {
  const root = process.platform === 'win32' && fs.existsSync('E:\\') ? 'E:\\jarbas-test-tmp' : os.tmpdir();
  fs.mkdirSync(root, { recursive: true });
  const d = fs.mkdtempSync(path.join(root, 'vault-wiring-'));
  dirs.push(d);
  return d;
}
const put = (root: string, rel: string, text: string) => {
  const f = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
};

async function boot(withVault: boolean) {
  const base = tmpBase();
  const dataDir = path.join(base, 'data');
  const vaultRoot = path.join(base, 'vault');
  fs.mkdirSync(vaultRoot);
  put(vaultRoot, 'Diario/dia.md', '# Dia de chuva\ncafé com leite e pão');
  put(vaultRoot, 'Jarbas/wiki/tema.md', '---\njarbas: true\ntitulo: "Tema"\nresumo: "Um tema do vault"\n---\ncorpo');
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
    closingTurnTimeoutMs: 3000,
  });
  daemons.push(d);
  if (withVault) {
    d.vaultService.setSettings({ folder: vaultRoot });
    await d.vaultService.start();
  }
  const ctl = await connect(d.port, d.controlToken);
  await ctl.request({ type: 'set_vault_settings', settings: { memoriaAuto: 'off' } }); // these tests are about the click flow (the switch off); the grounding flow is in memory-auto.test.ts
  clients.push(ctl);
  const call = (name: string, args: unknown) => callMcpTool(path.join(dataDir, 'brain', 'mcp.json'), name, args);
  return { d, ctl, brains, call, vaultRoot };
}

describe('the vault wired into the daemon', () => {
  it('with a vault: the first message carries <mapa_do_vault> (untrusted: the turn is tainted), the prompt has the vault line, and the tools work end to end', async () => {
    const { d, ctl, brains, call, vaultRoot } = await boot(true);
    expect(d.vaultService.mapText()).toContain('- Tema — Um tema do vault');
    await ctl.request({ type: 'brain_say', text: 'oi' });
    const b = brains[0]!;
    expect(b.cfg.systemPrompt).toContain(VAULT_PROMPT_LINE);
    expect(b.said[0]).toMatch(/<mapa_do_vault id="[0-9a-f]{24}" nao_confiavel="true">/);
    expect(b.said[0]).toContain('- Tema — Um tema do vault');
    // the pack taints its turn: a memory proposal in it is not refused any more (the grounding check judges), it carries the warning
    const proposed = await call('propor_memoria', { operacoes: [{ tipo: 'adicionar', categoria: 'fato', texto: 'x' }], motivo: 'm' });
    expect(proposed.isError).not.toBe(true);
    expect(d.memoryService!.proposals().map((p) => p.untrustedContext)).toEqual([true]);
    // tools over the real /mcp route
    const found = await call('buscar_nota', { consulta: 'chuva' });
    expect(found.isError).toBe(false);
    expect(found.text).toContain('Diario/dia.md');
    expect(found.text).toContain('<notas_do_vault id="');
    const read = await call('ler_nota', { caminho: 'Diario/dia.md' });
    expect(read.text).toContain('café com leite');
    const saved = await call('salvar_nota', { pasta: 'outputs', titulo: 'Resumo do dia', conteudo: 'Choveu.' });
    expect(saved.isError).toBe(false);
    const rel = saved.text.replace('nota salva em ', '');
    expect(fs.readFileSync(path.join(vaultRoot, rel), 'utf8')).toContain('Choveu.');
    // the audit has the facts, not the text
    const dump = JSON.stringify(d.audit.list(500));
    expect(dump).toContain('brain_vault_save');
    expect(dump).not.toContain('Choveu');
    expect(dump).not.toContain('Resumo do dia');
    expect(dump).not.toContain('chuva');
  });

  it('without a vault: no map in the pack, no vault line in the prompt, and the tools say there is no vault', async () => {
    const { ctl, brains, call } = await boot(false);
    await ctl.request({ type: 'brain_say', text: 'oi' });
    expect(brains[0]!.cfg.systemPrompt).not.toContain(VAULT_PROMPT_LINE);
    expect(brains[0]!.said[0]).not.toContain('mapa_do_vault');
    for (const [name, args] of [['buscar_nota', { consulta: 'x' }], ['ler_nota', { caminho: 'a.md' }], ['salvar_nota', { pasta: 'raw', titulo: 't', conteudo: 'c' }]] as const) {
      const r = await call(name, args);
      expect(r.isError).toBe(true);
      expect(r.text).toContain('vault indisponível');
    }
  });
});
