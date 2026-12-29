import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { isFakeLocalModelAllowed, loadFakeLocalModel } from '../../../src/main/local-model/fake-gate';
import { findServerExe } from '../../../src/main/local-model/real-deps';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-lm-gate-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const sha = 'a'.repeat(64);
const asset = (name: string) => ({ name, bytes: 10, sha256: sha, url: `http://127.0.0.1:1/${name}` });
const CONFIG = {
  hardware: { gpus: [{ name: 'GPU de teste', vendor: 'amd', vramTotalMb: 8192, vramFreeMb: 7500 }], ramTotalMb: 16384, ramFreeMb: 9000, cpuCores: 8, disks: [] },
  models: [{ id: 'fake-4b', label: 'Fake 4B', repo: 'x/y', file: 'fake.gguf', revision: 'r', sha256: sha, bytes: 10, url: 'http://127.0.0.1:1/fake.gguf', contextTrain: 32768, kvMbPerToken: 0.03, params: '4B', license: 'mit', publisher: 'community', unfiltered: false }],
  runtime: { tag: 'bFake', assets: { cpu: asset('cpu.zip'), vulkan: asset('vulkan.zip'), 'cuda-12.4': asset('cuda.zip'), 'cudart-12.4': asset('cudart.zip') } },
  serverScript: 'fake-llama-server.mjs',
};

describe('JARBAS_TEST_LOCAL_MODEL=fake gate', () => {
  it('only with the switch and a data dir inside the temp dir (never the real one)', () => {
    const real = path.join(tmp, 'real-appdata', 'Jarbas');
    const data = path.join(tmp, 'data');
    const dirs = { defaultDataDir: real };
    expect(isFakeLocalModelAllowed({ JARBAS_TEST_LOCAL_MODEL: 'fake' }, data, dirs)).toBe(true);
    expect(isFakeLocalModelAllowed({}, data, dirs)).toBe(false);
    expect(isFakeLocalModelAllowed({ JARBAS_TEST_VOICE: 'fake' }, data, dirs)).toBe(false);
    expect(isFakeLocalModelAllowed({ JARBAS_TEST_LOCAL_MODEL: 'FAKE' }, data, dirs)).toBe(false);
    expect(isFakeLocalModelAllowed({ JARBAS_TEST_LOCAL_MODEL: 'fake' }, os.homedir(), dirs)).toBe(false);
    expect(isFakeLocalModelAllowed({ JARBAS_TEST_LOCAL_MODEL: 'fake' }, real, dirs)).toBe(false);
  });

  it('loads the fixture config only from a file inside the temp dir, and validates it', () => {
    const file = path.join(tmp, 'config.json');
    fs.writeFileSync(file, JSON.stringify(CONFIG));
    const cfg = loadFakeLocalModel({ JARBAS_TEST_LOCAL_MODEL_CONFIG: file });
    expect(cfg?.models[0]).not.toHaveProperty('url');
    expect(cfg?.modelUrls).toEqual({ 'fake-4b': 'http://127.0.0.1:1/fake.gguf' });
    expect(cfg?.serverScript).toBe('fake-llama-server.mjs');
    expect(loadFakeLocalModel({})).toBeUndefined();
    const bad = path.join(tmp, 'bad.json');
    fs.writeFileSync(bad, JSON.stringify({ ...CONFIG, models: [] }));
    expect(loadFakeLocalModel({ JARBAS_TEST_LOCAL_MODEL_CONFIG: bad })).toBeUndefined();
    // outside the temp dir (here: a fake "temp dir" that does not hold the file)
    const other = fs.mkdtempSync(path.join(tmp, 'other-'));
    expect(loadFakeLocalModel({ JARBAS_TEST_LOCAL_MODEL_CONFIG: file }, { tmpDir: other })).toBeUndefined();
  });
});

describe('findServerExe', () => {
  it('finds the server at the root or one folder down, case-insensitively, and nothing deeper', () => {
    const a = fs.mkdtempSync(path.join(tmp, 'a-'));
    fs.writeFileSync(path.join(a, 'Llama-Server.EXE'), 'x');
    expect(findServerExe(a, 'llama-server.exe')).toBe(path.join(a, 'Llama-Server.EXE'));
    const b = fs.mkdtempSync(path.join(tmp, 'b-'));
    fs.mkdirSync(path.join(b, 'pkg'));
    fs.writeFileSync(path.join(b, 'pkg', 'llama-server.exe'), 'x');
    expect(findServerExe(b, 'llama-server.exe')).toBe(path.join(b, 'pkg', 'llama-server.exe'));
    const c = fs.mkdtempSync(path.join(tmp, 'c-'));
    fs.mkdirSync(path.join(c, 'x', 'y'), { recursive: true });
    fs.writeFileSync(path.join(c, 'x', 'y', 'llama-server.exe'), 'x');
    expect(findServerExe(c, 'llama-server.exe')).toBeUndefined();
    expect(findServerExe(path.join(tmp, 'nope'), 'llama-server.exe')).toBeUndefined();
  });
});
