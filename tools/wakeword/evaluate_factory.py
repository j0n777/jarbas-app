"""Honest comparison of classifiers on speakers the factory model never trained on, measured the way the app runs them
(streaming from reset, two scores >= threshold in a row, 2 s refractory):
  - detection: share of held-out positive clips (test shards: unseen Piper speakers, unseen whole voices, Windows SAPI /
    OneCore voices) with a trigger at or after the start of the word;
  - false wakes per hour on a >= 1 h negative stream built from held-out speakers (speech with near-words, noise, music,
    babble, "TV", silence) -- 'val' stream for choosing the threshold, 'test' stream for the reported numbers.
Several models can be compared on the very same sets:  evaluate_factory.py --model A.onnx --model B.onnx
--calibrate NEW.onnx writes NEW-final.onnx: same weights, last bias shifted so that the threshold chosen on the VAL
sets becomes the app's default 0.95, with the numbers in the metadata."""
from __future__ import annotations

import argparse
import hashlib
import json
import pathlib

import numpy as np
import onnx
import onnxruntime as ort

from common import CHUNK, EMBED_CACHE, EMBEDDINGS, SR, embed_many, features_tag, load_16k, sha256, windows
from evaluate import trigger_chunks
from factory_data import load_split
from generate_factory import STREAMS

THRESHOLDS = [round(float(t), 3) for t in np.arange(0.30, 0.9951, 0.025)] + [0.99, 0.995]
MAX_FPH = 1.0
MIN_RECALL = 0.85


def fast_session(path: pathlib.Path) -> tuple[ort.InferenceSession, str]:
    """The app's model with a dynamic batch dimension, so thousands of windows run in one call (same graph)."""
    m = onnx.load(str(path))
    m.graph.input[0].type.tensor_type.shape.dim[0].dim_param = "N"
    m.graph.output[0].type.tensor_type.shape.dim[0].dim_param = "N"
    opts = ort.SessionOptions()
    opts.log_severity_level = 3
    s = ort.InferenceSession(m.SerializeToString(), sess_options=opts, providers=["CPUExecutionProvider"])
    return s, s.get_inputs()[0].name


def score_all(model: pathlib.Path, embs: list[np.ndarray]) -> list[np.ndarray]:
    """Per-chunk scores (0 for the first 15 chunks, then the classifier) for many clips."""
    sess, name = fast_session(model)
    wins, owners = [], []
    for i, e in enumerate(embs):
        w = windows(e.astype(np.float32))
        wins.append(w)
        owners.append(np.full(len(w), i))
    allw = np.concatenate(wins) if wins else np.zeros((0, EMBEDDINGS, 96), np.float32)
    out = np.concatenate([sess.run(None, {name: allw[s : s + 20000]})[0].reshape(-1) for s in range(0, len(allw), 20000)]) if len(allw) else np.zeros(0)
    scores, at = [], 0
    for e, w in zip(embs, wins):
        lead = min(len(e), EMBEDDINGS - 1)
        scores.append(np.concatenate([np.zeros(lead, np.float32), out[at : at + len(w)].astype(np.float32)]))
        at += len(w)
    return scores


def stream_embeddings(split: str) -> np.ndarray:
    path = STREAMS / f"{split}.wav"
    key = hashlib.sha256((sha256(path) + "|" + features_tag()).encode()).hexdigest()
    cache = EMBED_CACHE / f"factory-stream-{split}.npz"
    if cache.exists():
        with np.load(cache, allow_pickle=False) as z:
            if str(z["key"]) == key:
                return z["emb"]
    stream = load_16k(path)
    piece = 600 * SR // CHUNK * CHUNK
    warm = 3 * SR // CHUNK * CHUNK
    starts = list(range(0, len(stream) // CHUNK * CHUNK, piece))
    out = embed_many([stream[max(0, s - warm) : s + piece] for s in starts], chunksize=1)
    emb = np.concatenate([e[(warm // CHUNK if s > 0 else 0) :] for e, s in zip(out, starts)])
    EMBED_CACHE.mkdir(parents=True, exist_ok=True)
    np.savez(cache, emb=emb, key=np.array(key))
    return emb


class Sets:
    """Held-out positives of a split and its negative stream; scoring of any model against them."""

    def __init__(self, split: str) -> None:
        self.rows, emb, off = load_split((split,))
        self.pos_idx = [i for i, r in enumerate(self.rows) if r["label"] == 1]
        self.embs = [emb[off[i] : off[i + 1]] for i in self.pos_idx]
        self.pos = [self.rows[i] for i in self.pos_idx]
        self.stream = stream_embeddings(split)
        self.hours = len(self.stream) * CHUNK / SR / 3600
        self.meta = json.loads((STREAMS / f"{split}.json").read_text(encoding="utf-8"))

    def run(self, model: pathlib.Path) -> "Result":
        pos_scores = score_all(model, self.embs)
        neg_scores = score_all(model, [self.stream.astype(np.float32)])[0]
        return Result(self, pos_scores, neg_scores)


def group_of(r: dict) -> list[str]:
    g = ["todas"]
    v = r["voice"]
    if v.startswith("sapi:"):
        g.append("Windows (SAPI/OneCore)")
        if "Maria" in v or "Daniel" in v:
            g.append("Windows pt-BR (Maria/Daniel)")
    elif v.startswith("pt_BR"):
        g.append(f"Piper pt_BR nativa nunca vista ({v})")
    elif r["variant"] == "ptbr":
        g.append("Piper outras línguas, fonemas pt-BR (locutores novos)")
    else:
        g.append("Piper es/en, pronúncia nativa (locutores novos)")
    g.append("tipo " + r["kind"])
    return g


class Result:
    def __init__(self, sets: Sets, pos_scores: list[np.ndarray], neg_scores: np.ndarray) -> None:
        self.sets, self.pos_scores, self.neg_scores = sets, pos_scores, neg_scores
        self._starts = [int(r["start"] * SR) // CHUNK for r in sets.pos]

    def recall(self, t: float, subset=None) -> float:
        idx = range(len(self.pos_scores)) if subset is None else subset
        hits = [any(c >= self._starts[i] for c in trigger_chunks(self.pos_scores[i], t)) for i in idx]
        return float(np.mean(hits)) if hits else float("nan")

    def fph(self, t: float) -> float:
        return len(trigger_chunks(self.neg_scores, t)) / self.sets.hours

    def table(self) -> list[tuple[float, float, float]]:
        return [(t, self.recall(t), self.fph(t)) for t in THRESHOLDS]

    def groups(self, t: float) -> dict[str, tuple[int, float]]:
        g: dict[str, list[int]] = {}
        for i, r in enumerate(self.sets.pos):
            for k in group_of(r):
                g.setdefault(k, []).append(i)
        return {k: (len(v), self.recall(t, v)) for k, v in sorted(g.items())}

    def early(self, t: float) -> int:
        return sum(any(c < self._starts[i] for c in trigger_chunks(s, t)) for i, s in enumerate(self.pos_scores))

    def false_kinds(self, t: float) -> dict[str, int]:
        segs = self.sets.meta["segments"]
        at = np.array([s["at"] for s in segs])
        out: dict[str, int] = {}
        for c in trigger_chunks(self.neg_scores, t):
            k = segs[int(np.searchsorted(at, (c + 1) * CHUNK / SR, side="right") - 1)]["kind"]
            out[k] = out.get(k, 0) + 1
        return out


def pick_threshold(table: list[tuple[float, float, float]], max_fph: float = MAX_FPH) -> tuple[float, float, float]:
    """Highest recall among thresholds with <= max_fph false wakes/hour (ties: the higher threshold); if none, the highest threshold."""
    ok = [row for row in table if row[2] <= max_fph]
    if not ok:
        return table[-1]
    best = max(row[1] for row in ok)
    return max((row for row in ok if row[1] >= best - 1e-9), key=lambda row: row[0])


def calibrate(model: pathlib.Path, threshold: float, dest: pathlib.Path, meta_extra: dict[str, str], target: float = 0.95) -> None:
    """Same weights; the last bias shifted so that `threshold` becomes `target` (the app's default)."""
    m = onnx.load(str(model))
    shift = float(np.log(target / (1 - target)) - np.log(threshold / (1 - threshold)))
    for init in m.graph.initializer:
        if init.name.startswith("b"):
            last = init
    arr = onnx.numpy_helper.to_array(last).copy() + np.float32(shift)
    last.CopyFrom(onnx.numpy_helper.from_array(arr.astype(np.float32), last.name))
    for k, v in meta_extra.items():
        m.metadata_props.add(key=k, value=v)
    onnx.checker.check_model(m)
    onnx.save(m, str(dest))


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--model", type=pathlib.Path, action="append", required=True)
    p.add_argument("--json", type=pathlib.Path, default=None, help="write the numbers here")
    p.add_argument("--calibrate", type=pathlib.Path, default=None, help="write <model>-final.onnx for this model (first --model)")
    args = p.parse_args()
    val, test = Sets("val"), Sets("test")
    print(f"val: {len(val.pos)} positives, stream {val.hours:.2f} h {val.meta['parts']}\ntest: {len(test.pos)} positives, stream {test.hours:.2f} h {test.meta['parts']}", flush=True)
    report: dict = {}
    for model in args.model:
        rv, rt = val.run(model), test.run(model)
        tv, tt = rv.table(), rt.table()
        chosen = pick_threshold(tv)
        t = chosen[0]
        shipped = 0.95
        print(f"\n=== {model.name} (sha {sha256(model)[:12]})")
        print("threshold | VAL detection, fa/h | TEST detection, fa/h")
        for (th, rvv, fv), (_t, rtt, ft) in zip(tv, tt):
            if abs(th * 40 - round(th * 40)) < 1e-6 or th in (0.99, 0.995):
                print(f"  {th:.3f}   | {rvv * 100:5.1f} %  {fv:5.2f}   | {rtt * 100:5.1f} %  {ft:5.2f}")
        print(f"threshold chosen on VAL (max recall with <= {MAX_FPH} fa/h): {t}  (val {chosen[1] * 100:.1f} %, {chosen[2]:.2f}/h)")
        print(f"TEST at {t}: detection {rt.recall(t) * 100:.1f} %, {rt.fph(t):.2f} false wakes/h, early triggers {rt.early(t)}; false by segment kind {rt.false_kinds(t)}")
        print(f"TEST at shipped 0.95: detection {rt.recall(shipped) * 100:.1f} %, {rt.fph(shipped):.2f}/h")
        for k, (n, rec) in rt.groups(t).items():
            print(f"    {k}: {n} clips, {rec * 100:.1f} %")
        report[model.name] = {"sha256": sha256(model), "threshold_val": t, "val_table": tv, "test_table": tt, "test_at_threshold": {"recall": rt.recall(t), "fph": rt.fph(t)}, "test_groups_at_threshold": {k: list(v) for k, v in rt.groups(t).items()}, "test_groups_at_0.95": {k: list(v) for k, v in rt.groups(0.95).items()}, "test_at_0.95": {"recall": rt.recall(0.95), "fph": rt.fph(0.95)}, "val_at_threshold": {"recall": chosen[1], "fph": chosen[2]}, "positives_test": len(test.pos), "positives_val": len(val.pos), "hours_test": test.hours, "hours_val": val.hours}
        if args.calibrate and model == args.model[0]:
            meta = {"jarbas.threshold": "0.95", "jarbas.measured": json.dumps({"threshold_before_shift": t, "test_recall": rt.recall(t), "test_false_wakes_per_hour": rt.fph(t), "test_positives": len(test.pos), "test_hours": test.hours})}
            calibrate(model, t, args.calibrate, meta)
            print("calibrated model:", args.calibrate, sha256(args.calibrate))
    if args.json:
        args.json.write_text(json.dumps(report, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()
