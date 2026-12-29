"""Downloads Piper (Windows x64), the three training voices and the openWakeWord feature models into .cache/,
checking every SHA-256 against the pins below (a mismatch deletes the file and aborts)."""
from __future__ import annotations

import pathlib
import urllib.request
import zipfile

from common import CACHE, FEATURE_MODELS, sha256

PIPER = (
    "https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_windows_amd64.zip",
    "f3c58906402b24f3a96d92145f58acba6d86c9b5db896d207f78dc80811efcea",
)
VOICES = "https://huggingface.co/rhasspy/piper-voices/resolve/c10ece1aade47bb51c153c893d14e5bf8e5b7117"
FILES = [
    ("pt_BR-faber-medium.onnx", f"{VOICES}/pt/pt_BR/faber/medium/pt_BR-faber-medium.onnx", "858555e3a064209c57088fe6bd70c4c3dc54d03eaa00c45d5ecaf43a33f95aa7"),
    ("pt_BR-faber-medium.onnx.json", f"{VOICES}/pt/pt_BR/faber/medium/pt_BR-faber-medium.onnx.json", "7e694de195ae3fc36dd732c445eb04fb49b649854893cb5506b978f0d50a1d6f"),
    ("pt_BR-edresson-low.onnx", f"{VOICES}/pt/pt_BR/edresson/low/pt_BR-edresson-low.onnx", "de4cecee38b30bb1a6378a337af605d59f0c377df702c6a6752870db8991cd84"),
    ("pt_BR-edresson-low.onnx.json", f"{VOICES}/pt/pt_BR/edresson/low/pt_BR-edresson-low.onnx.json", "f138992d2e777d1e3aa0bbb14c2d324307b0f342c1bcf20978765b3bea506c56"),
    ("pt_PT-tugao-medium.onnx", f"{VOICES}/pt/pt_PT/tug%C3%A3o/medium/pt_PT-tug%C3%A3o-medium.onnx", "223a7aaca69a155c61897e8ada7c3b13bc306e16c72dbb9c2fed733e2b0927d4"),
    ("pt_PT-tugao-medium.onnx.json", f"{VOICES}/pt/pt_PT/tug%C3%A3o/medium/pt_PT-tug%C3%A3o-medium.onnx.json", "fe0918dfc0f1a89264a6eea4afe8e95d8e9fed3cc6c81b5c2f87fcb2b50c7320"),
]


def get(url: str, dest: pathlib.Path, expected: str) -> None:
    if not url.startswith("https://"):
        raise SystemExit(f"refusing non-https URL {url}")
    if dest.exists() and sha256(dest) == expected:
        return
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + ".part")
    print("downloading", dest.name)
    urllib.request.urlretrieve(url, tmp)
    got = sha256(tmp)
    if got != expected:
        tmp.unlink()
        raise SystemExit(f"SHA-256 mismatch for {dest.name}: {got}")
    tmp.replace(dest)


def main() -> None:
    engines = CACHE / "engines"
    archive = engines / "piper_windows_amd64.zip"
    get(PIPER[0], archive, PIPER[1])
    with zipfile.ZipFile(archive) as z:
        for member in z.namelist():
            target = (engines / member).resolve()
            if engines.resolve() not in target.parents and target != engines.resolve():
                raise SystemExit(f"unsafe path in archive: {member}")
        z.extractall(engines)
    for name, url, expected in FILES:
        get(url, engines / "voices" / name, expected)
    for name, (url, expected) in FEATURE_MODELS.items():
        get(url, CACHE / "features" / name, expected)
    print("ok:", CACHE)


if __name__ == "__main__":
    main()
