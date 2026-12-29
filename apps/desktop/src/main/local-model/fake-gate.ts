import fs from 'node:fs';
import os from 'node:os';
import { z } from 'zod';
import { type FakeGateDirs, insideOrSame, isFakeVoiceAllowed, realLocation } from '../voice/fake-gate';
import type { FakeLocalModel } from './real-deps';

/**
 * TEST ONLY switch (same rules as JARBAS_TEST_VOICE=fake): the local-model e2e replaces the hardware, the catalog and the llama.cpp runtime
 * with a tiny fixture served from 127.0.0.1 ONLY with JARBAS_TEST_LOCAL_MODEL=fake AND a data dir strictly inside the OS temp dir (never the
 * real data dir). A packaged app never has the variable; even if it had, the gate below refuses a data dir that is not a temporary one.
 */
export function isFakeLocalModelAllowed(env: NodeJS.ProcessEnv, dataDir: string, dirs: FakeGateDirs = {}): boolean {
  if (env.JARBAS_TEST_LOCAL_MODEL !== 'fake') return false;
  return isFakeVoiceAllowed({ ...env, JARBAS_TEST_VOICE: 'fake' }, dataDir, dirs);
}

const asset = z.object({ name: z.string().min(1).max(120), bytes: z.number().int().positive(), sha256: z.string().regex(/^[0-9a-f]{64}$/), url: z.string().url() });
const gpu = z.object({ name: z.string(), vendor: z.enum(['nvidia', 'amd', 'intel', 'other']), vramTotalMb: z.number().optional(), vramFreeMb: z.number().optional() });
const model = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/),
  label: z.string(),
  repo: z.string(),
  file: z.string().regex(/^[A-Za-z0-9._-]+$/),
  revision: z.string(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().positive(),
  /** The fixture's own download URL (the real catalog builds it from repo/revision/file). */
  url: z.string().url(),
  contextTrain: z.number(),
  kvMbPerToken: z.number(),
  params: z.string(),
  license: z.string(),
  publisher: z.enum(['official', 'community']),
  unfiltered: z.boolean(),
});
const FakeConfig = z.object({
  hardware: z.object({ gpus: z.array(gpu), ramTotalMb: z.number(), ramFreeMb: z.number(), cpuCores: z.number(), disks: z.array(z.object({ mount: z.string(), kind: z.enum(['nvme', 'ssd', 'hdd', 'unknown']), freeBytes: z.number() })) }),
  models: z.array(model).min(1).max(8),
  runtime: z.object({ tag: z.string().regex(/^[A-Za-z0-9._-]+$/), assets: z.object({ cpu: asset, vulkan: asset, 'cuda-12.4': asset, 'cudart-12.4': asset }) }),
  serverScript: z.string().regex(/^[A-Za-z0-9._-]+$/),
});

/** The fixture described by the JSON file `JARBAS_TEST_LOCAL_MODEL_CONFIG` (inside the OS temp dir), or undefined when it is missing or invalid. */
export function loadFakeLocalModel(env: NodeJS.ProcessEnv, dirs: FakeGateDirs = {}): FakeLocalModel | undefined {
  const file = env.JARBAS_TEST_LOCAL_MODEL_CONFIG;
  if (!file) return undefined;
  const tmp = realLocation(dirs.tmpDir ?? os.tmpdir());
  const real = realLocation(file);
  if (!tmp || !real || !insideOrSame(tmp, real)) return undefined;
  try {
    const cfg = FakeConfig.parse(JSON.parse(fs.readFileSync(real, 'utf8')));
    const modelUrls: Record<string, string> = {};
    const models = cfg.models.map(({ url, ...m }) => {
      modelUrls[m.id] = url;
      return m;
    });
    return { hardware: cfg.hardware, models, modelUrls, runtime: cfg.runtime, serverScript: cfg.serverScript };
  } catch {
    return undefined;
  }
}
