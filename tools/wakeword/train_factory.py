"""Trains the factory classifier on the shards of generate_factory.py with PyTorch (CUDA when available), then writes
the same kind of ONNX model the app already runs: x float32 [1,16,96] -> y [1,1] sigmoid, a plain MLP whose input
standardisation is folded into the first layer. Window labels are train.py's (positive from 1 chunk before to 6 after
the end of the word, negative elsewhere, partial-word windows ignored).

  python train_factory.py [--epochs 14] [--hidden 512 128] [--seed 1] [--out out/factory.onnx]
Writes <out> (threshold-free; evaluate_factory.py calibrates the threshold) and <out>.npz (the raw weights)."""
from __future__ import annotations

import argparse
import json
import pathlib
import time

import numpy as np
import onnx
import torch
from onnx import TensorProto, helper, numpy_helper
from torch import nn

from common import EMB_DIM, EMBEDDINGS, OUT, sha256
from factory_data import load_split
from train import samples

D = EMBEDDINGS * EMB_DIM


class Net(nn.Module):
    def __init__(self, hidden: list[int], dropout: float) -> None:
        super().__init__()
        layers: list[nn.Module] = []
        d = D
        for h in hidden:
            layers += [nn.Linear(d, h), nn.ReLU(), nn.Dropout(dropout)]
            d = h
        layers.append(nn.Linear(d, 1))
        self.net = nn.Sequential(*layers)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.net(x)[:, 0]


def export_mlp(weights: list[tuple[np.ndarray, np.ndarray]], path: pathlib.Path, meta: dict[str, str]) -> None:
    """weights = [(W [in,out], b)] per Linear layer, ReLU between them, sigmoid at the end (w1..wN, b1..bN)."""
    nodes = [helper.make_node("Reshape", ["x", "shape"], ["h0"])]
    init = [numpy_helper.from_array(np.array([-1, D], np.int64), "shape")]
    for i, (w, b) in enumerate(weights, 1):
        init += [numpy_helper.from_array(w.astype(np.float32), f"w{i}"), numpy_helper.from_array(b.astype(np.float32), f"b{i}")]
        nodes += [helper.make_node("MatMul", [f"h{i - 1}" if i == 1 else f"r{i - 1}", f"w{i}"], [f"m{i}"]), helper.make_node("Add", [f"m{i}", f"b{i}"], [f"a{i}"])]
        if i < len(weights):
            nodes.append(helper.make_node("Relu", [f"a{i}"], [f"r{i}"]))
    nodes.append(helper.make_node("Sigmoid", [f"a{len(weights)}"], ["y"]))
    graph = helper.make_graph(nodes, "jarbas", [helper.make_tensor_value_info("x", TensorProto.FLOAT, [1, EMBEDDINGS, EMB_DIM])], [helper.make_tensor_value_info("y", TensorProto.FLOAT, [1, 1])], init)
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 13)], producer_name="jarbas-wakeword", producer_version="2")
    model.ir_version = 8
    for k, v in meta.items():
        model.metadata_props.add(key=k, value=v)
    onnx.checker.check_model(model)
    path.parent.mkdir(parents=True, exist_ok=True)
    onnx.save(model, str(path))


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--hidden", type=int, nargs="+", default=[512, 128])
    p.add_argument("--epochs", type=int, default=14)
    p.add_argument("--lr", type=float, default=2e-3)
    p.add_argument("--batch", type=int, default=4096)
    p.add_argument("--dropout", type=float, default=0.3)
    p.add_argument("--decay", type=float, default=1e-3)
    p.add_argument("--neg-weight", type=float, default=3.0)
    p.add_argument("--input-noise", type=float, default=0.3)
    p.add_argument("--pos-before", type=int, default=1)
    p.add_argument("--pos-after", type=int, default=6)
    p.add_argument("--seed", type=int, default=1)
    p.add_argument("--out", type=pathlib.Path, default=OUT / "factory.onnx")
    args = p.parse_args()
    torch.manual_seed(args.seed)
    rng = np.random.default_rng(args.seed)
    t0 = time.time()

    rows, emb, offsets = load_split(("train",))
    vrows, vemb, voffsets = load_split(("val",))
    last, y = samples(rows, offsets, args.pos_before, args.pos_after)
    vlast, vy = samples(vrows, voffsets, args.pos_before, args.pos_after)
    print(f"train: {len(rows)} clips, {len(last)} windows ({int(y.sum())} positive); val: {len(vrows)} clips, {len(vlast)} windows ({int(vy.sum())} positive); load {time.time() - t0:.0f}s", flush=True)

    dev = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    print("device:", dev, torch.cuda.get_device_name(0) if dev.type == "cuda" else "", flush=True)
    offs = torch.arange(-EMBEDDINGS + 1, 1, device=dev)

    def to_dev(a: np.ndarray) -> torch.Tensor:
        return torch.from_numpy(a).to(dev)

    t_emb, v_emb = to_dev(emb), to_dev(vemb)
    t_last, t_y = to_dev(last), to_dev(y)
    v_last, v_y = to_dev(vlast), to_dev(vy)

    def batch(e: torch.Tensor, idx: torch.Tensor) -> torch.Tensor:
        return e[idx[:, None] + offs[None, :]].reshape(len(idx), D).float()

    sample = batch(t_emb, t_last[torch.from_numpy(rng.choice(len(last), min(200_000, len(last)), replace=False)).to(dev)])
    mean, std = sample.mean(0), sample.std(0) + 1e-3
    del sample
    net = Net(args.hidden, args.dropout).to(dev)
    opt = torch.optim.AdamW(net.parameters(), lr=args.lr, weight_decay=args.decay)
    steps = args.epochs * ((len(last) + args.batch - 1) // args.batch)
    sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=args.lr, total_steps=steps, pct_start=0.1)
    w = torch.where(t_y == 1, 1.0, args.neg_weight)
    for epoch in range(args.epochs):
        net.train()
        order = torch.randperm(len(last), device=dev)
        total = 0.0
        for s in range(0, len(order), args.batch):
            b = order[s : s + args.batch]
            x = (batch(t_emb, t_last[b]) - mean) / std
            if args.input_noise > 0:
                x = x + torch.randn_like(x) * args.input_noise
            loss = (nn.functional.binary_cross_entropy_with_logits(net(x), t_y[b], reduction="none") * w[b]).mean()
            opt.zero_grad(set_to_none=True)
            loss.backward()
            opt.step()
            sched.step()
            total += float(loss) * len(b)
        net.eval()
        with torch.no_grad():
            z = torch.cat([net((batch(v_emb, v_last[i : i + 16384]) - mean) / std) for i in range(0, len(v_last), 16384)])
            prob = torch.sigmoid(z)
            pos_ok = float((prob[v_y == 1] >= 0.9).float().mean())
            neg_fa = float((prob[v_y == 0] >= 0.9).float().mean())
        print(f"epoch {epoch + 1}/{args.epochs} loss {total / len(last):.4f} | val windows @0.9: pos {pos_ok:.3f}, neg false {neg_fa:.5f} | {time.time() - t0:.0f}s", flush=True)

    # fold the standardisation into the first layer
    lin = [m for m in net.net if isinstance(m, nn.Linear)]
    ws = [(m.weight.detach().T.cpu().numpy().astype(np.float64), m.bias.detach().cpu().numpy().astype(np.float64)) for m in lin]
    m_, s_ = mean.cpu().numpy().astype(np.float64), std.cpu().numpy().astype(np.float64)
    w1, b1 = ws[0]
    ws[0] = (w1 / s_[:, None], b1 - (m_ / s_) @ w1)
    ws = [(a.astype(np.float32), b.astype(np.float32)) for a, b in ws]
    meta = {
        "jarbas.input": "x float32 [1,16,96]: the last 16 openWakeWord v0.5.1 embeddings (oldest first)",
        "jarbas.output": "y float32 [1,1]: sigmoid score",
        "jarbas.features": "16 kHz mono; 1280-sample chunks (80 ms hop); melspectrogram.onnx over 480 tail + 1280 samples scaled round(clamp(x)*32767), frames x/10+2, mel buffer starts as 76 frames of ones; embedding_model.onnx over the last 76 frames [1,76,32,1]; scores are 0 until 16 embeddings exist after reset",
        "jarbas.trigger": "two consecutive scores >= threshold (160 ms), then 25 chunks (2 s) refractory",
        "jarbas.train": json.dumps({k: (str(v) if isinstance(v, pathlib.Path) else v) for k, v in vars(args).items()}),
    }
    export_mlp(ws, args.out, meta)
    np.savez(args.out.with_suffix(".npz"), **{f"w{i}": a for i, (a, _b) in enumerate(ws, 1)}, **{f"b{i}": b for i, (_a, b) in enumerate(ws, 1)})
    print("model:", args.out, sha256(args.out), f"{(time.time() - t0) / 60:.1f} min")


if __name__ == "__main__":
    main()
