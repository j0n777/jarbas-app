/**
 * Pinned local models and llama.cpp runtime (spec 2026-12-10 §4.2). Nothing is looked up live: repo, file, commit,
 * SHA-256 and size were read from the Hugging Face API (`/api/models/<repo>` -> sha, gated; `/api/models/<repo>/tree/main`
 * -> size, lfs.oid) on 10/12/2026. `contextTrain` is `gguf.context_length` from `/api/models/<repo>?expand[]=gguf`.
 * Only the Qwen3.5 9B Q4_K_M entry was measured end to end on the reference PC (spec §8); the others are catalog candidates.
 */
export type LocalModel = {
  id: string;
  label: string;
  repo: string;
  file: string;
  /** Hugging Face commit sha the hash was read at. */
  revision: string;
  sha256: string;
  bytes: number;
  /** Context length the model was trained for (GGUF metadata). */
  contextTrain: number;
  /**
   * f16 KV cache per context token, MiB: 2 (K and V) x 2 bytes x sum over FULL-attention layers of kv_heads x head_dim, from each base model's
   * config.json on Hugging Face (read 10/12/2026). Sliding-window and linear-attention layers are ignored (small). Computed, not measured,
   * except Qwen3.5 whose memory was measured (spec §8).
   */
  kvMbPerToken: number;
  params: string;
  license: string;
  publisher: 'official' | 'community';
  unfiltered: boolean;
  toolsNote?: string;
};

export const LOCAL_MODELS: readonly LocalModel[] = [
  { id: 'llama-3.2-3b-q4km', label: 'Llama 3.2 3B', repo: 'bartowski/Llama-3.2-3B-Instruct-GGUF', file: 'Llama-3.2-3B-Instruct-Q4_K_M.gguf', revision: '5ab33fa94d1d04e903623ae72c95d1696f09f9e8', sha256: '6c1a2b41161032677be168d354123594c0e6e67d2b9227c84f296ad037c728ff', bytes: 2019377696, contextTrain: 131072, kvMbPerToken: 0.109375, params: '3B', license: 'llama3.2', publisher: 'community', unfiltered: false },
  { id: 'qwen3.5-4b-q4km', label: 'Qwen3.5 4B (Q4_K_M)', repo: 'unsloth/Qwen3.5-4B-GGUF', file: 'Qwen3.5-4B-Q4_K_M.gguf', revision: 'e87f176479d0855a907a41277aca2f8ee7a09523', sha256: '00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4', bytes: 2740937888, contextTrain: 262144, kvMbPerToken: 0.03125, params: '4B', license: 'apache-2.0', publisher: 'community', unfiltered: false },
  { id: 'qwen3.5-4b-q5km', label: 'Qwen3.5 4B (Q5_K_M)', repo: 'unsloth/Qwen3.5-4B-GGUF', file: 'Qwen3.5-4B-Q5_K_M.gguf', revision: 'e87f176479d0855a907a41277aca2f8ee7a09523', sha256: '8814232b85594dcd46c50e5b8b29324a7efe9e746edbe8a3d1df3d3fce7aad39', bytes: 3143656608, contextTrain: 262144, kvMbPerToken: 0.03125, params: '4B', license: 'apache-2.0', publisher: 'community', unfiltered: false },
  { id: 'qwen3.5-9b-q4km', label: 'Qwen3.5 9B', repo: 'unsloth/Qwen3.5-9B-GGUF', file: 'Qwen3.5-9B-Q4_K_M.gguf', revision: '3885219b6810b007914f3a7950a8d1b469d598a5', sha256: '03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8', bytes: 5680522464, contextTrain: 262144, kvMbPerToken: 0.03125, params: '9B', license: 'apache-2.0', publisher: 'community', unfiltered: false, toolsNote: 'Measured 10/12/2026: streaming tool calls 3/3 correct; thinks by default (turn it off for voice).' },
  { id: 'llama-3.1-8b-q4km', label: 'Llama 3.1 8B', repo: 'bartowski/Meta-Llama-3.1-8B-Instruct-GGUF', file: 'Meta-Llama-3.1-8B-Instruct-Q4_K_M.gguf', revision: 'bf5b95e96dac0462e2a09145ec66cae9a3f12067', sha256: '7b064f5842bf9532c91456deda288a1b672397a54fa729aa665952863033557c', bytes: 4920739232, contextTrain: 131072, kvMbPerToken: 0.125, params: '8B', license: 'llama3.1', publisher: 'community', unfiltered: false, toolsNote: 'Native tool handling documented in llama.cpp; not measured here.' },
  { id: 'gemma-4-e4b-q4_0', label: 'Gemma 4 E4B (QAT)', repo: 'google/gemma-4-E4B-it-qat-q4_0-gguf', file: 'gemma-4-E4B_q4_0-it.gguf', revision: '4b4a2c1d584be7264f87aac328a1bc739ce81b6c', sha256: '676c35070db6dbe52f93e9c864ee0fba4eddea94b9c875d9cb10daff453fbaee', bytes: 5154941280, contextTrain: 131072, kvMbPerToken: 0.02734375, params: '4B', license: 'apache-2.0', publisher: 'official', unfiltered: false },
  { id: 'gemma-4-12b-q4_0', label: 'Gemma 4 12B (QAT)', repo: 'google/gemma-4-12B-it-qat-q4_0-gguf', file: 'gemma-4-12b-it-qat-q4_0.gguf', revision: '29d097773436b69ff9feafd636ab4cf873786537', sha256: '93567e57a8fe10b23569b9d9ec38cd005deedf71e29477c421a4b83f418a538b', bytes: 6975879296, contextTrain: 262144, kvMbPerToken: 0.015625, params: '12B', license: 'apache-2.0', publisher: 'official', unfiltered: false },
  { id: 'gpt-oss-20b-mxfp4', label: 'gpt-oss 20B', repo: 'ggml-org/gpt-oss-20b-GGUF', file: 'gpt-oss-20b-MXFP4.gguf', revision: '41e8a94d15d62070b36cf4553a0250717ecf46b8', sha256: '27cd6c432c7672cb812a92f611cf3ba7bbc35928262bb1e1253ff4ee6ae35901', bytes: 12109566624, contextTrain: 131072, kvMbPerToken: 0.0234375, params: '20B', license: 'apache-2.0', publisher: 'community', unfiltered: false },
  { id: 'mistral-small-3.2-24b-q4km', label: 'Mistral Small 3.2 24B', repo: 'unsloth/Mistral-Small-3.2-24B-Instruct-2506-GGUF', file: 'Mistral-Small-3.2-24B-Instruct-2506-Q4_K_M.gguf', revision: 'b750ec2299225e492f1bd27cab88a0a595fa848f', sha256: 'a3cc56310807ed0d145eaf9f018ccda9ae7ad8edb41ec870aa2454b0d4700b3c', bytes: 14333922848, contextTrain: 131072, kvMbPerToken: 0.15625, params: '24B', license: 'apache-2.0', publisher: 'community', unfiltered: false },
  { id: 'huihui-qwen3.5-4b-abliterated-q4km', label: 'Huihui Qwen3.5 4B sem filtro', repo: 'mradermacher/Huihui-Qwen3.5-4B-abliterated-GGUF', file: 'Huihui-Qwen3.5-4B-abliterated.Q4_K_M.gguf', revision: '9d3aebb998fcf084086a3d1c60c31035fcfbf8e1', sha256: '423f10b6ec2d99c3378143d7cd3b80eb4887b3ed92103103ac59173b404f4f7c', bytes: 2707514688, contextTrain: 262144, kvMbPerToken: 0.03125, params: '4B', license: 'apache-2.0', publisher: 'community', unfiltered: true, toolsNote: 'Community derivative; tool use not tested.' },
  { id: 'huihui-qwen3.5-9b-abliterated-q4km', label: 'Huihui Qwen3.5 9B sem filtro', repo: 'mradermacher/Huihui-Qwen3.5-9B-abliterated-GGUF', file: 'Huihui-Qwen3.5-9B-abliterated.Q4_K_M.gguf', revision: '419ca34f424adbd9276c09e0271cb6b718e8da1d', sha256: 'ea1858ef4dc4b648b8dbb44612962a0333e945060dd0545ac0f28d7c4416e4b3', bytes: 5627045248, contextTrain: 262144, kvMbPerToken: 0.03125, params: '9B', license: 'apache-2.0', publisher: 'community', unfiltered: true, toolsNote: 'Community derivative; tool use not tested.' },
];

export const modelUrl = (m: Pick<LocalModel, 'repo' | 'revision' | 'file'>): string => `https://huggingface.co/${m.repo}/resolve/${m.revision}/${m.file}`;

export type RuntimeAsset = { name: string; bytes: number; sha256: string; url: string };
export type RuntimeKey = 'cpu' | 'vulkan' | 'cuda-12.4' | 'cudart-12.4';

const asset = (name: string, bytes: number, sha256: string): RuntimeAsset => ({ name, bytes, sha256, url: `https://github.com/ggml-org/llama.cpp/releases/download/b13132/${name}` });

/** llama.cpp release b13132, Windows x64. Size and sha256 are the `size` and `digest` of each asset in `https://api.github.com/repos/ggml-org/llama.cpp/releases/tags/b13132` (10/12/2026). `cudart-12.4` holds the CUDA DLLs the cuda build needs, extracted beside it. */
export const LLAMA_RUNTIME: { tag: string; assets: Record<RuntimeKey, RuntimeAsset> } = {
  tag: 'b13132',
  assets: {
    cpu: asset('llama-b13132-bin-win-cpu-x64.zip', 25646806, 'a6e7c6fc3473e09dd2af53cb6a1ee5db97278afa27e8e423d88098e698819938'),
    vulkan: asset('llama-b13132-bin-win-vulkan-x64.zip', 38756552, '19059082b3e4d7bc300a0283c15238fb0e3050d366195a4d1248df429b3c33fa'),
    'cuda-12.4': asset('llama-b13132-bin-win-cuda-12.4-x64.zip', 377353485, '5f65acd7c7f9c00be902b79d7fc40d405203c2bd3447672f331f5b237d99aeb9'),
    'cudart-12.4': asset('cudart-llama-bin-win-cuda-12.4-x64.zip', 391443627, '8c79a9b226de4b3cacfd1f83d24f962d0773be79f1e7b75c6af4ded7e32ae1d6'),
  },
};
