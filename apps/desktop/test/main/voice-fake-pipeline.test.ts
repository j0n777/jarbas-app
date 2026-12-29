import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { encodeWav } from '@jarbas/voice';
import { afterAll, describe, expect, it } from 'vitest';

const fixtures = path.resolve(__dirname, '../fixtures/voice');
const script = path.join(fixtures, 'fake-pipeline.mjs');
const repoModel = path.resolve(__dirname, '../../resources/voice/jarbas.onnx');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-fake-pipeline-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('JARBAS_')));

function setup(name: string, clips = 12) {
  const user = path.join(tmp, name, 'rec');
  const voice = path.join(tmp, name, 'voice');
  const out = path.join(voice, 'wake', 'staging');
  fs.mkdirSync(user, { recursive: true });
  fs.mkdirSync(path.join(voice, 'run'), { recursive: true });
  for (let i = 1; i <= clips; i++) fs.writeFileSync(path.join(user, `${String(i).padStart(2, '0')}.wav`), encodeWav(new Int16Array(3200)));
  const run = (env: NodeJS.ProcessEnv = cleanEnv, extra: string[] = []) =>
    spawnSync(process.execPath, [script, '--fake-model', repoModel, '--user-dir', user, '--out', out, '--json-progress', ...extra], { env, encoding: 'utf8', timeout: 20_000 });
  const mode = (m: string) => fs.writeFileSync(path.join(voice, 'run', 'fake-train.txt'), m);
  return { user, out, run, mode };
}
const lines = (stdout: string) => stdout.trim().split('\n').map((l) => JSON.parse(l) as { step: string; pct: number; detail: string; result?: Record<string, unknown> });

describe('fake-pipeline.mjs (stands in for run_pipeline.py under JARBAS_TEST_VOICE=fake)', () => {
  it('emits the step lines and a done line; the output model is a copy of the repo model', () => {
    const t = setup('ok');
    const r = t.run();
    expect(r.status).toBe(0);
    const ls = lines(r.stdout);
    expect(ls.map((l) => l.step)).toEqual(['fetch', 'fetch', 'generate', 'generate', 'train', 'train', 'evaluate', 'evaluate', 'verify', 'done']);
    for (const l of ls.slice(0, -1)) expect(Object.keys(l).sort()).toEqual(['detail', 'pct', 'step']);
    const done = ls.at(-1)!;
    expect(done.result).toEqual({ verify_ok: true, detection: 0.93, false_per_hour: 0.4, model: 'jarbas-user.onnx', sha256: sha(fs.readFileSync(repoModel)) });
    expect(sha(fs.readFileSync(path.join(t.out, 'jarbas-user.onnx')))).toBe(sha(fs.readFileSync(repoModel)));
    expect(fs.existsSync(path.join(t.out, 'RESULTS.md'))).toBe(true);
    // progress lines never carry paths (the tmp prefix: JSON would escape Windows backslashes, so a raw path check is vacuous)
    expect(r.stdout).not.toContain('jarbas-fake-pipeline-');
    expect(r.stdout).not.toContain(t.user);
    expect(r.stdout).not.toContain(t.out);
  });

  it('exits 3 with ENV_LEAK when a JARBAS_* variable reaches it (positive control of the runner tests)', () => {
    const t = setup('leak');
    const r = t.run({ ...cleanEnv, JARBAS_HOOK_TOKEN: 'segredo' });
    expect(r.status).toBe(3);
    expect(r.stderr).toContain('ENV_LEAK JARBAS_HOOK_TOKEN');
    expect(r.stdout).toBe('');
  });

  it('refuses fewer than 12 clips and an unexpected argv', () => {
    expect(setup('few', 11).run().status).toBe(2);
    const t = setup('argv');
    const r = spawnSync(process.execPath, [script, '--user-dir', t.user, '--out', t.out], { env: cleanEnv, encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
    const missing = spawnSync(process.execPath, [script, '--fake-model', repoModel, '--user-dir', path.join(tmp, 'nope'), '--out', t.out, '--json-progress'], {
      env: cleanEnv,
      encoding: 'utf8',
    });
    expect(missing.status).toBe(2);
    expect(missing.stdout).toBe('');
  });

  it('modes: verify failure, train failure, a sha that is not the file, garbage', () => {
    const v = setup('verify');
    v.mode('#fail-verify');
    const rv = v.run();
    expect(rv.status).toBe(1);
    expect(lines(rv.stdout).at(-1)!.result).toMatchObject({ verify_ok: false });
    const tr = setup('train');
    tr.mode('#fail-train');
    const rt = tr.run();
    expect(rt.status).toBe(1);
    expect(lines(rt.stdout).at(-1)).toEqual({ step: 'train', pct: 40, detail: 'failed (exit 1)' });
    const b = setup('sha');
    b.mode('#bad-sha');
    expect(lines(b.run().stdout).at(-1)!.result).toMatchObject({ verify_ok: true, sha256: '0'.repeat(64) });
    const g = setup('garbage');
    g.mode('#garbage');
    const rg = g.run(cleanEnv, ['--fake-exit-now']);
    expect(rg.stdout.split('\n')[0]).toBe('this is not json');
  });

  it('--fail-at <step> fails that step the same way (exit 1, a "failed" line at its start pct)', () => {
    const t = setup('fail-at');
    const r = t.run(cleanEnv, ['--fail-at', 'generate']);
    expect(r.status).toBe(1);
    expect(lines(r.stdout).at(-1)).toEqual({ step: 'generate', pct: 5, detail: 'failed (exit 1)' });
    expect(fs.existsSync(path.join(t.out, 'jarbas-user.onnx'))).toBe(false);
    const bad = setup('fail-at-bad').run(cleanEnv, ['--fail-at', 'nope']);
    expect(bad.status).toBe(2);
    expect(bad.stdout).toBe('');
  });

  it('--prepare-env succeeds and writes nothing to stdout', () => {
    const r = spawnSync(process.execPath, [script, '--prepare-env'], { env: cleanEnv, encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  });
});
