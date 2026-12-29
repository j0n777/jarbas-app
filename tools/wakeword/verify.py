"""Runs the full wake-word pipeline, chunk by chunk exactly like WakeWordPipeline + ConsecutiveTrigger (wake.ts), on the
held-out WAVs in fixtures/ with onnxruntime, and prints every score. The TypeScript side (Task 7/13, onnxruntime-web)
should reproduce these numbers to about 1e-3; a larger gap means the two pipelines diverge (int16 scale, x/10 + 2,
480-sample overlap, 76 mel frames, 16 embeddings, mel run one chunk at a time).

  .venv\\Scripts\\python verify.py                 # the app's model, prints the table and checks expected-scores.json
  .venv\\Scripts\\python verify.py --write         # (re)writes fixtures/expected-scores.json
"""
from __future__ import annotations

import argparse
import json
import pathlib

import numpy as np
import onnx

from common import APP_MODEL, CHUNK, EMBEDDINGS, FIXTURES, SR, Classifier, Features, load_16k, sha256, stream_scores
from evaluate import trigger_chunks

EXPECT = {
    "jarbas-sample.wav": True,
    "ei-jarbas-sample.wav": True,
    "jarbas-edresson-sample.wav": True,
    "jacare-sample.wav": False,
    "barbas-sample.wav": False,
    "phrase-sample.wav": False,
}


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--model", type=pathlib.Path, default=APP_MODEL)
    p.add_argument("--write", action="store_true")
    p.add_argument("--threshold", type=float, default=None, help="default: the model's jarbas.threshold metadata")
    p.add_argument("--json", action="store_true", help='last stdout line: {"ok": bool, "failures": [...]} (run_pipeline.py); exit 1 when it failed')
    p.add_argument("--no-expected", action="store_true", help="do not compare with fixtures/expected-scores.json (a model other than the app's)")
    args = p.parse_args()
    if args.write and args.no_expected:
        raise SystemExit("--write and --no-expected cannot be combined")
    meta = {m.key: m.value for m in onnx.load(str(args.model)).metadata_props}
    if args.threshold is None and "jarbas.threshold" not in meta:
        raise SystemExit("the model has no jarbas.threshold metadata: pass --threshold")
    threshold = args.threshold if args.threshold is not None else float(meta["jarbas.threshold"])
    print(f"model {args.model} sha256 {sha256(args.model)} threshold {threshold:.2f}")
    feats = Features(threads=1)
    cls = Classifier(args.model)
    result: dict[str, dict] = {}
    failures = []
    for name, expected in EXPECT.items():
        audio = load_16k(FIXTURES / name)
        emb = feats.stream_reference(audio)
        assert np.array_equal(emb, feats.stream(audio)), f"{name}: batched features differ from the reference"
        scores = stream_scores(emb, cls)
        trig = trigger_chunks(scores, threshold)
        result[name] = {"chunks": len(scores), "scores": [round(float(s), 5) for s in scores], "triggers": trig}
        status = "ok" if bool(trig) == expected else "FAIL"
        if status == "FAIL":
            failures.append(name)
        print(f"\n{name}: {len(audio) / SR:.2f} s, {len(scores)} chunks, max {scores.max():.4f}, triggers at chunks {trig} (expected {'trigger' if expected else 'none'}) {status}")
        print("  " + " ".join(f"{s:.3f}" for s in scores[EMBEDDINGS - 1 :]) + f"   (chunks {EMBEDDINGS - 1}..{len(scores) - 1}; earlier ones are 0)")
    out = FIXTURES / "expected-scores.json"
    doc = {
        "model_sha256": sha256(args.model),
        "threshold": threshold,
        "chunk": CHUNK,
        "note": "per-chunk scores from reset (WakeWordPipeline.push on the whole file), python onnxruntime 1.19.2",
        "files": result,
    }
    if args.write:
        out.write_text(json.dumps(doc, indent=1) + "\n", encoding="utf-8", newline="\n")
        print("\nwrote", out)
    elif out.exists() and not args.no_expected:
        old = json.loads(out.read_text(encoding="utf-8"))
        if old["model_sha256"] != doc["model_sha256"]:
            failures.append("expected-scores.json is for another model (run with --write)")
        else:
            gap = max(float(np.abs(np.array(old["files"][n]["scores"]) - np.array(result[n]["scores"])).max()) for n in EXPECT)
            print(f"\nmax gap vs expected-scores.json: {gap:.2e}")
            if gap > 1e-3:
                failures.append("scores drifted from expected-scores.json")
    if args.json:
        print(json.dumps({"ok": not failures, "failures": failures}))
        raise SystemExit(1 if failures else 0)
    if failures:
        raise SystemExit("FAILED: " + ", ".join(failures))
    print("\nall fixtures as expected")


if __name__ == "__main__":
    main()
