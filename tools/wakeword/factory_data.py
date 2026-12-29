"""Loads the shards of generate_factory.py (float16 embeddings + manifest rows) for one or more splits."""
from __future__ import annotations

import json

import numpy as np

from generate_factory import SHARDS


def load_split(splits: tuple[str, ...], voice_filter=None) -> tuple[list[dict], np.ndarray, np.ndarray]:
    """(rows, embeddings float16 [N, 96], offsets [rows + 1]) over every shard of the given splits."""
    rows: list[dict] = []
    embs: list[np.ndarray] = []
    sizes: list[int] = []
    for f in sorted(SHARDS.glob("*.npz")):
        if f.name.endswith(".tmp.npz") or f.name.split("-")[0] not in splits:
            continue
        with np.load(f, allow_pickle=False) as z:
            r = json.loads(str(z["rows"]))
            off = z["offsets"]
            emb = z["emb"]
            for i, row in enumerate(r):
                if voice_filter is not None and not voice_filter(row):
                    continue
                rows.append(row)
                e = emb[off[i] : off[i + 1]]
                embs.append(e)
                sizes.append(len(e))
    offsets = np.concatenate([[0], np.cumsum(sizes)]).astype(np.int64)
    return rows, (np.concatenate(embs) if embs else np.zeros((0, 96), np.float16)), offsets
