#!/usr/bin/env node
/**
 * skills-proof — the REAL proof of Front 4 (run by hand only; never in CI or tests). It uses the real `claude` of this PC (a few
 * tokens of the subscription, nothing paid by third parties), an isolated jarbasd and the project C:\Users\Ana\jarbas-prova.
 * It never uses the mouse or the keyboard of the PC and never opens Electron.
 *
 *   node --import tsx tools/skills-proof/skills-proof.mjs [--project C:\Users\Ana\jarbas-prova] [--wait-ms 120000]
 *
 * (`--import tsx` is needed because step 6 runs the desktop's real RoutineRunner, a TypeScript file.)
 *
 * Steps (each prints OK or FALHOU; the exit code is not 0 when any step fails):
 *  1  starts an isolated jarbasd (data dir under E:\jarbas-test-tmp\skills-proof-<ts>, a free port) with the real claude
 *  2  hashes ~/.claude/skills and ~/.claude/settings.json (and the folder list)
 *  3  puts a pending SkillProposal `prova-eco` in the database (Front 3's role)
 *  4  preview -> the text is the whole draft -> approve with the shown hash -> the file on disk has the same hash and
 *     `disable-model-invocation: true`; the proposal is approved
 *  5  run_skill -> a real claude session runs /jarbas-skills:prova-eco <nonce>; permission cards are answered here like the user
 *     would, ONLY for the Write/Edit of the proof file; the proof file must appear with PROVA-<nonce> (up to --wait-ms)
 *  6  the same through a routine (the desktop's RoutineRunner with a bridge to this daemon), another nonce
 *  7  negative: one byte of the base SKILL.md is changed -> quarantine; a session that asks for the skill does NOT get it;
 *     restoring the approved version goes through the shown hash
 *  8  ~/.claude is identical to step 2; the skill is removed; the proof files are deleted; summary
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
// node:sqlite is still flagged experimental: its warning would only clutter the output
process.removeAllListeners('warning');
const { DatabaseSync } = await import('node:sqlite');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const requireFromDaemon = createRequire(path.join(ROOT, 'apps', 'jarbasd', 'package.json'));
const WebSocket = requireFromDaemon('ws');
const { values: opts } = parseArgs({ options: { project: { type: 'string' }, 'wait-ms': { type: 'string' } } });
const PROJECT = opts.project ?? 'C:\\Users\\Ana\\jarbas-prova';
const WAIT_MS = Number(opts['wait-ms'] ?? 120_000);
const NAME = 'prova-eco';
const PROTOCOL = '9';

const results = [];
const step = (n, label, ok, detail = '') => {
  results.push({ n, label, ok });
  process.stdout.write(`${ok ? 'OK    ' : 'FALHOU'}  ${n}  ${label}${detail ? `  (${detail})` : ''}\n`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nonce = () => crypto.randomBytes(4).toString('hex');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** A hash of a tree: names, sizes and bytes (a missing folder hashes to a fixed value). */
function treeHash(dir) {
  const h = crypto.createHash('sha256');
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      // links/junctions (the user's own skills may be linked folders): hash the target, never follow
      if (e.isSymbolicLink()) {
        h.update(`${path.relative(dir, p)}|l|${fs.readlinkSync(p)}|`);
        continue;
      }
      h.update(`${path.relative(dir, p)}|${e.isDirectory() ? 'd' : fs.statSync(p).size}|`);
      if (e.isDirectory()) walk(p);
      else h.update(fs.readFileSync(p));
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return h.digest('hex');
}
const fileHash = (f) => (fs.existsSync(f) ? sha256(fs.readFileSync(f)) : 'ausente');

class Client {
  constructor(ws) {
    this.ws = ws;
    this.n = 0;
    this.pending = new Map();
    ws.on('message', (data) => {
      let m;
      try {
        m = JSON.parse(data.toString());
      } catch {
        return;
      }
      const p = this.pending.get(m.reqId);
      if (!p) return;
      this.pending.delete(m.reqId);
      if (m.type === 'error_response') p.reject(new Error(m.error));
      else if (m.type === 'response') p.resolve(m.result);
    });
  }
  request(req, timeoutMs = 60_000) {
    const reqId = `p${++this.n}`;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error(`sem resposta para ${req.type}`));
      }, timeoutMs);
      this.pending.set(reqId, {
        resolve: (v) => (clearTimeout(t), resolve(v)),
        reject: (e) => (clearTimeout(t), reject(e)),
      });
      this.ws.send(JSON.stringify({ ...req, reqId }));
    });
  }
  close() {
    this.ws.close();
  }
}

function connect(port, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { authorization: `Bearer ${token}`, 'x-jarbas-protocol': PROTOCOL } });
    ws.once('open', () => resolve(new Client(ws)));
    ws.once('unexpected-response', (_q, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.once('error', reject);
  });
}

/** Starts the isolated daemon: the real claude (no JARBAS_TEST_AGENTS), a fresh data dir. Resolves with its `ready` line. */
function startDaemon(dataDir) {
  const env = { ...process.env };
  delete env.JARBAS_TEST_AGENTS;
  delete env.JARBAS_TEST_BRAIN;
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.join(ROOT, 'apps', 'jarbasd', 'src', 'main.ts'), '--data-dir', dataDir, '--exit-on-stdin-close'], {
    cwd: ROOT,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stderr.on('data', () => {});
  return new Promise((resolve, reject) => {
    let buf = '';
    const t = setTimeout(() => reject(new Error('o jarbasd não ficou pronto em 60 s')), 60_000);
    child.stdout.on('data', (d) => {
      buf += d.toString();
      for (const line of buf.split('\n')) {
        if (!line.startsWith('{')) continue;
        try {
          const m = JSON.parse(line);
          if (m.type === 'ready') {
            clearTimeout(t);
            resolve({ child, ready: m });
          } else if (m.type === 'error' || m.type === 'already_running') {
            clearTimeout(t);
            reject(new Error(`jarbasd: ${m.type}`));
          }
        } catch {
          // a partial line: wait for more
        }
      }
    });
    child.once('exit', (code) => reject(new Error(`jarbasd saiu (${code}) antes de ficar pronto`)));
  });
}

/**
 * Answers the permission cards of a session like the user would, but ONLY for the Write/Edit of the proof file; any other card is
 * denied (and counted: a proof that needed more than that is reported). Resolves when `done()` is true or the time ends.
 */
async function pumpCards(ctl, { proofFile, done, ms }) {
  const denied = [];
  const until = Date.now() + ms;
  const answered = new Set();
  while (Date.now() < until) {
    if (done()) return { ok: true, denied };
    const cards = await ctl.request({ type: 'list_permission_cards' }).catch(() => []);
    for (const c of cards) {
      if (answered.has(c.id)) continue;
      answered.add(c.id);
      const isProofWrite = /^(Write|Edit|MultiEdit)$/.test(c.tool) && String(c.summary).includes(path.basename(proofFile)) && !c.risk;
      if (isProofWrite) await ctl.request({ type: 'answer_permission_card', requestId: c.id, decision: 'once' }).catch(() => {});
      else {
        denied.push(`${c.tool}`);
        await ctl.request({ type: 'answer_permission_card', requestId: c.id, decision: 'deny' }).catch(() => {});
      }
    }
    await sleep(1000);
  }
  return { ok: done(), denied };
}

const claudeDir = path.join(os.homedir(), '.claude');
const homeBefore = { skills: treeHash(path.join(claudeDir, 'skills')), settings: fileHash(path.join(claudeDir, 'settings.json')), top: fs.existsSync(claudeDir) ? fs.readdirSync(claudeDir).sort().join('|') : '' };

const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
const baseTmp = fs.existsSync('E:\\') ? 'E:\\jarbas-test-tmp' : os.tmpdir();
const dataDir = path.join(baseTmp, `skills-proof-${stamp}`);
fs.mkdirSync(dataDir, { recursive: true });
const proofFiles = [];
let daemon;
let ctl;
let exitCode = 0;

try {
  if (!fs.existsSync(PROJECT)) throw new Error(`o projeto de prova não existe: ${PROJECT}`);
  // ---- 1. the isolated daemon
  const started = await startDaemon(dataDir);
  daemon = started.child;
  ctl = await connect(started.ready.port, started.ready.controlToken);
  const project = await ctl.request({ type: 'register_project', root: PROJECT, name: 'jarbas-prova' });
  step(1, 'jarbasd isolado com o claude real e o projeto de prova registrado', Boolean(project?.root), `porta ${started.ready.port}`);
  // ---- 2. ~/.claude before
  step(2, '~/.claude/skills e settings.json medidos', true, `skills ${homeBefore.skills.slice(0, 12)} settings ${homeBefore.settings.slice(0, 12)}`);

  // ---- 3. a pending proposal in the database
  const n1 = nonce();
  const body = 'Pedido recebido: $ARGUMENTS. Crie o arquivo skill-proof-$ARGUMENTS.txt na pasta atual com exatamente o texto PROVA-$ARGUMENTS e responda só feito.';
  const db = new DatabaseSync(path.join(dataDir, 'jarbas.db'));
  db.exec('PRAGMA busy_timeout = 10000');
  const now = Date.now();
  db.prepare("INSERT INTO skill_proposals (status, name, description, body, reason, reflection_id, created_at, expires_at, kind, base_sha) VALUES ('pendente', ?, ?, ?, ?, NULL, ?, ?, 'nova', NULL)").run(NAME, 'Prova da Frente 4: cria um arquivo com o pedido', body, 'prova real', now, now + 30 * 86_400_000);
  const proposal = (await ctl.request({ type: 'list_skill_proposals' })).find((p) => p.name === NAME);
  db.close();
  step(3, 'proposta pendente prova-eco criada', proposal?.status === 'pendente');

  // ---- 4. preview, approve with the shown hash
  const pv = await ctl.request({ type: 'preview_skill_proposal', id: proposal.id });
  process.stdout.write(`      hash mostrado: ${pv.contentSha256}\n`);
  const wholeDraft = pv.skillMdFinal.includes('Pedido recebido: $ARGUMENTS') && pv.skillMdFinal.includes('PROVA-$ARGUMENTS');
  await ctl.request({ type: 'skill_approve', previewId: pv.previewId, contentSha256: pv.contentSha256 });
  const skillFile = path.join(dataDir, 'skillbase', 'skills', NAME, 'SKILL.md');
  const onDisk = fs.readFileSync(skillFile, 'utf8');
  const after = (await ctl.request({ type: 'list_skill_proposals' })).find((p) => p.id === proposal.id);
  const installedOk = onDisk === pv.skillMdFinal && onDisk.includes('disable-model-invocation: true') && (!after || after.status === 'aprovada');
  step(4, 'prévia com o texto inteiro, aprovação pelo hash mostrado, arquivo igual no disco, proposta aprovada', wholeDraft && installedOk);

  // ---- 5. a real session runs the skill
  const proof1 = path.join(PROJECT, `skill-proof-${n1}.txt`);
  proofFiles.push(proof1);
  const s1 = await ctl.request({ type: 'run_skill', name: NAME, projectRoot: project.root, args: n1 });
  const r1 = await pumpCards(ctl, { proofFile: proof1, done: () => fs.existsSync(proof1), ms: WAIT_MS });
  const text1 = fs.existsSync(proof1) ? fs.readFileSync(proof1, 'utf8').trim() : '';
  step(5, `a sessão real rodou /jarbas-skills:${NAME} e criou o arquivo da prova`, r1.ok && text1 === `PROVA-${n1}`, r1.denied.length ? `cartões negados: ${r1.denied.join(',')}` : '');
  await ctl.request({ type: 'stop_session', sessionId: s1.id }).catch(() => {});
  await sleep(2000);

  // ---- 6. the same through a routine (the desktop's real RoutineRunner, a bridge to this daemon)
  const { RoutineRunner, SkillRoutineError } = await import(pathToFileURL(path.join(ROOT, 'apps', 'desktop', 'src', 'main', 'routines', 'runner.ts')).href);
  const n2 = nonce();
  const proof2 = path.join(PROJECT, `skill-proof-${n2}.txt`);
  proofFiles.push(proof2);
  const refuse = () => Promise.reject(new Error('fora da prova'));
  const audits = [];
  const runner = new RoutineRunner({
    bridge: {
      sayRoutine: refuse,
      listProjects: () => ctl.request({ type: 'list_projects' }),
      listTasks: refuse,
      listBrainRequests: refuse,
      listSessions: refuse,
      getAutonomy: refuse,
      setAutonomy: refuse,
      spawnSession: refuse,
      newConversation: refuse,
      runSkill: async (q) => {
        try {
          await ctl.request({ type: 'run_skill', name: q.name, projectRoot: q.projectRoot, ...(q.args !== undefined ? { args: q.args } : {}), via: 'rotina' });
        } catch (e) {
          const msg = e instanceof Error ? e.message : '';
          if (msg.startsWith('skill_unknown:')) throw new SkillRoutineError('skill_unknown');
          if (msg.startsWith('skill_unavailable:')) throw new SkillRoutineError('skill_unavailable');
          throw e;
        }
      },
    },
    voice: { isAvailable: () => false, speak: () => false, setEnabled: async () => {}, setMuted: async () => {} },
    focusTask: () => false,
    clock: { now: () => Date.now(), setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); } },
    audit: (d) => audits.push(d),
    onRunning: () => {},
    log: () => {},
  });
  runner.enqueue({ id: 'prova', name: 'Prova', enabled: true, trigger: { kind: 'start' }, actions: [{ kind: 'run_skill', skill: NAME, projectId: project.root, args: n2 }] }, 'manual');
  const r2 = await pumpCards(ctl, { proofFile: proof2, done: () => fs.existsSync(proof2), ms: WAIT_MS });
  const text2 = fs.existsSync(proof2) ? fs.readFileSync(proof2, 'utf8').trim() : '';
  step(6, 'a rotina com run_skill (RoutineRunner real) abriu a sessão e o arquivo da prova apareceu', r2.ok && text2 === `PROVA-${n2}` && audits.at(-1)?.ok === true, r2.denied.length ? `cartões negados: ${r2.denied.join(',')}` : '');
  for (const s of await ctl.request({ type: 'list_sessions' })) if (!['stopped', 'done', 'error'].includes(s.status)) await ctl.request({ type: 'stop_session', sessionId: s.id }).catch(() => {});
  await sleep(2000);

  // ---- 7. negative: one altered byte -> quarantine; the next session does not get the skill; restore through the shown hash
  const approvedBytes = fs.readFileSync(skillFile);
  const tampered = Buffer.from(approvedBytes);
  tampered[tampered.length - 2] = tampered[tampered.length - 2] ^ 1;
  fs.writeFileSync(skillFile, tampered);
  const listed = await ctl.request({ type: 'list_skills' });
  const quarantined = listed.find((s) => s.nome === NAME)?.estado === 'alterada_fora' && !fs.existsSync(skillFile);
  const n3 = nonce();
  const proof3 = path.join(PROJECT, `skill-proof-${n3}.txt`);
  proofFiles.push(proof3);
  const refused = await ctl.request({ type: 'run_skill', name: NAME, projectRoot: project.root, args: n3 }).then(() => false, (e) => /^skill_unavailable: /.test(e.message));
  // a plain claude session that asks for the skill by its command: it must not run (the plugin no longer has it)
  const plain = await ctl.request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'claude', projectRoot: project.realRoot, title: 'prova sem skill', initialPrompt: `/jarbas-skills:${NAME} ${n3}` } });
  const r3 = await pumpCards(ctl, { proofFile: proof3, done: () => fs.existsSync(proof3), ms: 30_000 });
  await ctl.request({ type: 'stop_session', sessionId: plain.id }).catch(() => {});
  step(7, 'um byte alterado: quarentena, run_skill recusado e a sessão seguinte não roda a skill', quarantined && refused && !r3.ok);
  const restorePv = await ctl.request({ type: 'restore_skill_version', name: NAME, sha12: pv.contentSha256.slice(0, 12) });
  process.stdout.write(`      hash da versão aprovada mostrado: ${restorePv.contentSha256}\n`);
  await ctl.request({ type: 'skill_approve', previewId: restorePv.previewId, contentSha256: restorePv.contentSha256 });
  const back = (await ctl.request({ type: 'list_skills' })).find((s) => s.nome === NAME);
  step(7, 'restaurada pela aprovação do hash mostrado (volta a ok, bytes aprovados)', back?.estado === 'ok' && fs.readFileSync(skillFile).equals(approvedBytes));

  // ---- 8. ~/.claude identical, cleanup, summary
  await ctl.request({ type: 'remove_skill', name: NAME });
  const homeAfter = { skills: treeHash(path.join(claudeDir, 'skills')), settings: fileHash(path.join(claudeDir, 'settings.json')), top: fs.existsSync(claudeDir) ? fs.readdirSync(claudeDir).sort().join('|') : '' };
  // the top-level listing is informative only: real claude sessions (and the user's other sessions) create their own
  // entries in ~/.claude (projects/, shell snapshots…); Jarbas must not touch skills/ nor settings.json
  const topBefore = new Set(homeBefore.top.split('|'));
  const added = homeAfter.top.split('|').filter((n) => n && !topBefore.has(n));
  step(8, '~/.claude/skills e settings.json idênticos; skill removida', homeAfter.skills === homeBefore.skills && homeAfter.settings === homeBefore.settings && !fs.existsSync(skillFile), added.length ? `novas entradas em ~/.claude (do claude, informativo): ${added.join(',')}` : '');
} catch (err) {
  step('x', 'erro inesperado', false, err instanceof Error ? err.message : String(err));
} finally {
  for (const f of proofFiles) fs.rmSync(f, { force: true });
  try {
    ctl?.close();
  } catch {
    // already closed
  }
  if (daemon) {
    daemon.stdin.end();
    await sleep(3000);
    daemon.kill();
  }
  const failed = results.filter((r) => !r.ok);
  process.stdout.write(`\n${failed.length === 0 ? 'TUDO OK' : `FALHOU em: ${failed.map((r) => r.n).join(', ')}`}  (${results.length} passos; dados em ${dataDir})\n`);
  exitCode = failed.length === 0 ? 0 : 1;
}
process.exit(exitCode);
