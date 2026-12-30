/**
 * The fixed engine table (spec §6): every binary and model the voice may download, with URL, size and SHA-256. Never
 * "latest". `treeSha256` is the digest of an extracted archive (treeDigestInput, hashed): checked at every engine
 * start; an archive without one is "unverified" and never runs (ledger R6: Linux/macOS until validated there).
 */
export type VoiceOs = 'win32' | 'linux' | 'darwin';
export type GgmlModel = 'tiny' | 'base' | 'small' | 'medium';
export type PiperVoiceName = 'pt_BR-faber-medium' | 'pt_BR-edresson-low';

export interface VoiceItemSpec {
  id: string;
  engine: 'whisper' | 'piper' | 'kokoro' | 'tinyasr';
  role: 'whisper-cpu' | 'whisper-cuda' | 'model' | 'piper' | 'voice' | 'voice-config' | 'kokoro' | 'tinyasr';
  label: string;
  url: string;
  bytes: number;
  sha256: string;
  kind: 'file' | 'zip' | 'tgz';
  /** Under <dataDir>/voice/: the file itself, or the directory an archive is extracted into (forward slashes). */
  dest: string;
  treeSha256?: string;
  /** Archives: the executable inside `dest` (forward slashes). */
  exe?: string;
  /** Archives: leading path components dropped on extraction (tar --strip-components; npm packages keep their files under `package/`). */
  strip?: number;
  model?: GgmlModel;
  voice?: PiperVoiceName;
  sampleRate?: number;
}

const WHISPER_RELEASE = 'https://github.com/ggml-org/whisper.cpp/releases/download/v1.9.2';
const PIPER_RELEASE = 'https://github.com/rhasspy/piper/releases/download/2023.11.14-2';
const GGML = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1';
const VOICES = 'https://huggingface.co/rhasspy/piper-voices/resolve/c10ece1aade47bb51c153c893d14e5bf8e5b7117/pt/pt_BR';

/**
 * Pinned in Task 6 Step 9: each archive downloaded from its URL below (archive SHA-256 checked against the table),
 * extracted with the system tar on Windows 10 x64 and hashed with treeDigest (2026-10-05). whisper-cpu: 37 files,
 * whisper-cuda: 44 files (ships cudart/cublas/nvrtc, so no CUDA variables are needed), piper: 361 files.
 */
const TREE_WHISPER_CPU_WIN = '38fd799c15efa6fd57804500d8039f4a51afbd2274416ae4edf4841b7bfab8d6';
const TREE_WHISPER_CUDA_WIN = 'a011224403e5ac8877c505474db5f34cc75f9dba6db78f83dd1f13264d592e20';
const TREE_PIPER_WIN = '1edecede22aaa86fae4c4442f55cdcce328c8a5317a666f2fcdfd22df49b9daa';

/**
 * Kokoro-82M (kokoro-multi-lang v1.0, 54 voices, pt-BR among them) run by the official sherpa-onnx Node addon, pinned at
 * v1.13.8, the last release that phonemizes with espeak-ng (v2.0.x dropped it, so pt-BR no longer works there).
 * - the two npm tarballs (hashes match the registry's own sha1/sha512, 2026-11-27): `sherpa-onnx-node` (the JS) and
 *   `sherpa-onnx-win-x64` (the .node plus onnxruntime), laid out as siblings under engines/kokoro-rt so the wrapper
 *   finds the addon;
 * - the model, voices and tokens: k2-fsa's Hugging Face repo at a fixed commit (byte-identical to the files of their
 *   GitHub release archive; that archive is bzip2 and the Windows 10 system tar hangs on it, so it is not used);
 * - espeak-ng's data (GPL, downloaded separately and never bundled): the PyPI wheel of `espeakng-loader` 0.2.4, the data
 *   Kokoro's own Python pipeline uses. Checked: Portuguese comes out equally intelligible as with k2-fsa's copy.
 * Licensing: the sherpa-onnx v1.13.8 binary itself links espeak-ng (GPL-3.0), which is why Portuguese works with it; it is
 * downloaded from its publisher, never bundled (THIRD_PARTY_NOTICES.md).
 * Tree digests: each archive extracted with extractArchive on Windows 10 x64 and hashed with treeDigest (2026-11-27).
 */
const NPM = 'https://registry.npmjs.org';
const KOKORO_HF = 'https://huggingface.co/csukuangfj/kokoro-multi-lang-v1_0/resolve/f7b96bb6bef5c5da4d3aa4f4e0498fbbf62dc78b';
const ESPEAK_WHEEL = 'https://files.pythonhosted.org/packages/9d/ed/a3d872fbad4f3a3f3db0e8c31768ab14e77cd77306de16b8b20b1e1df7ea/espeakng_loader-0.2.4-py3-none-win_amd64.whl';
const TREE_KOKORO_NODE = 'b04701a4834826c7267a1f60c59a3e19117811f4c1d63f8e3066880d372f4090';
const TREE_KOKORO_ADDON_WIN = 'c62c706d87b4c273f3e11a84b265855462ef5ea3432322dc3d4db2a169b92987';
const TREE_KOKORO_ESPEAK = '13845919eb64b480e189bc4bcf1ddb68598a588d17bce2dc81959c73a901e70f';

const MODELS: readonly VoiceItemSpec[] = [
  { id: 'ggml-tiny', engine: 'whisper', role: 'model', label: 'Whisper tiny (legenda provisória)', url: `${GGML}/ggml-tiny.bin`, bytes: 77_691_713, sha256: 'be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21', kind: 'file', dest: 'models/ggml-tiny.bin', model: 'tiny' },
  { id: 'ggml-base', engine: 'whisper', role: 'model', label: 'Whisper base', url: `${GGML}/ggml-base.bin`, bytes: 147_951_465, sha256: '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe', kind: 'file', dest: 'models/ggml-base.bin', model: 'base' },
  { id: 'ggml-small', engine: 'whisper', role: 'model', label: 'Whisper small (padrão)', url: `${GGML}/ggml-small.bin`, bytes: 487_601_967, sha256: '1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b', kind: 'file', dest: 'models/ggml-small.bin', model: 'small' },
  { id: 'ggml-medium', engine: 'whisper', role: 'model', label: 'Whisper medium', url: `${GGML}/ggml-medium.bin`, bytes: 1_533_763_059, sha256: '6c14d5adee5f86394037b4e4e8b59f1673b6cee10e3cf0b11bbdbee79c156208', kind: 'file', dest: 'models/ggml-medium.bin', model: 'medium' },
];

const PT_VOICES: readonly VoiceItemSpec[] = [
  { id: 'voice-faber', engine: 'piper', role: 'voice', label: 'Voz pt_BR faber (média)', url: `${VOICES}/faber/medium/pt_BR-faber-medium.onnx`, bytes: 63_201_294, sha256: '858555e3a064209c57088fe6bd70c4c3dc54d03eaa00c45d5ecaf43a33f95aa7', kind: 'file', dest: 'voices/pt_BR-faber-medium.onnx', voice: 'pt_BR-faber-medium', sampleRate: 22_050 },
  { id: 'voice-faber-config', engine: 'piper', role: 'voice-config', label: 'Configuração da voz faber', url: `${VOICES}/faber/medium/pt_BR-faber-medium.onnx.json`, bytes: 4_855, sha256: '7e694de195ae3fc36dd732c445eb04fb49b649854893cb5506b978f0d50a1d6f', kind: 'file', dest: 'voices/pt_BR-faber-medium.onnx.json', voice: 'pt_BR-faber-medium' },
  { id: 'voice-edresson', engine: 'piper', role: 'voice', label: 'Voz pt_BR edresson (baixa)', url: `${VOICES}/edresson/low/pt_BR-edresson-low.onnx`, bytes: 63_104_526, sha256: 'de4cecee38b30bb1a6378a337af605d59f0c377df702c6a6752870db8991cd84', kind: 'file', dest: 'voices/pt_BR-edresson-low.onnx', voice: 'pt_BR-edresson-low', sampleRate: 16_000 },
  { id: 'voice-edresson-config', engine: 'piper', role: 'voice-config', label: 'Configuração da voz edresson', url: `${VOICES}/edresson/low/pt_BR-edresson-low.onnx.json`, bytes: 4_168, sha256: 'f138992d2e777d1e3aa0bbb14c2d324307b0f342c1bcf20978765b3bea506c56', kind: 'file', dest: 'voices/pt_BR-edresson-low.onnx.json', voice: 'pt_BR-edresson-low' },
];

/**
 * TinyASR, the fast recognition engine (dkaraush/tinyasr, Apache-2.0, Silero VAD inside is MIT): the prebuilt
 * WebAssembly builds and the models, straight from the repository at one commit (checked on 30/12/2026: no Git LFS, no
 * redirect). WebAssembly: the same files on every platform.
 */
const TINYASR = 'https://raw.githubusercontent.com/dkaraush/tinyasr/c2e03f26442ab2e4b9e14c3919a85eede2f86d84';
const tinyasr = (id: string, label: string, repoPath: string, bytes: number, sha256: string): VoiceItemSpec => ({ id, engine: 'tinyasr', role: 'tinyasr', label, url: `${TINYASR}/${repoPath}`, bytes, sha256, kind: 'file', dest: `models/tinyasr/${repoPath.slice(repoPath.lastIndexOf('/') + 1)}` });
const TINYASR_ITEMS: readonly VoiceItemSpec[] = [
  tinyasr('tinyasr-model', 'TinyASR: modelo (pt, en, es, it)', 'models/en-es-it-pt.tzf.gz', 32_201_841, '7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20'),
  tinyasr('tinyasr-vad', 'TinyASR: detector de fala (Silero)', 'models/silero_vad.onnx.gz', 1_936_861, '4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13'),
  tinyasr('tinyasr-mt-relaxed', 'TinyASR: motor (vários núcleos)', 'web/tinyasr-mt-relaxed.wasm', 935_138, 'a129bb4e1eb5beabd3bdf544fc0491c7d3231d2f01aad5d1273eeb960dc4923f'),
  tinyasr('tinyasr-mt', 'TinyASR: motor (vários núcleos, CPU antiga)', 'web/tinyasr-mt.wasm', 940_066, '80207fee72bef4b7302531f47707c33529e33c2d49f2e6cb9b9f227e8c91676e'),
  tinyasr('tinyasr-st-relaxed', 'TinyASR: motor (um núcleo)', 'web/tinyasr-relaxed.wasm', 881_201, '02f5b68c069a71596817992adfdfeb1657e979b39fdb9463c48ecbef7acf1e1d'),
  tinyasr('tinyasr-st', 'TinyASR: motor (um núcleo, CPU antiga)', 'web/tinyasr.wasm', 885_977, 'feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7'),
];

export const VOICE_ITEMS: Readonly<Record<VoiceOs, readonly VoiceItemSpec[]>> = {
  win32: [
    { id: 'whisper-cpu', engine: 'whisper', role: 'whisper-cpu', label: 'whisper-cli (CPU)', url: `${WHISPER_RELEASE}/whisper-bin-x64.zip`, bytes: 8_194_445, sha256: '49dcc16de826f20bd53d44f947a1ae49dfa81f86cad67a64d80820cb192d674a', kind: 'zip', dest: 'engines/whisper-cpu', exe: 'Release/whisper-cli.exe', treeSha256: TREE_WHISPER_CPU_WIN },
    { id: 'whisper-cuda', engine: 'whisper', role: 'whisper-cuda', label: 'whisper-cli (GPU, CUDA 12)', url: `${WHISPER_RELEASE}/whisper-cublas-12.4.0-bin-x64.zip`, bytes: 670_611_449, sha256: '443110ddaad70d4290ab2e77179e31cf712035bbc4fad56bb4519a90c917b39c', kind: 'zip', dest: 'engines/whisper-cuda', exe: 'Release/whisper-cli.exe', treeSha256: TREE_WHISPER_CUDA_WIN },
    ...MODELS,
    ...TINYASR_ITEMS,
    { id: 'piper', engine: 'piper', role: 'piper', label: 'Piper (voz do Jarbas)', url: `${PIPER_RELEASE}/piper_windows_amd64.zip`, bytes: 22_477_236, sha256: 'f3c58906402b24f3a96d92145f58acba6d86c9b5db896d207f78dc80811efcea', kind: 'zip', dest: 'engines/piper', exe: 'piper/piper.exe', treeSha256: TREE_PIPER_WIN },
    ...PT_VOICES,
    { id: 'kokoro-node', engine: 'kokoro', role: 'kokoro', label: 'Kokoro: sherpa-onnx (JavaScript)', url: `${NPM}/sherpa-onnx-node/-/sherpa-onnx-node-1.13.8.tgz`, bytes: 11_954, sha256: 'db2a7b8b18d950b6e9ca5c1c919afec33fd3dd2bfef1aade0bea5a9fe7a1f0f1', kind: 'tgz', dest: 'engines/kokoro-rt/sherpa-onnx-node', exe: 'sherpa-onnx.js', strip: 1, treeSha256: TREE_KOKORO_NODE },
    { id: 'kokoro-addon', engine: 'kokoro', role: 'kokoro', label: 'Kokoro: sherpa-onnx (Windows x64)', url: `${NPM}/sherpa-onnx-win-x64/-/sherpa-onnx-win-x64-1.13.8.tgz`, bytes: 8_894_875, sha256: 'fe522f02a5c113c2567a43982107ef41ae517f9a431931e90731e7e4d4341073', kind: 'tgz', dest: 'engines/kokoro-rt/sherpa-onnx-win-x64', exe: 'sherpa-onnx.node', strip: 1, treeSha256: TREE_KOKORO_ADDON_WIN },
    { id: 'kokoro-espeak', engine: 'kokoro', role: 'kokoro', label: 'Kokoro: dados de pronúncia (espeak-ng)', url: ESPEAK_WHEEL, bytes: 9_437_292, sha256: '41f1e08ac9deda2efd1ea9de0b81dab9f5ae3c4b24284f76533d0a7b1dd7abd7', kind: 'zip', dest: 'engines/kokoro-espeak', exe: 'espeakng_loader/espeak-ng-data/phontab', treeSha256: TREE_KOKORO_ESPEAK },
    { id: 'kokoro-model', engine: 'kokoro', role: 'kokoro', label: 'Kokoro: voz natural (modelo 82M, pt-BR)', url: `${KOKORO_HF}/model.onnx`, bytes: 325_560_556, sha256: 'b40f62b166ac8164b0627ef48a0b358eda0985e272fb03ef5252e7206305da11', kind: 'file', dest: 'models/kokoro/model.onnx' },
    { id: 'kokoro-voices', engine: 'kokoro', role: 'kokoro', label: 'Kokoro: vozes (54 pacotes)', url: `${KOKORO_HF}/voices.bin`, bytes: 28_200_960, sha256: '1c5a5b983d3d50d8586d437a51f3faa2da7919ce76a013c081e65671a3447c29', kind: 'file', dest: 'models/kokoro/voices.bin' },
    { id: 'kokoro-tokens', engine: 'kokoro', role: 'kokoro', label: 'Kokoro: tabela de símbolos', url: `${KOKORO_HF}/tokens.txt`, bytes: 687, sha256: '6ebb6bb288f20f3ae8d004d3c2ca27697da27c037d75e81a60e2a6a663f95425', kind: 'file', dest: 'models/kokoro/tokens.txt' },
  ],
  linux: [
    { id: 'whisper-cpu', engine: 'whisper', role: 'whisper-cpu', label: 'whisper-cli (CPU)', url: `${WHISPER_RELEASE}/whisper-bin-ubuntu-x64.tar.gz`, bytes: 9_497_583, sha256: '46811a3ecf584307480a220b9ef5ff81b7b22dc41577cbc274ce3afc61f753b1', kind: 'tgz', dest: 'engines/whisper-cpu', exe: 'whisper-bin-ubuntu-x64/whisper-cli' },
    ...MODELS,
    ...TINYASR_ITEMS,
    { id: 'piper', engine: 'piper', role: 'piper', label: 'Piper (voz do Jarbas)', url: `${PIPER_RELEASE}/piper_linux_x86_64.tar.gz`, bytes: 26_460_462, sha256: 'a50cb45f355b7af1f6d758c1b360717877ba0a398cc8cbe6d2a7a3a26e225992', kind: 'tgz', dest: 'engines/piper', exe: 'piper/piper' },
    ...PT_VOICES,
  ],
  darwin: [...MODELS, ...TINYASR_ITEMS, ...PT_VOICES],
};

const DARWIN_PIPER: Readonly<Record<string, VoiceItemSpec>> = {
  arm64: { id: 'piper', engine: 'piper', role: 'piper', label: 'Piper (voz do Jarbas)', url: `${PIPER_RELEASE}/piper_macos_aarch64.tar.gz`, bytes: 19_146_957, sha256: '6b1eb03b3735946cb35216e063e7eebcc33a6bbf5dd96ec0217959bf1cdcb0cc', kind: 'tgz', dest: 'engines/piper', exe: 'piper/piper' },
  x64: { id: 'piper', engine: 'piper', role: 'piper', label: 'Piper (voz do Jarbas)', url: `${PIPER_RELEASE}/piper_macos_x64.tar.gz`, bytes: 19_146_927, sha256: 'ced85c0a3df13945b1e623b878a48fdc2854d5c485b4b67f62857cf551deaf8b', kind: 'tgz', dest: 'engines/piper', exe: 'piper/piper' },
};

/** The items of this OS/arch (x64 everywhere; macOS also arm64, Piper only). */
export function itemsFor(os: string, arch: string): readonly VoiceItemSpec[] {
  if (os === 'darwin') {
    const piper = Object.hasOwn(DARWIN_PIPER, arch) ? DARWIN_PIPER[arch] : undefined;
    return piper ? [...VOICE_ITEMS.darwin, piper] : [];
  }
  if ((os === 'win32' || os === 'linux') && arch === 'x64') return VOICE_ITEMS[os];
  return [];
}

/** Hosts a download may start at (each table URL's host). */
export const DOWNLOAD_HOSTS: readonly string[] = ['github.com', 'raw.githubusercontent.com', 'huggingface.co', 'registry.npmjs.org', 'files.pythonhosted.org'];
/**
 * The ONE redirect a download may follow, only to these exact hosts (observed for every pinned URL on 2026-10-05):
 * GitHub releases → its release CDN; Hugging Face large files → its Xet CDN; small files → `/api/resolve-cache` on
 * huggingface.co itself. Exact names, never suffixes: any other CDN host fails closed (`host`).
 */
export const REDIRECT_HOSTS: readonly string[] = ['release-assets.githubusercontent.com', 'us.aws.cdn.hf.co', 'huggingface.co'];

export function isAllowedHost(host: string, redirect: boolean): boolean {
  const h = host.toLowerCase();
  if (h.length === 0) return false;
  return (redirect ? REDIRECT_HOSTS : DOWNLOAD_HOSTS).includes(h);
}

const SHA = /^[0-9a-f]{64}$/;
export function isPinnedSha(h: string | undefined): h is string {
  return h !== undefined && SHA.test(h);
}

export interface TreeEntry {
  /** Relative, forward slashes. */
  path: string;
  kind: 'file' | 'link';
  /** Bytes of the file, or of a link's target text. */
  size: number;
  /** Of the file's bytes, or of a link's target text. */
  sha256: string;
}

const UNSAFE_PATH = /[\u0000-\u001f\u007f]/;

/**
 * Canonical text of an extracted tree (hashed by the desktop): `kind\tpath\tsize\tsha256\n`, sorted by path (code
 * units), so the digest does not depend on the directory listing order. A path with a control character (it could
 * forge a line) is refused.
 */
export function treeDigestInput(entries: readonly TreeEntry[]): string {
  for (const e of entries) if (UNSAFE_PATH.test(e.path)) throw new Error('nome de arquivo inválido no pacote extraído');
  return [...entries]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((e) => `${e.kind}\t${e.path}\t${e.size}\t${e.sha256}\n`)
    .join('');
}
