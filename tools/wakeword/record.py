"""Optional: records N clips of 2 s of you saying "Jarbas" / "ei Jarbas" (16 kHz mono WAV) into a folder OUTSIDE the
repository (default: ~/jarbas-wakeword-recordings). Then: generate.py --user-dir <that folder>, train.py, evaluate.py.

  .venv\\Scripts\\python record.py --list                 # input devices
  .venv\\Scripts\\python record.py --count 25 [--device N] [--out C:\\caminho\\fora\\do\\repo]
"""
from __future__ import annotations

import argparse
import pathlib

import numpy as np
import sounddevice as sd

from common import ROOT, SR, save_16k

PROMPTS = ["Jarbas", "ei Jarbas", "Jarbas!", "ô Jarbas", "Jarbas?"]


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--list", action="store_true", help="list the input devices and exit")
    p.add_argument("--count", type=int, default=25)
    p.add_argument("--seconds", type=float, default=2.0)
    p.add_argument("--device", type=int, default=None)
    p.add_argument("--out", type=pathlib.Path, default=pathlib.Path.home() / "jarbas-wakeword-recordings")
    args = p.parse_args()
    if args.list:
        for i, d in enumerate(sd.query_devices()):
            if d["max_input_channels"] > 0:
                print(f"{i:3d}  {d['name']}  ({int(d['default_samplerate'])} Hz)")
        return
    out = args.out.resolve()
    if out == ROOT or ROOT in out.parents:
        raise SystemExit(f"{out} is inside the repository: recordings never go into git, pick a folder outside it")
    out.mkdir(parents=True, exist_ok=True)
    start = len(list(out.glob("user-*.wav")))
    print(f"gravando em {out} — fale normalmente, a distâncias variadas (perto, 1 m, do outro lado da mesa)")
    for i in range(args.count):
        prompt = PROMPTS[i % len(PROMPTS)]
        input(f"[{i + 1}/{args.count}] Enter e então diga “{prompt}” ({args.seconds:.0f} s)… ")
        audio = sd.rec(int(args.seconds * SR), samplerate=SR, channels=1, dtype="float32", device=args.device)
        sd.wait()
        clip = np.asarray(audio)[:, 0]
        peak = float(np.abs(clip).max())
        if peak < 0.01:
            print("  muito baixo (nada gravado?) — clipe descartado")
            continue
        save_16k(out / f"user-{start + i:03d}.wav", clip)
        print(f"  ok (pico {peak:.2f})")
    print("pronto:", out)


if __name__ == "__main__":
    main()
