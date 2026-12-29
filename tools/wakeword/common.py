"""Pieces shared by the wake-word scripts.

`Features.stream_reference` mirrors `WakeWordPipeline` (packages/voice/src/wake.ts, Plan 3B Task 7) line by line, with
the very same openWakeWord v0.5.1 feature models the app ships; `Features.stream` computes the identical numbers in
batches (every mel/embedding input depends only on the audio, never on model state), so the classifier is trained on
exactly what it will see in the app. `verify.py` checks that both agree.

Feature contract (also in README.md and in jarbas.onnx's metadata):
  - audio: mono float32 in [-1, 1] at 16 kHz, cut into 1280-sample chunks (80 ms hop);
  - per chunk: melspectrogram.onnx over [480 samples of the previous chunk's tail + the 1280-sample chunk], scaled to
    int16 range (round(clamp(x) * 32767)) -> 8 frames x 32 bins, each transformed with x / 10 + 2; the mel buffer starts
    as 76 frames of ones after reset();
  - embedding_model.onnx over the last 76 mel frames ([1, 76, 32, 1]) -> one 96-d embedding per chunk;
  - jarbas.onnx over the last 16 embeddings ([1, 16, 96], oldest first) -> y [1, 1], a sigmoid score. Scores are 0
    until 16 embeddings exist after reset();
  - trigger: two consecutive chunk scores >= threshold (2 x 80 ms = 160 ms), then 25 chunks (2 s) of refractory.
"""
from __future__ import annotations

import hashlib
import pathlib

import numpy as np
import onnxruntime as ort
import soundfile as sf
from scipy.signal import resample_poly

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[1]
CACHE = HERE / ".cache"
DATA = HERE / "data"
OUT = HERE / "out"
FIXTURES = HERE / "fixtures"
APP_MODEL = ROOT / "apps" / "desktop" / "resources" / "voice" / "jarbas.onnx"

SR = 16_000
CHUNK = 1280
OVERLAP = 480
MEL_BINS = 32
MEL_WINDOW = 76
MEL_KEEP = 120
EMBEDDINGS = 16
EMB_DIM = 96
NEEDED = 2
REFRACTORY = 25

# openWakeWord v0.5.1 feature extractors: the same files (and pins) as apps/desktop/resources/voice (Task 7).
FEATURE_MODELS = {
    "melspectrogram.onnx": (
        "https://github.com/dscripka/openWakeWord/releases/download/v0.5.1/melspectrogram.onnx",
        "ba2b0e0f8b7b875369a2c89cb13360ff53bac436f2895cced9f479fa65eb176f",
    ),
    "embedding_model.onnx": (
        "https://github.com/dscripka/openWakeWord/releases/download/v0.5.1/embedding_model.onnx",
        "70d164290c1d095d1d4ee149bc5e00543250a7316b59f31d056cff7bd3075c1f",
    ),
}


def sha256(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def load_16k(path: pathlib.Path) -> np.ndarray:
    audio, rate = sf.read(str(path), dtype="float32", always_2d=True)
    mono = audio[:, 0]
    if rate == SR:
        return mono
    if rate == 22_050:
        return resample_poly(mono, 320, 441).astype(np.float32)
    raise ValueError(f"unexpected sample rate {rate} in {path}")


def save_16k(path: pathlib.Path, audio: np.ndarray) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    sf.write(str(path), np.clip(audio, -1, 1), SR, subtype="PCM_16")


def feature_model(name: str) -> pathlib.Path:
    """A feature model from .cache/features (fetch.py), refused unless its SHA-256 matches the pin."""
    path = CACHE / "features" / name
    if not path.exists():
        raise SystemExit(f"{path} missing: run fetch.py first")
    got = sha256(path)
    if got != FEATURE_MODELS[name][1]:
        raise SystemExit(f"SHA-256 mismatch for {path}: {got}")
    return path


def session(path: pathlib.Path, threads: int = 4) -> ort.InferenceSession:
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = threads
    opts.log_severity_level = 3
    return ort.InferenceSession(str(path), sess_options=opts, providers=["CPUExecutionProvider"])


def to_int16_scale(x: np.ndarray) -> np.ndarray:
    """Math.round(clamp(x, -1, 1) * 32767) as wake.ts does it (JS rounds .5 up)."""
    return np.floor(np.clip(x, -1, 1) * 32767 + 0.5).astype(np.float32)


class Features:
    BATCH = 256

    def __init__(self, threads: int = 4) -> None:
        self.mel = session(feature_model("melspectrogram.onnx"), threads)
        self.emb = session(feature_model("embedding_model.onnx"), threads)
        self.mel_in = self.mel.get_inputs()[0].name
        self.emb_in = self.emb.get_inputs()[0].name

    def stream_reference(self, audio: np.ndarray) -> np.ndarray:
        """One 96-d embedding per 1280-sample chunk, exactly as WakeWordPipeline computes them after reset()."""
        tail = np.zeros(OVERLAP, dtype=np.float32)
        mel = [np.ones(MEL_BINS, dtype=np.float32) for _ in range(MEL_WINDOW)]
        out = []
        for i in range(len(audio) // CHUNK):
            chunk = audio[i * CHUNK : (i + 1) * CHUNK].astype(np.float32)
            raw = np.concatenate([tail, chunk])
            tail = chunk[-OVERLAP:].copy()
            raw = to_int16_scale(raw)[None, :]
            spec = self.mel.run(None, {self.mel_in: raw})[0].reshape(-1, MEL_BINS)
            mel.extend(f / 10 + 2 for f in spec)
            mel = mel[-MEL_KEEP:]
            window = np.stack(mel[-MEL_WINDOW:])[None, :, :, None].astype(np.float32)
            out.append(self.emb.run(None, {self.emb_in: window})[0].reshape(-1)[:EMB_DIM])
        return np.stack(out).astype(np.float32) if out else np.zeros((0, EMB_DIM), np.float32)

    def stream(self, audio: np.ndarray) -> np.ndarray:
        """Same numbers as stream_reference, batched."""
        n = len(audio) // CHUNK
        if n == 0:
            return np.zeros((0, EMB_DIM), np.float32)
        x = np.concatenate([np.zeros(OVERLAP, np.float32), audio[: n * CHUNK].astype(np.float32)])
        raws = np.stack([x[i * CHUNK : i * CHUNK + OVERLAP + CHUNK] for i in range(n)])
        raws = to_int16_scale(raws)
        # The mel model is NOT batch-independent (its dB floor is relative to the max of the whole input tensor), so
        # it runs one chunk at a time like the app; the embedding model is a plain CNN and batches exactly.
        spec = np.stack([self.mel.run(None, {self.mel_in: r[None]})[0].reshape(-1, MEL_BINS) for r in raws]) / 10 + 2
        per = spec.shape[1]
        frames = np.concatenate([np.ones((MEL_WINDOW, MEL_BINS), np.float32), spec.reshape(-1, MEL_BINS)]).astype(np.float32)
        wins = np.stack([frames[(i + 1) * per : (i + 1) * per + MEL_WINDOW] for i in range(n)])[:, :, :, None]
        embs = []
        for s in range(0, n, self.BATCH):
            embs.append(self.emb.run(None, {self.emb_in: wins[s : s + self.BATCH]})[0].reshape(-1, EMB_DIM))
        return np.concatenate(embs).astype(np.float32)


_worker: Features | None = None


def _embed_one(audio: np.ndarray) -> np.ndarray:
    global _worker
    if _worker is None:
        _worker = Features(threads=1)
    return _worker.stream(pcm_to_float(audio))


def embed_many(audios: list[np.ndarray], workers: int = 7, chunksize: int = 16) -> list[np.ndarray]:
    """Features.stream over many clips, in worker processes (one single-threaded session pair each). Long inputs (the
    10-min pieces of the negative stream) need chunksize=1, or several of them end up queued on one worker."""
    from multiprocessing import Pool

    if not audios:
        return []
    with Pool(min(workers, len(audios))) as pool:
        out = []
        for i, e in enumerate(pool.imap(_embed_one, audios, chunksize=chunksize)):
            out.append(e)
            if i % 1000 == 0:
                print(f"features {i}/{len(audios)}", flush=True)
        return out


# Embedding caches (content-addressed) for clips that never come from the user's recordings: the synthetic clips of
# generate.py and the test stream. They live in .cache/embeddings (the app's "apagar todos" does not touch .cache, so
# nothing derived from a recording may go there). Bump FEATURES_VERSION when Features.stream changes.
FEATURES_VERSION = "1"
EMBED_CACHE = CACHE / "embeddings"


def features_tag() -> str:
    return FEATURES_VERSION + "|" + "|".join(pin for _url, pin in FEATURE_MODELS.values())


def clip_digest(audio: np.ndarray) -> bytes:
    a = np.ascontiguousarray(audio)
    return hashlib.blake2b(f"{a.dtype.str}|{a.shape}|".encode() + a.tobytes(), digest_size=16).digest()


def embed_cached(audios: list[np.ndarray], cache: pathlib.Path, chunksize: int = 16) -> list[np.ndarray]:
    """embed_many, except that a clip whose exact samples are in `cache` is read back instead of recomputed. The
    cache is rewritten with exactly the clips of this call (it never grows past one data set)."""
    keys = [clip_digest(a) for a in audios]
    known: dict[bytes, np.ndarray] = {}
    if cache.exists():
        try:
            with np.load(cache, allow_pickle=False) as z:  # closed before the replace below (Windows)
                if str(z["tag"]) == features_tag():
                    offs, emb = z["offsets"], z["emb"]
                    known = {bytes(k): emb[offs[i] : offs[i + 1]] for i, k in enumerate(z["keys"])}
        except (OSError, KeyError, ValueError):
            known = {}
    missing = list(dict.fromkeys(k for k in keys if k not in known))
    first = {k: i for i, k in reversed(list(enumerate(keys)))}
    print(f"embeddings: {len(keys) - sum(k in missing for k in keys)} of {len(keys)} from the cache, {len(missing)} to compute", flush=True)
    if missing:
        for k, e in zip(missing, embed_many([audios[first[k]] for k in missing], chunksize=chunksize)):
            known[k] = e
    out = [known[k] for k in keys]
    uniq = list(dict.fromkeys(keys))
    cache.parent.mkdir(parents=True, exist_ok=True)
    tmp = cache.with_name(cache.stem + ".tmp.npz")
    np.savez(
        tmp,
        keys=np.frombuffer(b"".join(uniq), np.uint8).reshape(len(uniq), 16) if uniq else np.zeros((0, 16), np.uint8),
        offsets=np.concatenate([[0], np.cumsum([len(known[k]) for k in uniq])]).astype(np.int64),
        emb=np.concatenate([known[k] for k in uniq]).astype(np.float32) if uniq else np.zeros((0, EMB_DIM), np.float32),
        tag=np.array(features_tag()),
    )
    tmp.replace(cache)
    return out


def to_pcm16(x: np.ndarray) -> np.ndarray:
    return np.floor(np.clip(x, -1, 1) * 32767 + 0.5).astype(np.int16)


def save_clips(path: pathlib.Path, clips: list[np.ndarray]) -> None:
    """Many clips in one file (int16 PCM like a WAV, concatenated, with offsets): thousands of small WAVs are slow."""
    path.parent.mkdir(parents=True, exist_ok=True)
    pcm = np.concatenate([c if c.dtype == np.int16 else to_pcm16(c) for c in clips])
    offsets = np.concatenate([[0], np.cumsum([len(c) for c in clips])]).astype(np.int64)
    np.savez(path, pcm=pcm, offsets=offsets)


def pcm_to_float(x: np.ndarray) -> np.ndarray:
    """int16 PCM -> float32 the way a 16-bit WAV reads (x / 32768)."""
    return x.astype(np.float32) / 32768 if x.dtype == np.int16 else x


def load_clips(path: pathlib.Path) -> list[np.ndarray]:
    """The clips as int16 views (pcm_to_float converts one)."""
    z = np.load(path)
    pcm, offsets = z["pcm"], z["offsets"]
    return [pcm[offsets[i] : offsets[i + 1]] for i in range(len(offsets) - 1)]


def windows(embeddings: np.ndarray) -> np.ndarray:
    """Classifier inputs for every chunk that has 16 real embeddings (wake.ts scores 0 before that).
    Row k is the window ending at chunk k + 15."""
    if len(embeddings) < EMBEDDINGS:
        return np.zeros((0, EMBEDDINGS, EMB_DIM), np.float32)
    idx = np.arange(EMBEDDINGS - 1, len(embeddings))[:, None] + np.arange(-EMBEDDINGS + 1, 1)[None, :]
    return embeddings[idx]


class Classifier:
    def __init__(self, path: pathlib.Path) -> None:
        self.s = session(path, 2)
        self.inp = self.s.get_inputs()[0].name

    def scores(self, win: np.ndarray) -> np.ndarray:
        """One score per window, run one window at a time with the app's [1, 16, 96] shape."""
        return np.array([self.s.run(None, {self.inp: w[None]})[0].reshape(-1)[0] for w in win], np.float32)


def stream_scores(features: np.ndarray, classifier: Classifier) -> np.ndarray:
    """Per-chunk scores like WakeWordPipeline.push: 0 for the first 15 chunks, then the classifier."""
    win = windows(features)
    lead = min(len(features), EMBEDDINGS - 1)
    return np.concatenate([np.zeros(lead, np.float32), classifier.scores(win)])


def fires(scores: np.ndarray, threshold: float, needed: int = NEEDED) -> int:
    """ConsecutiveTrigger: how many triggers (two in a row >= threshold, then 25 chunks of refractory)."""
    run = quiet = count = 0
    for s in scores:
        if quiet > 0:
            quiet -= 1
            continue
        run = run + 1 if s >= threshold else 0
        if run >= needed:
            count += 1
            run = 0
            quiet = REFRACTORY
    return count
