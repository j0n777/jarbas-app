"""Embeddings of every train/val clip (cached in data/features-train.npz), a 1536 -> H -> 1 MLP trained with numpy
(Adam, weighted BCE, dropout, input jitter; input standardisation folded into the first layer at export), optionally an
ensemble of seeds merged into one MLP that averages their logits, exported to out/jarbas.onnx (input x [1,16,96],
output y [1,1], sigmoid) and cross-checked against onnxruntime.

Window labels (chunk k = the window of the 16 embeddings ending at chunk k):
  positive  E - 1 <= k <= E + 6 (--pos-before/--pos-after), where E is the chunk holding the end of the wake word
            (the app needs 2 in a row; the score may peak up to ~0.5 s after the word);
  negative  every window of a negative clip; in a positive clip, windows ending before the wake word starts, or
            more than 26 chunks after it ends (it has left the 16-embedding x 76-frame receptive field);
  ignored   windows that hold only part of the wake word, or its tail end."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import pathlib

import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper

from common import CHUNK, DATA, EMB_DIM, EMBED_CACHE, EMBEDDINGS, OUT, SR, Classifier, embed_cached, embed_many, load_clips, sha256

GONE_AFTER = 26


def manifest(splits: tuple[str, ...]) -> list[dict]:
    return [r for r in (json.loads(line) for line in (DATA / "manifest.jsonl").open(encoding="utf-8")) if r["split"] in splits]


def cached_embeddings(rows: list[dict], name: str) -> tuple[np.ndarray, np.ndarray]:
    """All clips' embeddings concatenated, plus each clip's offset (offsets[-1] = total). data/features-<name>.npz
    holds this exact data set (same clips.npz and rows); otherwise the synthetic clips come from the content cache in
    .cache/embeddings (unchanged across retrains) and only the user's clips (kind "user") are embedded again."""
    key = hashlib.sha256((sha256(DATA / "clips.npz") + json.dumps(rows)).encode()).hexdigest()
    cache = DATA / f"features-{name}.npz"
    if cache.exists():
        z = np.load(cache)
        if str(z["key"]) == key:
            return z["emb"], z["offsets"]
    clips = load_clips(DATA / "clips.npz")
    synth = [i for i, r in enumerate(rows) if r["kind"] != "user"]
    user = [i for i, r in enumerate(rows) if r["kind"] == "user"]
    embs: list[np.ndarray] = [np.zeros((0, EMB_DIM), np.float32)] * len(rows)
    for i, e in zip(synth, embed_cached([clips[rows[i]["index"]] for i in synth], EMBED_CACHE / f"{name}.npz")):
        embs[i] = e
    for i, e in zip(user, embed_many([clips[rows[i]["index"]] for i in user])):
        embs[i] = e
    offsets = np.concatenate([[0], np.cumsum([len(e) for e in embs])]).astype(np.int64)
    emb = np.concatenate(embs).astype(np.float32)
    np.savez(cache, emb=emb, offsets=offsets, key=np.array(key))
    return emb, offsets


def samples(rows: list[dict], offsets: np.ndarray, pos_before: int, pos_after: int) -> tuple[np.ndarray, np.ndarray]:
    """(global index of each window's last embedding, label)."""
    idx, lab = [], []
    for i, r in enumerate(rows):
        n = int(offsets[i + 1] - offsets[i])
        ends = np.arange(EMBEDDINGS - 1, n)
        if r["label"] == 1:
            end = int(r["end"] * SR) // CHUNK
            start = int(r["start"] * SR) // CHUNK
            pos = ends[(ends >= end - pos_before) & (ends <= end + pos_after)]
            neg = ends[(ends < start) | (ends > end + GONE_AFTER)]
            idx += [offsets[i] + pos, offsets[i] + neg]
            lab += [np.ones(len(pos), np.float32), np.zeros(len(neg), np.float32)]
        else:
            idx.append(offsets[i] + ends)
            lab.append(np.zeros(len(ends), np.float32))
    return np.concatenate(idx).astype(np.int64), np.concatenate(lab)


OFFS = np.arange(-EMBEDDINGS + 1, 1)


def gather(emb: np.ndarray, last: np.ndarray) -> np.ndarray:
    return emb[last[:, None] + OFFS[None, :]].reshape(len(last), EMBEDDINGS * EMB_DIM)


def sigmoid(z: np.ndarray) -> np.ndarray:
    return 1 / (1 + np.exp(-np.clip(z, -40, 40)))


def train(emb, last, y, mean, std, hidden, epochs, lr, pos_weight, neg_weight, batch=512, decay=1e-4, dropout=0.2, seed=0, input_noise=0.0, tag=""):
    rng = np.random.default_rng(seed)
    d = EMBEDDINGS * EMB_DIM
    params = [
        rng.normal(0, np.sqrt(2 / d), (d, hidden)).astype(np.float32),
        np.zeros(hidden, np.float32),
        rng.normal(0, np.sqrt(2 / hidden), (hidden, 1)).astype(np.float32),
        np.zeros(1, np.float32),
    ]
    m = [np.zeros_like(p) for p in params]
    v = [np.zeros_like(p) for p in params]
    t = 0
    for epoch in range(epochs):
        order = rng.permutation(len(last))
        rate = lr * 0.5 * (1 + np.cos(np.pi * epoch / epochs))  # cosine decay
        loss_sum = 0.0
        for s in range(0, len(order), batch):
            b = order[s : s + batch]
            xb = (gather(emb, last[b]) - mean) / std
            if input_noise > 0:  # augmentation in feature space: jitter every standardised input
                xb = xb + rng.standard_normal(xb.shape, dtype=np.float32) * input_noise
            yb = y[b, None]
            w1, b1, w2, b2 = params
            pre = xb @ w1 + b1
            h = np.maximum(0, pre)
            mask = (rng.random(h.shape) >= dropout).astype(np.float32) / (1 - dropout)
            hd = h * mask
            p = sigmoid(hd @ w2 + b2)
            weight = np.where(yb == 1, pos_weight, neg_weight)
            loss_sum += float(-(weight * (yb * np.log(p + 1e-7) + (1 - yb) * np.log(1 - p + 1e-7))).sum())
            gz = (p - yb) * weight / len(b)
            gw2 = hd.T @ gz
            gb2 = gz.sum(0)
            gh = (gz @ w2.T) * mask * (pre > 0)
            grads = [xb.T @ gh + decay * w1, gh.sum(0), gw2 + decay * w2, gb2]
            t += 1
            for i, g in enumerate(grads):
                m[i] = 0.9 * m[i] + 0.1 * g
                v[i] = 0.999 * v[i] + 0.001 * g * g
                params[i] -= rate * (m[i] / (1 - 0.9**t)) / (np.sqrt(v[i] / (1 - 0.999**t)) + 1e-8)
        print(f"{tag}epoch {epoch + 1}/{epochs} loss {loss_sum / len(order):.4f}", flush=True)
    return params


def train_member(emb, last, y, mean, std, hp: dict, k: int, tag: str):
    return train(emb, last, y, mean, std, hp["hidden"], hp["epochs"], hp["lr"], hp["pos_weight"], hp["neg_weight"], decay=hp["decay"], dropout=hp["dropout"], seed=hp["seed"] + k, input_noise=hp["input_noise"], tag=tag)


_member_job: tuple | None = None


def _init_member(*job) -> None:
    global _member_job
    _member_job = job


def _member(k: int):
    emb, last, y, mean, std, hp = _member_job
    return train_member(emb, last, y, mean, std, hp, k, f"member {k + 1}: ")


def fold(params, mean, std):
    """Standardisation folded into the first layer: ((x - mean) / std) @ w1 + b1 == x @ w1' + b1'."""
    w1, b1, w2, b2 = params
    w1f = (w1 / std[:, None]).astype(np.float32)
    b1f = (b1 - (mean / std) @ w1).astype(np.float32)
    return [w1f, b1f, w2, b2]


def merge(members):
    """An ensemble that averages the members' logits is itself one MLP: hidden layers side by side, output weights / k."""
    k = len(members)
    w1 = np.concatenate([m[0] for m in members], axis=1)
    b1 = np.concatenate([m[1] for m in members])
    w2 = (np.concatenate([m[2] for m in members], axis=0) / k).astype(np.float32)
    b2 = (sum(m[3] for m in members) / k).astype(np.float32)
    return [w1, b1, w2, b2]


def forward(params, x: np.ndarray) -> np.ndarray:
    w1, b1, w2, b2 = params
    return sigmoid(np.maximum(0, x @ w1 + b1) @ w2 + b2)[:, 0]


def export(params, path: pathlib.Path, meta: dict[str, str]) -> None:
    w1, b1, w2, b2 = params
    nodes = [
        helper.make_node("Reshape", ["x", "shape"], ["flat"]),
        helper.make_node("MatMul", ["flat", "w1"], ["h0"]),
        helper.make_node("Add", ["h0", "b1"], ["h1"]),
        helper.make_node("Relu", ["h1"], ["h2"]),
        helper.make_node("MatMul", ["h2", "w2"], ["z0"]),
        helper.make_node("Add", ["z0", "b2"], ["z1"]),
        helper.make_node("Sigmoid", ["z1"], ["y"]),
    ]
    init = [
        numpy_helper.from_array(np.array([-1, EMBEDDINGS * EMB_DIM], np.int64), "shape"),
        numpy_helper.from_array(w1, "w1"),
        numpy_helper.from_array(b1, "b1"),
        numpy_helper.from_array(w2, "w2"),
        numpy_helper.from_array(b2, "b2"),
    ]
    graph = helper.make_graph(
        nodes, "jarbas", [helper.make_tensor_value_info("x", TensorProto.FLOAT, [1, EMBEDDINGS, EMB_DIM])], [helper.make_tensor_value_info("y", TensorProto.FLOAT, [1, 1])], init
    )
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 13)], producer_name="jarbas-wakeword", producer_version="1")
    model.ir_version = 8
    for k, v in meta.items():
        model.metadata_props.add(key=k, value=v)
    onnx.checker.check_model(model)
    path.parent.mkdir(parents=True, exist_ok=True)
    onnx.save(model, str(path))


def main() -> None:
    p = argparse.ArgumentParser()
    # defaults = the shipped model (see RESULTS.md and the model's jarbas.train metadata)
    p.add_argument("--hidden", type=int, default=128)
    p.add_argument("--epochs", type=int, default=20)
    p.add_argument("--lr", type=float, default=1e-3)
    p.add_argument("--pos-weight", type=float, default=1.0)
    p.add_argument("--neg-weight", type=float, default=8.0)
    p.add_argument("--dropout", type=float, default=0.5)
    p.add_argument("--seed", type=int, default=0)
    p.add_argument("--ensemble", type=int, default=4, help="train this many seeds and average their logits (one MLP)")
    p.add_argument("--decay", type=float, default=1e-3)
    p.add_argument("--input-noise", type=float, default=0.5)
    p.add_argument("--pos-before", type=int, default=1, help="positive windows start this many chunks before the end chunk")
    p.add_argument("--pos-after", type=int, default=6, help="... and end this many chunks after it")
    p.add_argument("--exclude-voice", default=None, help="leave-one-voice-out experiment: train without this Piper voice")
    p.add_argument("--out", type=pathlib.Path, default=OUT / "jarbas.onnx")
    p.add_argument("--jobs", type=int, default=max(1, (os.cpu_count() or 2) // 2), help="train the ensemble members in this many processes (1 = one after the other; same weights)")
    args = p.parse_args()

    rows = manifest(("train", "val"))
    emb, offsets = cached_embeddings(rows, "train")
    last, y = samples(rows, offsets, args.pos_before, args.pos_after)
    clip_of = np.searchsorted(offsets, last, side="right") - 1
    is_val = np.array([r["split"] == "val" for r in rows])[clip_of]
    keep = np.ones(len(last), bool)
    if args.exclude_voice:
        keep &= np.array([r["voice"] != args.exclude_voice for r in rows])[clip_of]
    tr = keep & ~is_val
    va = keep & is_val
    print(f"train: {tr.sum()} windows ({int(y[tr].sum())} positive), val: {va.sum()} ({int(y[va].sum())} positive)")

    sample = gather(emb, last[tr][:: max(1, tr.sum() // 20000)])
    mean = sample.mean(0).astype(np.float32)
    std = (sample.std(0) + 1e-3).astype(np.float32)
    hp = {k: getattr(args, k) for k in ("hidden", "epochs", "lr", "pos_weight", "neg_weight", "decay", "dropout", "seed", "input_noise")}
    jobs = max(1, min(args.ensemble, args.jobs))
    if jobs == 1:
        members = []
        for k in range(args.ensemble):
            print(f"member {k + 1}/{args.ensemble}", flush=True)
            members.append(fold(train_member(emb, last[tr], y[tr], mean, std, hp, k, ""), mean, std))
    else:
        # the members are independent (own seed each): same weights as one after the other, ~jobs times faster
        from multiprocessing import Pool

        print(f"members 1-{args.ensemble} in {jobs} processes", flush=True)
        with Pool(jobs, initializer=_init_member, initargs=(emb, last[tr], y[tr], mean, std, hp)) as pool:
            members = [fold(p, mean, std) for p in pool.map(_member, range(args.ensemble), chunksize=1)]
    params = merge(members)

    vx = gather(emb, last[va])
    vp = forward(params, vx)
    vy = y[va]
    for t in (0.5, 0.7, 0.9):
        print(f"val windows @ {t}: positives {np.mean(vp[vy == 1] >= t):.3f}, negatives {np.mean(vp[vy == 0] < t):.4f}")

    meta = {
        "jarbas.input": "x float32 [1,16,96]: the last 16 openWakeWord v0.5.1 embeddings (oldest first)",
        "jarbas.output": "y float32 [1,1]: sigmoid score",
        "jarbas.features": "16 kHz mono; 1280-sample chunks (80 ms hop); melspectrogram.onnx over 480 tail + 1280 samples "
        "scaled round(clamp(x)*32767), frames x/10+2, mel buffer starts as 76 frames of ones; embedding_model.onnx over "
        "the last 76 frames [1,76,32,1]; scores are 0 until 16 embeddings exist after reset",
        "jarbas.trigger": "two consecutive scores >= threshold (160 ms), then 25 chunks (2 s) refractory",
        "jarbas.train": json.dumps({k: (str(v) if isinstance(v, pathlib.Path) else v) for k, v in vars(args).items() if k != "jobs"}),
    }
    export(params, args.out, meta)
    cls = Classifier(args.out)
    got = cls.scores(vx[:200].reshape(-1, EMBEDDINGS, EMB_DIM))
    diff = float(np.abs(got - vp[:200]).max())
    assert diff < 1e-4, f"onnx and numpy disagree: {diff}"
    print("model:", args.out, sha256(args.out))


if __name__ == "__main__":
    main()
