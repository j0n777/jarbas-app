"""Writes the texts sapi_synth.ps1 says with Windows' own voices: .cache/factory/sapi_items.json (test sentences, for the
test-only OneCore voices) and sapi_items_train.json (train sentences, for the desktop SAPI voices that train)."""
import json

from generate_factory import FACTORY, sapi_texts

FACTORY.mkdir(parents=True, exist_ok=True)
for name, split in (("sapi_items.json", "test"), ("sapi_items_train.json", "train")):
    (FACTORY / name).write_text(json.dumps(sapi_texts(split), ensure_ascii=False), encoding="utf-8")
    print(name, len(sapi_texts(split)), "items")
