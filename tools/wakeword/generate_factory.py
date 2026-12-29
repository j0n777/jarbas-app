"""Factory data set for the "Jarbas" classifier: many speakers, strong augmentation, speaker-disjoint splits.

Every (voice, speaker, phonemizer) is one job: it synthesizes with Piper (3 draws of speed / phoneme noise), augments
(pitch, room impulse responses, microphone band-limit, gain, background noise / music / babble at several SNRs), extracts
the openWakeWord features on the spot and writes ONE shard to .cache/factory/shards/ (float16 embeddings + one manifest
row per clip). Nothing but embeddings is kept for train clips; validation / test jobs also keep their negative speech so
that continuous negative streams can be assembled from speakers the model never trained on.

  python generate_factory.py [--workers 7] [--limit N]    # shards (resumable: finished shards are skipped)
  python generate_factory.py --streams                    # the validation and test negative streams
Voices: voices_extra.py (splits by speaker are decided there). Texts: factory_text.py. Windows' own TTS voices (SAPI
Maria / Zira, OneCore Daniel / Maria) are TEST ONLY and come through sapi_synth.ps1."""
from __future__ import annotations

import argparse
import hashlib
import json
import pathlib
import subprocess
import tempfile
import time

import numpy as np
from scipy.signal import resample_poly

import factory_text as T
import voices_extra as V
from common import CACHE, SR, Features, pcm_to_float, save_16k, to_pcm16
from factory_audio import background, babble, render
from generate import Espeak, trim

FACTORY = CACHE / "factory"
SHARDS = FACTORY / "shards"
STREAMS = FACTORY / "streams"
LENGTHS = [0.8, 0.85, 0.9, 0.95, 1.0, 1.05, 1.1, 1.2, 1.25]  # length_scale = 1 / speed: speeds 0.8 - 1.25
NOISE_SCALES = [0.3, 0.5, 0.667, 0.8, 1.0]
NOISE_WS = [0.5, 0.6, 0.75, 0.9, 1.0]
DRAWS = 2
EXTRA_NATIVE = 10
SAPI_COPIES = 3
PRE_EN = ["hey", "ok", "hello", "excuse me", "so"]
PRE_ES = ["oye", "hola", "vale", "perdona", "bueno"]


def seed_of(key: str) -> int:
    return int(hashlib.sha256(key.encode()).hexdigest()[:12], 16)


def ptbr_config(voice: str) -> pathlib.Path:
    """The voice's own config with the phonemizer switched to Brazilian Portuguese (derived copy, outside the pinned
    files): the foreign speaker's timbre says "Jarbas" with Portuguese phonemes (the ones the model's alphabet has)."""
    dest = FACTORY / "configs" / f"{voice}.ptbr.onnx.json"
    if not dest.exists():
        cfg = json.loads((V.VOICE_DIR / f"{voice}.onnx.json").read_text(encoding="utf-8"))
        cfg.setdefault("espeak", {})["voice"] = "pt-br"
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(json.dumps(cfg, ensure_ascii=False), encoding="utf-8")
    return dest


def piper(texts: list[str], voice: str, config: pathlib.Path, speaker: int | None, length: float, noise: float, noise_w: float) -> list[np.ndarray]:
    exe = CACHE / "engines" / "piper" / "piper.exe"
    cmd = [str(exe), "--model", str(V.onnx_path(voice)), "--config", str(config), "--json-input", "--length_scale", str(length), "--noise_scale", str(noise), "--noise_w", str(noise_w), "--sentence_silence", "0"]
    if speaker is not None:
        cmd += ["--speaker", str(speaker)]
    with tempfile.TemporaryDirectory() as tmp:
        lines = [json.dumps({"text": t, "output_file": str(pathlib.Path(tmp) / f"{i}.wav")}, ensure_ascii=False) for i, t in enumerate(texts)]
        for attempt in range(4):  # piper.exe now and then dies on startup (0xC0000409); a retry is enough
            try:
                subprocess.run(cmd, input="\n".join(lines) + "\n", text=True, encoding="utf-8", check=True, capture_output=True, cwd=str(exe.parent))
                break
            except subprocess.CalledProcessError:
                if attempt == 3:
                    raise
                time.sleep(2)
        return [load_any(pathlib.Path(tmp) / f"{i}.wav") for i in range(len(texts))]


def load_any(path: pathlib.Path) -> np.ndarray:
    import soundfile as sf

    a, rate = sf.read(str(path), dtype="float32", always_2d=True)
    a = a.mean(axis=1) if a.shape[1] > 1 else a[:, 0]
    if rate != SR:
        g = int(np.gcd(rate, SR))
        a = resample_poly(a, SR // g, rate // g).astype(np.float32)
    return a.astype(np.float32)


_feats: Features | None = None


def feats() -> Features:
    global _feats
    if _feats is None:
        _feats = Features(threads=1)
    return _feats


def embed(clip: np.ndarray) -> np.ndarray:
    return feats().stream(pcm_to_float(to_pcm16(clip))).astype(np.float16)


class Shard:
    def __init__(self, job_id: str) -> None:
        self.id = job_id
        self.emb: list[np.ndarray] = []
        self.rows: list[dict] = []
        self.pool: list[tuple[np.ndarray, str, str]] = []  # (int16 audio, kind, text) negatives kept for the streams

    def add(self, clip: np.ndarray, label: int, start: float, end: float, kind: str, **meta) -> None:
        self.emb.append(embed(clip))
        self.rows.append({"label": label, "start": round(start, 3), "end": round(end, 3), "kind": kind, **meta})

    def save(self) -> None:
        SHARDS.mkdir(parents=True, exist_ok=True)
        offsets = np.concatenate([[0], np.cumsum([len(e) for e in self.emb])]).astype(np.int64)
        data = {"emb": np.concatenate(self.emb) if self.emb else np.zeros((0, 96), np.float16), "offsets": offsets, "rows": np.array(json.dumps(self.rows))}
        if self.pool:
            data["pool_pcm"] = np.concatenate([p[0] for p in self.pool])
            data["pool_offsets"] = np.concatenate([[0], np.cumsum([len(p[0]) for p in self.pool])]).astype(np.int64)
            data["pool_meta"] = np.array(json.dumps([[p[1], p[2]] for p in self.pool]))
        tmp = SHARDS / f"{self.id}.tmp.npz"
        np.savez(tmp, **data)
        tmp.replace(SHARDS / f"{self.id}.npz")


def make_jobs(round_id: int = 0) -> list[dict]:
    """Round 0 = every speaker once. Round n > 0 = more TRAIN data with new seeds: every train speaker again, and the
    native Portuguese voices (the closest to the real user) EXTRA_NATIVE more times (val / test never change)."""
    jobs = []
    for voice in V.ALL_VOICES:
        if not V.onnx_path(voice).exists():
            raise SystemExit(f"{voice} missing: run fetch.py")
        for spk, split in V.speakers_of(voice):
            variants = ["native"] if V.is_pt(voice) else ["ptbr"] + (["native"] if seed_of(f"{voice}#{spk}#native") % 100 < (60 if voice.startswith("es") else 35) else [])
            for variant in variants:
                base = f"{split}-{voice}-{'s' if spk is None else spk}-{variant}"
                if round_id == 0:
                    jobs.append({"id": base, "voice": voice, "speaker": spk, "split": split, "variant": variant})
                elif split == "train":
                    copies = EXTRA_NATIVE if V.is_pt(voice) else 1
                    for k in range(copies):
                        jobs.append({"id": f"{base}-r{round_id}x{k}", "voice": voice, "speaker": spk, "split": split, "variant": variant})
    return jobs


def run_job(job: dict) -> tuple[str, int, float]:
    try:
        return _run_job(job)
    except Exception as e:  # one broken job must not stop the run; the next invocation retries it
        print(f"FAILED {job['id']}: {e!r}"[:300], flush=True)
        return job["id"], 0, 0.0


def _run_job(job: dict) -> tuple[str, int, float]:
    if (SHARDS / f"{job['id']}.npz").exists():
        return job["id"], 0, 0.0
    t0 = time.time()
    r = np.random.default_rng(seed_of(job["id"]))
    voice, split, variant, spk = job["voice"], job["split"], job["variant"], job["speaker"]
    config = ptbr_config(voice) if variant == "ptbr" else V.VOICE_DIR / f"{voice}.onnx.json"
    pt_speech = V.is_pt(voice) or variant == "ptbr"
    lang = "pt" if pt_speech else voice[:2]
    sentences = T.PT_SENTENCES[split] if pt_speech else (T.ES_SENTENCES if lang == "es" else T.EN_SENTENCES)
    near = (T.NEAR_TEST if split == "test" else T.NEAR_TRAIN) if pt_speech else T.EN_ES_NEAR + r.choice(T.NEAR_TRAIN, 3).tolist()
    commands = T.COMMANDS_ALL if pt_speech else sentences
    prefixes = PREFIXES_BY[lang]
    sh = Shard(job["id"])
    meta = {"split": split, "voice": voice, "speaker": -1 if spk is None else spk, "variant": variant}
    # train gets a bit more augmentation per base utterance than the held-out sets (they are still ~2 per utterance)
    pool: list[np.ndarray] = []
    for _ in range(DRAWS):
        length, ns, nw = float(r.choice(LENGTHS)), float(r.choice(T_NS)), float(r.choice(T_NW))
        pos_words = [str(w) for w in r.choice(T.POSITIVE_WORDS, 4, replace=False)] + ["Jarbas"]
        cmds = [str(r.choice(commands))]
        pre = [str(w) for w in r.choice(prefixes, 2, replace=False)]
        nears = [str(w) for w in r.choice(near, 3, replace=False)]
        negs = [str(s) for s in r.choice([s for s in sentences if len(s.split()) <= 8] or sentences, 2, replace=False)]
        texts = pos_words + cmds + pre + nears + negs
        out = [trim(a) for a in piper(texts, voice, config, spk, length, ns, nw)]
        pw, cm, pr, nr, ng = out[:5], out[5:6], out[6:8], out[8:11], out[11:]
        pool += ng + nr
        for text, base in zip(pos_words, pw):
            for _k in range(2):
                clip, s, e = render(base, r, pool)
                sh.add(clip, 1, s, e, "synthetic", text=text, length=length, **meta)
        jar = pw[-1]
        for c in cm:
            joined = np.concatenate([jar, np.zeros(int(SR * r.uniform(0.08, 0.35)), np.float32), c])
            clip, s, e = render(joined, r, pool, speech_end=len(jar))
            sh.add(clip, 1, s, e, "followed", **meta)
        for before in pr:
            joined = np.concatenate([before, np.zeros(int(SR * r.uniform(0.0, 0.4)), np.float32), jar])
            clip, s, e = render(joined, r, pool, word_len=len(jar))
            sh.add(clip, 1, s, e, "preceded", **meta)
        for text, base in zip(nears, nr):
            for _k in range(2):
                clip, _s, _e = render(base, r, pool)
                sh.add(clip, 0, 0.0, 0.0, "confusable", text=text, **meta)
        for text, base in zip(negs, ng):
            for _k in range(2):
                clip, _s, _e = render(base, r, pool)
                sh.add(clip, 0, 0.0, 0.0, "speech", text=text, **meta)
        for base in (ng + nr)[:2]:  # "TV": speech over loud music / other talkers (low SNR), a hard negative
            clip, _s, _e = render(base, r, pool, snr_range=(-3.0, 8.0), noisy=1.0, kind=str(r.choice(["music", "music", "babble"])))
            sh.add(clip, 0, 0.0, 0.0, "tv", text="", **meta)
        if split != "train":
            sh.pool += [(to_pcm16(a), "speech", "") for a in ng] + [(to_pcm16(a), "confusable", "") for a in nr]
    for _ in range(2):  # babble: other utterances of this speaker pool mixed on top of each other
        n = int(SR * r.uniform(3, 6))
        sh.add(babble(n, pool, r) * 10 ** (r.uniform(-38, -14) / 20) + background("pink", n, pool, r) * 10 ** (-52 / 20), 0, 0.0, 0.0, "babble", **meta)
    sh.save()
    return job["id"], len(sh.rows), time.time() - t0


PREFIXES_BY = {"pt": T.PREFIXES, "en": PRE_EN, "es": PRE_ES}
T_NS = NOISE_SCALES
T_NW = NOISE_WS


def run_neg(job: dict) -> tuple[str, int, float]:
    """Long negative clips (about 20 s each): many sentences and near-words in a row, over music / TV / babble / noise.
    Train speakers only. Cheap way to give the classifier hours of varied non-wake audio."""
    jid = "train-neg-" + job["id"].split("-", 1)[1]
    if (SHARDS / f"{jid}.npz").exists():
        return jid, 0, 0.0
    try:
        t0 = time.time()
        r = np.random.default_rng(seed_of(jid))
        voice, spk, variant = job["voice"], job["speaker"], job["variant"]
        config = ptbr_config(voice) if variant == "ptbr" else V.VOICE_DIR / f"{voice}.onnx.json"
        pt_speech = V.is_pt(voice) or variant == "ptbr"
        lang = "pt" if pt_speech else voice[:2]
        sentences = T.PT_SENTENCES["train"] if pt_speech else (T.ES_SENTENCES if lang == "es" else T.EN_SENTENCES)
        near = T.NEAR_TRAIN if pt_speech else T.EN_ES_NEAR + T.NEAR_TRAIN[:10]
        texts = [str(s) for s in r.choice([s for s in sentences if len(s.split()) <= 9] or sentences, 9, replace=False)] + [str(w) for w in r.choice(near, 5, replace=False)]
        out = [trim(a) for a in piper(texts, voice, config, spk, float(r.choice(LENGTHS)), float(r.choice(T_NS)), float(r.choice(T_NW)))]
        sh = Shard(jid)
        meta = {"split": "train", "voice": voice, "speaker": -1 if spk is None else spk, "variant": variant}
        for _ in range(3):
            parts = []
            for _k in range(int(r.integers(4, 8))):
                parts += [out[int(r.integers(len(out)))], np.zeros(int(SR * r.uniform(0.1, 1.2)), np.float32)]
            clip, _s, _e = render(np.concatenate(parts), r, out, snr_range=(-3.0, 25.0), kind=str(r.choice(["music", "babble", "pink", "music", "fan", "keyboard"])), pitch_range=2.5)
            sh.add(clip, 0, 0.0, 0.0, "longneg", text="", **meta)
        sh.save()
        return jid, len(sh.rows), time.time() - t0
    except Exception as e:
        print(f"FAILED {jid}: {e!r}"[:300], flush=True)
        return jid, 0, 0.0


def run_bulk(_arg: str) -> tuple[str, int, float]:
    """Voice-independent negatives (noise, music, silence) and eSpeak NG voices (train / val only)."""
    t0 = time.time()
    out = []
    r = np.random.default_rng(seed_of("bulk"))
    for part in range(8):
        jid = f"train-bulk-{part}"
        if (SHARDS / f"{jid}.npz").exists():
            continue
        r = np.random.default_rng(seed_of(jid))
        sh = Shard(jid)
        meta = {"split": "train" if part < 7 else "val", "voice": "-", "speaker": -1, "variant": "-"}
        for i in range(150):
            n = int(SR * r.uniform(2, 5))
            kind = str(r.choice(["white", "pink", "brown", "fan", "keyboard", "hum", "music", "music", "music"]))
            sh.add(background(kind, n, [], r) * 10 ** (r.uniform(-58, -12) / 20), 0, 0.0, 0.0, "noise", **meta)
        for i in range(3):
            sh.add(np.zeros(int(SR * r.uniform(2, 4)), np.float32), 0, 0.0, 0.0, "silence", **meta)
        es = Espeak()
        for c in range(40):
            voice, rate, pt, rg = es.random_voice(r)
            text = str(r.choice(T.POSITIVE_WORDS))
            base = trim(es.say(text, voice, rate, pt, rg))
            for _k in range(2):
                clip, s, e = render(base, r, [])
                sh.add(clip, 1, s, e, "espeak", text=text, **{**meta, "voice": "espeak"})
            if c % 3 == 0:
                cmd = trim(es.say(str(r.choice(T.COMMANDS_ALL)), voice, rate, pt, rg))
                jar = trim(es.say("Jarbas", voice, rate, pt, rg))
                clip, s, e = render(np.concatenate([jar, np.zeros(int(SR * 0.2), np.float32), cmd]), r, [], speech_end=len(jar))
                sh.add(clip, 1, s, e, "followed", **{**meta, "voice": "espeak"})
            if c % 2 == 0:
                for text in r.choice(T.NEAR_TRAIN + T.PT_SENTENCES["train"], 3):
                    clip, _s, _e = render(trim(es.say(str(text), voice, rate, pt, rg)), r, [])
                    sh.add(clip, 0, 0.0, 0.0, "speech", text=str(text), **{**meta, "voice": "espeak"})
        sh.save()
        out.append(len(sh.rows))
    return "bulk", sum(out), time.time() - t0


def sapi_texts(split: str = "test") -> list[dict]:
    items = [{"id": f"p{i}", "text": t} for i, t in enumerate(T.POSITIVE_WORDS)]
    items += [{"id": f"c{i}", "text": t} for i, t in enumerate(T.COMMANDS_ALL)]
    items += [{"id": f"x{i}", "text": t} for i, t in enumerate(T.PREFIXES)]
    items += [{"id": f"n{i}", "text": t} for i, t in enumerate(T.NEAR_WORDS)]
    items += [{"id": f"s{i}", "text": t} for i, t in enumerate(T.PT_SENTENCES[split][:90])]
    return items


def run_sapi(arg: str) -> tuple[str, int, float]:
    """Windows' own engines: every voice / rate folder written by sapi_synth.ps1. The OneCore voices (Daniel, Maria)
    are TEST ONLY; the desktop SAPI voices (Maria, Zira) train, on TRAIN sentences, `copies` times with new seeds."""
    t0 = time.time()
    voice_dir, split, k = arg.split("|")
    base = pathlib.Path(voice_dir)
    jid = f"{split}-sapi-{base.parent.name}-{base.name}" + (f"-k{k}" if k != "0" else "")
    if (SHARDS / f"{jid}.npz").exists():
        return jid, 0, 0.0
    r = np.random.default_rng(seed_of(jid))
    items = {i["id"]: i["text"] for i in sapi_texts(split)}
    audio = {k: trim(load_any(base / f"{k}.wav")) for k in items if (base / f"{k}.wav").exists()}
    sh = Shard(jid)
    meta = {"split": split, "voice": "sapi:" + base.parent.name, "speaker": -1, "variant": "sapi", "rate": base.name}
    pool = [a for k, a in audio.items() if k[0] in "sn"]
    jar = audio["p0"]
    for k, a in audio.items():
        if k[0] == "p":
            for _k in range(3):
                clip, s, e = render(a, r, pool)
                sh.add(clip, 1, s, e, "synthetic", text=items[k], **meta)
        elif k[0] == "c":
            joined = np.concatenate([jar, np.zeros(int(SR * 0.2), np.float32), a])
            for _k in range(2):
                clip, s, e = render(joined, r, pool, speech_end=len(jar))
                sh.add(clip, 1, s, e, "followed", **meta)
        elif k[0] == "x":
            joined = np.concatenate([a, np.zeros(int(SR * 0.1), np.float32), jar])
            clip, s, e = render(joined, r, pool, word_len=len(jar))
            sh.add(clip, 1, s, e, "preceded", **meta)
        elif k[0] in "ns":
            clip, _s, _e = render(a, r, pool)
            sh.add(clip, 0, 0.0, 0.0, "confusable" if k[0] == "n" else "speech", text=items[k], **meta)
            sh.pool.append((to_pcm16(a), "confusable" if k[0] == "n" else "speech", items[k]))
    sh.save()
    return jid, len(sh.rows), time.time() - t0


def _init() -> None:
    feats()


def run_pool(fn, args, workers: int, label: str) -> None:
    from multiprocessing import Pool

    t0 = time.time()
    done = n = 0
    with Pool(workers, initializer=_init) as pool:
        for jid, count, secs in pool.imap_unordered(fn, args, chunksize=1):
            done += 1
            n += count
            print(f"[{label}] {done}/{len(args)} {jid}: {count} clips in {secs:.0f}s (total {n} clips, {(time.time() - t0) / 60:.1f} min)", flush=True)


def build_stream(split: str, seconds: float, seed: int) -> None:
    """A continuous negative stream from the speakers (and Windows voices) of `split`: speech (20 % near-words) with
    pauses over a drifting noise floor, noise, music, babble, speech over music ("TV") and digital silence."""
    from factory_audio import level, music as mus, room

    r = np.random.default_rng(seed)
    pool: list[tuple[np.ndarray, str]] = []
    for f in sorted(SHARDS.glob(f"{split}-*.npz")):
        with np.load(f, allow_pickle=False) as z:
            if "pool_pcm" not in z.files:
                continue
            pcm, off, meta = z["pool_pcm"], z["pool_offsets"], json.loads(str(z["pool_meta"]))
            pool += [(pcm_to_float(pcm[off[i] : off[i + 1]]), meta[i][0]) for i in range(len(meta))]
    if not pool:
        raise SystemExit(f"no {split} pool in {SHARDS}: run the shards first")
    speech = [a for a, k in pool if k == "speech"]
    near = [a for a, k in pool if k == "confusable"]
    parts: list[np.ndarray] = []
    segs: list[dict] = []
    stats: dict[str, float] = {}
    t = 0.0
    while t < seconds:
        roll = r.random()
        if roll < 0.60:
            a = near[int(r.integers(len(near)))] if (r.random() < 0.2 and near) else speech[int(r.integers(len(speech)))]
            seg, _, _ = render(a, r, [b for b, _ in pool[:: max(1, len(pool) // 300)]], pitch_range=3.0)
            kind = "speech"
        elif roll < 0.70:
            n = int(SR * r.uniform(3, 15))
            seg = background(str(r.choice(["white", "pink", "brown", "fan", "keyboard", "hum"])), n, [], r) * 10 ** (r.uniform(-55, -18) / 20)
            kind = "noise"
        elif roll < 0.80:
            n = int(SR * r.uniform(5, 25))
            seg = mus(n, r) * 10 ** (r.uniform(-45, -12) / 20)
            kind = "music"
        elif roll < 0.88:
            n = int(SR * r.uniform(4, 14))
            seg = babble(n, speech[:: max(1, len(speech) // 400)], r) * 10 ** (r.uniform(-40, -16) / 20)
            kind = "babble"
        elif roll < 0.97:  # TV: speech (a few utterances in a row) over music or room noise, with room reverb
            n = int(SR * r.uniform(6, 20))
            tv = babble(n, speech[:: max(1, len(speech) // 400)], r)
            bg = mus(n, r) if r.random() < 0.6 else background("pink", n, [], r)
            seg = level(room(tv, r), r, -34, -16) + bg * 10 ** (r.uniform(-48, -22) / 20)
            kind = "tv"
        else:
            seg = np.zeros(int(SR * r.uniform(2, 8)), np.float32)
            kind = "silence"
        seg = np.clip(seg, -0.98, 0.98).astype(np.float32)
        segs.append({"at": round(t, 2), "kind": kind})
        parts.append(seg)
        stats[kind] = stats.get(kind, 0.0) + len(seg) / SR
        t += len(seg) / SR
    stream = np.concatenate(parts)
    STREAMS.mkdir(parents=True, exist_ok=True)
    save_16k(STREAMS / f"{split}.wav", stream)
    (STREAMS / f"{split}.json").write_text(json.dumps({"seconds": len(stream) / SR, "parts": {k: round(v, 1) for k, v in stats.items()}, "pool": len(pool), "segments": segs}), encoding="utf-8")
    print(f"{split} stream: {len(stream) / SR / 3600:.2f} h, {({k: round(v / 60, 1) for k, v in stats.items()})} min", flush=True)


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--workers", type=int, default=7)
    p.add_argument("--limit", type=int, default=0, help="only the first N jobs of each split (pilot run)")
    p.add_argument("--streams", action="store_true", help="assemble the val / test negative streams from the finished shards")
    p.add_argument("--only", choices=["train", "val", "test"], default=None)
    p.add_argument("--no-bulk", action="store_true")
    p.add_argument("--neg", action="store_true", help="long negative clips for every train speaker (train-neg-* shards)")
    p.add_argument("--round", type=int, default=0, help="n > 0: extra train shards with new seeds (round 0 is the base set)")
    args = p.parse_args()
    from generate import check_engines

    check_engines()
    V.check_extra()
    if args.streams:
        build_stream("val", 3700.0, 4242)
        build_stream("test", 4000.0, 2424)
        return
    if args.neg:
        base = [j for j in make_jobs(0) if j["split"] == "train"]
        run_pool(run_neg, base, args.workers, "neg")
        return
    jobs = make_jobs(args.round)
    if args.round:
        args.no_bulk = True
    if args.only:
        jobs = [j for j in jobs if j["split"] == args.only]
    if args.limit:
        keep = []
        for s in ("train", "val", "test"):
            keep += [j for j in jobs if j["split"] == s][: args.limit]
        jobs = keep
    counts = {s: sum(j["split"] == s for j in jobs) for s in ("train", "val", "test")}
    print(f"{len(jobs)} jobs {counts}", flush=True)
    FACTORY.mkdir(parents=True, exist_ok=True)
    sapi_jobs = []
    for d in sorted(d for d in (FACTORY / "sapi").glob("*/*") if d.is_dir()) if (FACTORY / "sapi").exists() else []:
        if d.parent.name.startswith("OC_"):
            sapi_jobs.append(f"{d}|test|0")
    for d in sorted(d for d in (FACTORY / "sapi_train").glob("*/*") if d.is_dir()) if (FACTORY / "sapi_train").exists() else []:
        if not d.parent.name.startswith("OC_"):
            sapi_jobs += [f"{d}|train|{k}" for k in range(SAPI_COPIES)]
    if args.only is None and not args.limit:
        run_pool(run_sapi, sapi_jobs, min(args.workers, max(1, len(sapi_jobs))), "sapi")
    run_pool(run_job, jobs, args.workers, "job")
    if not args.no_bulk and args.only in (None, "train") and not args.limit:
        run_pool(run_bulk, ["x"], 1, "bulk")


if __name__ == "__main__":
    main()
