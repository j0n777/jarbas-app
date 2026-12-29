"""The app's single entry point into the wake-word training (Plan 3B.1, spec §1): chains
fetch -> generate (--user-dir, --no-fixtures) -> train -> evaluate (--out-dir) -> verify --model and, with
--json-progress, prints ONE JSON object per line on stdout and nothing else there (every step's own output goes to
stderr, which the app keeps in <dataDir>/voice/wake/train.log):

  {"step": "generate", "pct": 5, "detail": "start"}
  ...
  {"step": "done", "pct": 100, "detail": "ok", "result": {"verify_ok": true, "detection": 0.93,
   "false_per_hour": 0.4, "model": "jarbas-user.onnx", "sha256": "<hex>"}}

Exit 0 only when verify passed on the new model at the app's threshold (fixtures/: the 3 "Jarbas" WAVs trigger;
jacaré, barbas and the phrase do not); 1 when a step failed or verify did not pass; 2 for bad arguments (no JSON then).
--dry-run emits the same steps without training: the output is a copy of the repo's model and verify runs on it for
real (fast). --dry-run --self-test checks this script in temporary folders (its test; no vitest).

  .venv\\Scripts\\python run_pipeline.py --user-dir <recordings> --out <dir> --json-progress
  .venv\\Scripts\\python run_pipeline.py --dry-run --self-test
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import time
import wave

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[1]
APP_MODEL = ROOT / "apps" / "desktop" / "resources" / "voice" / "jarbas.onnx"
DATA = HERE / "data"
# generate.py derives clips from the user's recordings into data/: the app's "apagar todos" removes them (marker)
USER_MARKER = DATA / ".user-derived"
# apps/desktop/src/audio/wake.ts WAKE_THRESHOLD: verify judges the new model the way the app runs it
APP_THRESHOLD = 0.95
MIN_CLIPS = 12  # = the app's SETUP_CLIP_MIN (generate.py augments each user clip into train/val)
OUTPUT = "jarbas-user.onnx"
# (step, pct at its start, pct at its end)
STEPS = [("fetch", 0, 5), ("generate", 5, 40), ("train", 40, 85), ("evaluate", 85, 95), ("verify", 95, 100)]


def sha256(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def inside(child: pathlib.Path, parent: pathlib.Path) -> bool:
    c, p = child.resolve(), parent.resolve()
    return c == p or p in c.parents


class Progress:
    """--json-progress: one JSON object per line on stdout (nothing else goes there); otherwise a line on stderr."""

    def __init__(self, json_mode: bool) -> None:
        self.json_mode = json_mode
        if json_mode and hasattr(sys.stdout, "reconfigure"):
            # "\n" line endings on Windows too: the app splits stdout on "\n"
            sys.stdout.reconfigure(newline="\n")

    def emit(self, step: str, pct: float, detail: str, result: dict | None = None) -> None:
        line: dict = {"step": step, "pct": round(float(pct), 1), "detail": detail[:120]}
        if result is not None:
            line["result"] = result
        if self.json_mode:
            sys.stdout.write(json.dumps(line, ensure_ascii=True) + "\n")
            sys.stdout.flush()
        # always on stderr too, with the wall-clock time: the app's train.log then shows where the time went
        print(f"[run_pipeline {time.strftime('%H:%M:%S')}] {step} {pct:.0f}% {detail}", file=sys.stderr, flush=True)


def child_env() -> dict[str, str]:
    """The app already strips JARBAS_*; this drops them again (defence in depth) for every training script."""
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("JARBAS_")}
    env["PYTHONIOENCODING"] = "utf-8"
    return env


def run_step(cmd: list[str]) -> int:
    """One training script; its own output goes to stderr (stdout carries only the JSON lines)."""
    sys.stderr.flush()
    return subprocess.run(cmd, cwd=HERE, stdin=subprocess.DEVNULL, stdout=sys.stderr, stderr=sys.stderr, env=child_env(), check=False).returncode


def run_verify(model: pathlib.Path) -> bool:
    r = subprocess.run(
        [sys.executable, "verify.py", "--model", str(model), "--threshold", str(APP_THRESHOLD), "--json", "--no-expected"],
        cwd=HERE,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=sys.stderr,
        env=child_env(),
        text=True,
        encoding="utf-8",
        check=False,
    )
    lines = r.stdout.splitlines()
    for line in lines[:-1]:
        print(line, file=sys.stderr)
    try:
        last = json.loads(lines[-1]) if lines else {}
    except json.JSONDecodeError:
        last = {}
    return r.returncode == 0 and isinstance(last, dict) and last.get("ok") is True


def count_clips(user_dir: pathlib.Path) -> int:
    return sum(1 for p in user_dir.glob("*.wav") if p.is_file())


def check_args(user_dir: pathlib.Path, out: pathlib.Path) -> str | None:
    """Runs before anything is created (no mkdir): a problem means exit 2 and nothing on stdout."""
    if not user_dir.is_dir():
        return "--user-dir is not a folder"
    if out.exists() and not out.is_dir():
        return "--out is not a folder"
    if inside(out, user_dir) or inside(user_dir, out):
        return "--out and --user-dir overlap"
    if inside(user_dir, ROOT):
        return "--user-dir is inside the repository (recordings never go into git)"
    if inside(out, ROOT):
        return "--out is inside the repository"
    n = count_clips(user_dir)
    if n < MIN_CLIPS:
        return f"--user-dir has {n} clips (minimum {MIN_CLIPS})"
    return None


def evaluate_numbers(out: pathlib.Path) -> tuple[float | None, float | None]:
    try:
        rep = json.loads((out / "final.json").read_text(encoding="utf-8"))
        return float(rep["recall"]), float(rep["fph"])
    except (OSError, KeyError, ValueError, TypeError):
        return None, None


def pipeline(user_dir: pathlib.Path, out: pathlib.Path, dry_run: bool, progress: Progress) -> int:
    out.mkdir(parents=True, exist_ok=True)
    model = out / OUTPUT
    model.unlink(missing_ok=True)
    py = sys.executable
    commands = {
        "fetch": [py, "fetch.py"],
        "generate": [py, "generate.py", "--user-dir", str(user_dir), "--no-fixtures"],
        "train": [py, "train.py", "--out", str(out / "jarbas.onnx")],
        "evaluate": [py, "evaluate.py", "--model", str(out / "jarbas.onnx"), "--out-dir", str(out)],
    }
    detection: float | None = None
    fph: float | None = None
    took: dict[str, float] = {}
    for step, start, end in STEPS:
        if step == "verify":
            break
        if dry_run:
            progress.emit(step, start, "dry-run")
            progress.emit(step, end, "dry-run")
            continue
        progress.emit(step, start, "start")
        t0 = time.monotonic()
        try:
            if step == "generate":
                DATA.mkdir(parents=True, exist_ok=True)
                USER_MARKER.write_text("generated from the user's recordings\n", encoding="utf-8")
            code = run_step(commands[step])
        except Exception as e:  # noqa: BLE001 - any internal error ends the run with a well-formed line
            print(f"run_pipeline: {step}: {type(e).__name__}: {e}", file=sys.stderr)
            progress.emit(step, start, "failed (internal)")
            return 1
        took[step] = time.monotonic() - t0
        print(f"[run_pipeline] {step} took {took[step]:.0f} s", file=sys.stderr, flush=True)
        if code != 0:
            progress.emit(step, start, f"failed (exit {code})")
            return 1
        progress.emit(step, end, "ok")
    progress.emit("verify", 95, "dry-run" if dry_run else "start")
    t0 = time.monotonic()
    try:
        if dry_run:
            shutil.copyfile(APP_MODEL, model)
        else:
            shutil.copyfile(out / "jarbas-final.onnx", model)
            detection, fph = evaluate_numbers(out)
            results = out / "RESULTS.md"
            if results.exists():
                n = count_clips(user_dir)
                body = results.read_text(encoding="utf-8")
                header = (
                    f"# Modelo da voz do usuário ({n} gravações + amostras sintéticas)\n\n"
                    "As medidas abaixo são do conjunto de teste sintético (as gravações entram só no treino/validação).\n\n"
                )
                results.write_text(header + body, encoding="utf-8", newline="\n")
        ok = run_verify(model)
        digest = sha256(model)
    except Exception as e:  # noqa: BLE001 - any internal error ends the run with a well-formed line
        print(f"run_pipeline: verify: {type(e).__name__}: {e}", file=sys.stderr)
        progress.emit("verify", 95, "failed (internal)")
        return 1
    took["verify"] = time.monotonic() - t0
    print("[run_pipeline] timings: " + ", ".join(f"{k} {v:.0f} s" for k, v in took.items()) + f" (total {sum(took.values()) / 60:.1f} min)", file=sys.stderr, flush=True)
    result = {"verify_ok": ok, "detection": detection, "false_per_hour": fph, "model": OUTPUT, "sha256": digest}
    progress.emit("done", 100, "ok" if ok else "verify failed", result)
    return 0 if ok else 1


def write_silence(path: pathlib.Path) -> None:
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(b"\0\0" * 32000)


def resumable_self_test(t: pathlib.Path, user: pathlib.Path) -> None:
    """generate.py's input key (skips the synthesis when unchanged) and the embedding cache, without generating."""
    import numpy as np

    import generate
    from common import embed_cached

    key = generate.inputs_key(user)
    assert key == generate.inputs_key(user), "the input key is not stable"
    assert key != generate.inputs_key(None), "the recordings do not enter the input key"
    extra = user / "99.wav"
    write_silence(extra)
    assert generate.inputs_key(user) != key, "a new recording does not change the input key"
    with wave.open(str(extra), "wb") as w:  # same name, different content
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(b"\1\0" * 32000)
    k2 = generate.inputs_key(user)
    extra.unlink()
    assert k2 != key and generate.inputs_key(user) == key, "the recordings' content does not enter the input key"
    # the embedding cache: a second call computes nothing and returns the same numbers
    clips = [np.zeros(16000, np.int16), (np.arange(24000) % 200 - 100).astype(np.int16)]
    cache = t / "emb.npz"
    first = embed_cached(clips, cache)
    with np.load(cache) as z:
        fields = {k: z[k] for k in z.files}
    assert len(fields["keys"]) == 2, fields["keys"].shape
    np.savez(cache, **{**fields, "emb": fields["emb"] + 1})  # marks the cached rows
    second = embed_cached(clips[::-1], cache)
    assert all(np.array_equal(a + 1, b) for a, b in zip(first[::-1], second)), "the cache was not used"


def self_test() -> int:
    """--dry-run --self-test: the JSON protocol, the exit codes and the argument checks, in temporary folders."""

    def run(user: pathlib.Path, out: pathlib.Path) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(pathlib.Path(__file__).resolve()), "--dry-run", "--user-dir", str(user), "--out", str(out), "--json-progress"],
            cwd=HERE,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=child_env(),
            check=False,
        )

    with tempfile.TemporaryDirectory(prefix="jarbas-pipeline-") as tmp:
        t = pathlib.Path(tmp)
        user = t / "rec"
        out = t / "out"
        user.mkdir()
        for i in range(MIN_CLIPS):
            write_silence(user / f"{i + 1:02d}.wav")
        r = run(user, out)
        if r.returncode != 0:
            raise SystemExit(f"self-test: the dry run exited {r.returncode}\n{r.stderr[-4000:]}")
        lines = [json.loads(line) for line in r.stdout.splitlines()]
        steps = [line["step"] for line in lines]
        assert steps == ["fetch", "fetch", "generate", "generate", "train", "train", "evaluate", "evaluate", "verify", "done"], steps
        pcts = [line["pct"] for line in lines]
        assert pcts == sorted(pcts) and pcts[0] == 0 and pcts[-1] == 100, pcts
        assert all(set(line) == {"step", "pct", "detail"} for line in lines[:-1]), lines
        # the progress lines never carry paths (raw and JSON-escaped: on Windows json.dumps doubles the backslashes)
        for leaked in ("jarbas-pipeline-", str(user), str(out), str(HERE), json.dumps(str(user))[1:-1], json.dumps(str(HERE))[1:-1]):
            assert leaked not in r.stdout, (leaked, r.stdout)
        done = lines[-1]
        assert set(done) == {"step", "pct", "detail", "result"}, done
        res = done["result"]
        assert set(res) == {"verify_ok", "detection", "false_per_hour", "model", "sha256"}, res
        assert res["verify_ok"] is True and res["model"] == OUTPUT, res
        assert res["sha256"] == sha256(out / OUTPUT) == sha256(APP_MODEL), res
        # the dry run writes only under --out
        assert sorted(p.name for p in out.iterdir()) == [OUTPUT], list(out.iterdir())
        # stderr (the app's train.log) carries every progress line with its wall-clock time
        stamped = [ln for ln in r.stderr.splitlines() if ln.startswith("[run_pipeline ")]
        assert len(stamped) == len(lines) and all(ln[14:22].count(":") == 2 for ln in stamped), stamped
        assert "[run_pipeline] timings: verify " in r.stderr, r.stderr[-2000:]
        resumable_self_test(t, user)
        # negative control of the verify gate: at a threshold no score reaches, the 3 "Jarbas" fixtures fail
        v = subprocess.run(
            [sys.executable, "verify.py", "--model", str(APP_MODEL), "--threshold", "1.01", "--json", "--no-expected"],
            cwd=HERE,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=child_env(),
            check=False,
        )
        v_last = json.loads(v.stdout.splitlines()[-1])
        jarbas = {"jarbas-sample.wav", "ei-jarbas-sample.wav", "jarbas-edresson-sample.wav"}
        assert v.returncode == 1 and v_last["ok"] is False and set(v_last["failures"]) == jarbas, (v.returncode, v_last)

        # negative controls of the arguments: exit 2, nothing on stdout, nothing created
        def refused(user_arg: pathlib.Path, out_arg: pathlib.Path, needle: str) -> None:
            existed = out_arg.exists()
            rr = run(user_arg, out_arg)
            assert rr.returncode == 2 and rr.stdout == "" and needle in rr.stderr, (needle, rr.returncode, rr.stdout, rr.stderr[-500:])
            assert out_arg.exists() == existed, f"{needle}: --out was created"

        refused(user, user / "out", "overlap")
        nested_user = t / "staging" / "rec"
        nested_user.mkdir(parents=True)
        for i in range(MIN_CLIPS):
            write_silence(nested_user / f"{i + 1:02d}.wav")
        refused(nested_user, t / "staging", "overlap")
        a_file = t / "not-a-dir"
        a_file.write_text("x", encoding="utf-8")
        refused(user, a_file, "not a folder")
        refused(user, HERE / "out-selftest-never-created", "--out is inside the repository")
        refused(HERE / "fixtures", t / "out3", "--user-dir is inside the repository")
        (user / "01.wav").unlink()
        (user / "dir.wav").mkdir()  # a folder named *.wav is not a clip
        refused(user, t / "out2", "minimum")
    print("self-test ok")
    return 0


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--user-dir", type=pathlib.Path, default=None, help="the user's recordings (outside the repository)")
    p.add_argument("--out", type=pathlib.Path, default=None, help="where the new model and its results go (outside the repository)")
    p.add_argument("--json-progress", action="store_true", help="one JSON object per line on stdout")
    p.add_argument("--dry-run", action="store_true", help="emit the steps without training; the repo model is the output (verify runs for real)")
    p.add_argument("--self-test", action="store_true", help="with --dry-run: checks this script in temporary folders")
    args = p.parse_args()
    if args.self_test:
        if not args.dry_run:
            p.error("--self-test needs --dry-run")
        return self_test()
    if args.user_dir is None or args.out is None:
        p.error("--user-dir and --out are required")
    problem = check_args(args.user_dir, args.out)
    if problem:
        print(f"run_pipeline: {problem}", file=sys.stderr)
        return 2
    return pipeline(args.user_dir.resolve(), args.out.resolve(), args.dry_run, Progress(args.json_progress))


if __name__ == "__main__":
    sys.exit(main())
