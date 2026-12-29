/*
 * Front 3, Task 13 step 3 (Invariante 4): the real proof of the reflection, WITHOUT Electron.
 *
 *   node --disable-warning=ExperimentalWarning --import tsx apps/jarbasd/test/real/prova-real-reflexao.ts [--modelo haiku|sonnet|opus|default] [--keep]
 *
 * What it does (ONE real `claude -p` call, on the user's own Claude Code subscription; no API key, no paid service):
 *   1. a temporary data dir and a temporary VAULT under E:\jarbas-test-tmp (the user's real vault is never touched);
 *   2. the real probe of the local `claude`; the real reflector from it (`brainSetupFromProbe(...).reflect`); the brain
 *      itself is the scripted FakeBrain (no model call for the conversation);
 *   3. a task with real-looking notes is concluded -> the reflection runs for real;
 *   4. it checks, in files and in the record: the reflection note exists with the expected content, the record has
 *      in_chars / out_chars / duration (the REAL cost, to correct the D9 estimate), JARBAS.md is <= 6000 characters, and the
 *      opening pack of the next conversation carries <mapa_do_vault>.
 *
 * The part that needs the app (a spoken question that only the notes answer -> buscar_nota + ler_nota in the audit instead
 * of scanning the vault) is done by hand in the Electron app against a temporary vault: see the checklist printed at the end.
 * If `--model haiku` is refused by the local claude, the record says `falhou`: run again with `--modelo default`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import type { ReflectionRecord, Task } from '@jarbas/protocol';
import { BrainModel, VAULT_MAP_MAX } from '@jarbas/protocol';
import { brainSetupFromProbe, defaultProbeDeps, probeClaude } from '../../src/agents';
import { startDaemon } from '../../src/daemon';
import { connect } from '../helpers/client';
import { FakeBrain } from '../helpers/fake-brain';

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const keep = process.argv.includes('--keep');
const parsedModelo = BrainModel.safeParse(arg('--modelo') ?? 'haiku');
if (!parsedModelo.success) {
  console.error('--modelo deve ser haiku, sonnet, opus ou default');
  process.exit(2);
}
const modelo = parsedModelo.data;
const log = (msg: string, extra?: Record<string, unknown>) => console.log(`  [log] ${msg}${extra ? ` ${JSON.stringify(extra)}` : ''}`);
const results: { check: string; ok: boolean; detail?: string }[] = [];
const check = (name: string, ok: boolean, detail?: string) => {
  results.push({ check: name, ok, ...(detail !== undefined ? { detail } : {}) });
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};

const root = process.platform === 'win32' && fs.existsSync('E:\\') ? 'E:\\jarbas-test-tmp' : os.tmpdir();
fs.mkdirSync(root, { recursive: true });
const base = fs.mkdtempSync(path.join(root, 'prova-real-'));
const dataDir = path.join(base, 'data');
const vaultRoot = path.join(base, 'vault');
fs.mkdirSync(path.join(vaultRoot, 'Diario'), { recursive: true });
fs.writeFileSync(path.join(vaultRoot, 'Diario', 'orcamento.md'), '---\ntitulo: "Orçamento de 2026"\n---\nO orçamento do trimestre ficou em dez mil reais, com folga de dois mil.');

console.log(`Vault temporário: ${vaultRoot}`);
const probe = await probeClaude(defaultProbeDeps(log));
if (!probe.ok) {
  console.log(`O claude local não passou na sonda (${probe.reason}). Nada foi chamado.`);
  process.exit(2);
}
const setup = brainSetupFromProbe(probe, log);
if (!('createProvider' in setup) || !setup.reflect) {
  console.log('A sonda não liberou o resumo/reflexão (flags ausentes): a reflexão fica indisponível. Nada foi chamado.');
  process.exit(2);
}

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
    reflect: setup.reflect,
  },
  closingTurnTimeoutMs: 3000,
});
const ctl = await connect(d.port, d.controlToken);
let exit = 0;
try {
  await ctl.request({ type: 'set_vault_settings', settings: { folder: vaultRoot, scope: 'vault', reflexao: { modelo } } });
  await d.vaultService.start();
  const mapFile = path.join(vaultRoot, 'Jarbas', 'JARBAS.md');
  const mapLen = fs.existsSync(mapFile) ? fs.readFileSync(mapFile, 'utf8').length : -1;
  check('JARBAS.md criado e dentro do teto', mapLen > 0 && mapLen <= VAULT_MAP_MAX, `${mapLen} caracteres`);

  const notes = [
    'Decidimos publicar a landing de vendas na sexta, depois de rodar os testes de carga.',
    'A landing nova converteu 3,1% contra 2,4% da antiga no teste A/B de uma semana.',
    'O usuário prefere commits pequenos e revisar o diff inteiro antes de publicar qualquer coisa.',
    'Pendente: instalar o pixel de conversão e medir de novo por mais uma semana.',
    'Publicamos a landing, conferimos o deploy no ar e arquivamos o teste A/B antigo.',
  ];
  const task = (await ctl.request({ type: 'create_task', title: 'Publicar a landing de vendas', notes })) as Task;
  console.log('\nConcluindo a tarefa: UMA chamada real de `claude -p` (modelo', modelo === 'default' ? 'padrão da conta' : modelo + ')…');
  await ctl.request({ type: 'update_task', id: task.id, status: 'concluida' });
  await d.reflection!.settle();

  const [rec] = (await ctl.request({ type: 'list_reflections' })) as ReflectionRecord[];
  const row = d.reflection!.list(1)[0];
  console.log('\nRegistro:', JSON.stringify({ status: rec?.status, code: rec?.code, inChars: rec?.inChars, outChars: rec?.outChars, durationMs: row?.durationMs, madeMemories: rec?.madeMemories, madePlan: rec?.madePlan, madeSkill: rec?.madeSkill }));
  check('a reflexão terminou ok', rec?.status === 'ok', rec ? `${rec.status}${rec.code ? `/${rec.code}` : ''}` : 'sem registro');
  if (rec?.status === 'ok' && rec.notePath) {
    const noteFile = path.join(vaultRoot, ...rec.notePath.split('/'));
    const note = fs.existsSync(noteFile) ? fs.readFileSync(noteFile, 'utf8') : '';
    check('a nota de reflexão existe com o marcador e as seções', note.includes('jarbas: true') && note.includes('## O que foi feito') && note.includes('## Aprendizados'), rec.notePath);
    check('a nota fala do trabalho real (landing)', /landing/i.test(note));
    check('nada fora de Jarbas/ foi criado no vault', fs.readdirSync(vaultRoot).sort().join(',') === 'Diario,Jarbas');
  }
  check('o registro mostra in_chars, out_chars e a duração', (rec?.inChars ?? 0) > 0 && (rec?.outChars ?? 0) > 0 && (row?.durationMs ?? 0) > 0);
  const stats = rec && row ? `in=${rec.inChars} out=${rec.outChars} ms=${row.durationMs}` : '';
  console.log(`\nCUSTO REAL (corrigir a estimativa da D9, ~5-6 mil tokens): ${stats} — tokens ~ (in+out)/4 = ${rec ? Math.round((rec.inChars + rec.outChars) / 4) : '?'}`);
  check('sem verificador nesta prova (só a reflexão é real), nenhuma memória entrou sozinha', ((await ctl.request({ type: 'list_memories' })) as { memories: unknown[] }).memories.length === 0);

  await ctl.request({ type: 'brain_say', text: 'oi' });
  const pack = brains[0]?.said[0] ?? '';
  check('o pacote de abertura traz <mapa_do_vault>', /<mapa_do_vault id="[0-9a-f]{24}" nao_confiavel="true">/.test(pack));
  exit = results.some((r) => !r.ok) ? 1 : 0;
} catch (err) {
  console.log('Erro na prova:', err instanceof Error ? err.message : String(err));
  exit = 1;
} finally {
  ctl.close();
  await d.shutdown();
  if (!keep) fs.rmSync(base, { recursive: true, force: true });
  else console.log(`\n(--keep) arquivos em ${base}`);
}

console.log(`
Roteiro manual no app Electron (o supervisor roda; usa um vault TEMPORÁRIO, nunca o real):
  1. Subir o app com um dataDir de teste e, em Menu → Mente → Memória (aba Vault), escolher a pasta temporária com algumas notas.
  2. Medir o PC ocioso antes de qualquer teste de mouse/teclado (nota de memória "teste desktop com PC em uso").
  3. Perguntar por voz algo que só as notas respondem (ex.: "quanto foi o orçamento do trimestre?").
  4. Conferir no log de auditoria (Backup/arquivo de auditoria): brain_vault_search e brain_vault_read, e nenhuma varredura do vault.
  5. Registrar o resultado no PR.`);
process.exit(exit);
