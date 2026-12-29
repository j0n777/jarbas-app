"""Extra Piper voices for the factory model (generate_factory.py): more speakers, never mixed up with the app profile.

Every file comes from the official rhasspy/piper-voices Hugging Face repo at the SAME commit fetch.py pins (an immutable
revision), into .cache/engines/voices/ of this tool. The .onnx sha256 values are the LFS object ids Hugging Face reports
for that commit; the .onnx.json ones were computed when the voices were first downloaded. fetch_extra() refuses (and
deletes) any file whose SHA-256 differs.

Splits are BY SPEAKER and decided here, once:
  - TEST_VOICES: whole voices that never appear in training or validation (plus the Windows SAPI/OneCore voices, which
    are a different TTS engine altogether and only ever used for testing);
  - VAL_VOICES: whole voices used only to pick hyper-parameters and the threshold;
  - multi-speaker voices: speakers ranked by a hash, the first TEST_FRAC are test, the next VAL_FRAC are validation;
  - everything else trains.
"""
from __future__ import annotations

import hashlib
import json
import pathlib
import urllib.parse
import urllib.request

from common import CACHE, sha256
from fetch import VOICES as HF_BASE

VOICE_DIR = CACHE / "engines" / "voices"

# name -> (path in the repo, onnx sha256, onnx.json sha256)
EXTRA: dict[str, tuple[str, str, str]] = {
    "en_GB-alan-medium": ("en/en_GB/alan/medium/en_GB-alan-medium", "0a309668932205e762801f1efc2736cd4b0120329622adf62be09e56339d3330", "c0f0d124e5895c00e7c03b35dcc8287f319a6998a365b182deb5c8e752ee8c1e"),
    "en_GB-alba-medium": ("en/en_GB/alba/medium/en_GB-alba-medium", "401369c4a81d09fdd86c32c5c864440811dbdcc66466cde2d64f7133a66ad03b", "aa965a2f02ecced632c2694e1fc72bbff6d65f265fab567ca945918c73dd89f4"),
    "en_GB-aru-medium": ("en/en_GB/aru/medium/en_GB-aru-medium", "9e74d089a8563f8b2446426d01becb046cd3c3bfbafe1a20fd03a9a79bd82619", "00529fabf0e79f29a9cb10fda5b60f9b7cf80671faac2b316e13af20e7816d5e"),
    "en_GB-cori-medium": ("en/en_GB/cori/medium/en_GB-cori-medium", "1899f98e5fb8310154f3c2973f4b8a929ba7245e722b3d3a85680b833d95f10d", "e262c16d7f192f69d4edd6b4ef8a5915379e67495fcc402f1ab15eeb33da3d36"),
    "en_GB-jenny_dioco-medium": ("en/en_GB/jenny_dioco/medium/en_GB-jenny_dioco-medium", "469c630d209e139dd392a66bf4abde4ab86390a0269c1e47b4e5d7ce81526b01", "a9a7a93a317c9a3cb6563e37eb057df9ef09c06188a8a4341b0fcb58cba54dd4"),
    "en_GB-northern_english_male-medium": ("en/en_GB/northern_english_male/medium/en_GB-northern_english_male-medium", "57a219ae8e638873db7d18893304be5069c42868f392bb95c3ff17f0690d0689", "69557ed3d974463453e9b0c09dd99a7ed0e52b8b87b64b357dbeeb2540a97d47"),
    "en_GB-semaine-medium": ("en/en_GB/semaine/medium/en_GB-semaine-medium", "d6dab6f3b92db43ea3f78c7f20dc8eadb47a1f15d8a1c9d451cf3ccd201a2f66", "6425dcb878684043b77d772b173ae006d86a583b110303edda48b8438ecee5ee"),
    "en_GB-southern_english_female-low": ("en/en_GB/southern_english_female/low/en_GB-southern_english_female-low", "f2f37aed1b3a093476f719d1379ba0c0b1b1cf6f1ef99288e2ebf502971a07c3", "a1af43310f8756161506e849a2863d342a98b0853af9e2437581d39e9922d0e5"),
    "en_GB-vctk-medium": ("en/en_GB/vctk/medium/en_GB-vctk-medium", "4e9fc85ab9009385319fc6bae7f55577f8a2d7ee77fd9159a5500eb6531f41e6", "7f85e6391ed0f7f46e4abd19345929a16be931a0c9945086f96692dce2087fa8"),
    "en_US-amy-medium": ("en/en_US/amy/medium/en_US-amy-medium", "b3a6e47b57b8c7fbe6a0ce2518161a50f59a9cdd8a50835c02cb02bdd6206c18", "95a23eb4d42909d38df73bb9ac7f45f597dbfcde2d1bf9526fdeaf5466977d77"),
    "en_US-arctic-medium": ("en/en_US/arctic/medium/en_US-arctic-medium", "483303e294947a3ec2f910ea96093d876e1640f5772e9d89e511d6c82c667286", "db2ca1a55db01cdd3ce28ae63037ac525133e9e00ca557430dec572643235efe"),
    "en_US-bryce-medium": ("en/en_US/bryce/medium/en_US-bryce-medium", "dc9caa6c313199ffb5ac698b6e542fa6cba388aeaf2731e25262e33b9810aef1", "7ceb1bc4af6d4e41b6d1edbb86c67e91e01eaa71f66db4cd0ae92ac704d415be"),
    "en_US-hfc_female-medium": ("en/en_US/hfc_female/medium/en_US-hfc_female-medium", "914c473788fc1fa8b63ace1cdcdb44588f4ae523d3ab37df1536616835a140b7", "03f1fa0622b80463283592d97aca9f6e89aec345a5c56b7257723e0093c58b6c"),
    "en_US-hfc_male-medium": ("en/en_US/hfc_male/medium/en_US-hfc_male-medium", "d11e403a02bdf5a670c877b3dc56e0e1c8cece6fb30289586314dffdc0a78cb0", "f66847424aed0bf99ecbb5d7cfde47c0a906f426a0daf7c46f305e7d21afd886"),
    "en_US-joe-medium": ("en/en_US/joe/medium/en_US-joe-medium", "58afce0321b8d9c46d7cdf9c16500cc55a793b4220212dba6b70fb788b3baf06", "3d6d5410b3795cb1950595247ef8f06190719e6fdbfa3a2356d8ec368e1aad33"),
    "en_US-john-medium": ("en/en_US/john/medium/en_US-john-medium", "789c6c875726e627ddee93d51d8727859abe9c091c3d141591f4b83c2072e988", "af60f177b6b550f3d7a302720c0fb89e7f94a82b5dca464775ef63b1c69ba09a"),
    "en_US-kathleen-low": ("en/en_US/kathleen/low/en_US-kathleen-low", "87adf17f5326bc0782282147a8b9788406236245f0f9b0e68dacb651bc1de8b6", "39ebab88416edce0f63781754651788620cb97b9bb73ddf3c01f28e29a648feb"),
    "en_US-kusal-medium": ("en/en_US/kusal/medium/en_US-kusal-medium", "438ae25bb305b2a7f6d632327d6102df25011f793e8222fa9db876e7321df8f3", "ddd3c4dfd8b4f568150c934fb94912dd788d44db87f4f0a328c469d7a6761f41"),
    "en_US-l2arctic-medium": ("en/en_US/l2arctic/medium/en_US-l2arctic-medium", "d89f6f124bf1e7735b2179d2141b8001c3e19169d5e743ed6e35624f4c76f044", "a97e2ba653e9efcdc1bdcec64a398c8beb19ae5e8dfdbfe4ad6841983e56c07c"),
    "en_US-lessac-medium": ("en/en_US/lessac/medium/en_US-lessac-medium", "5efe09e69902187827af646e1a6e9d269dee769f9877d17b16b1b46eeaaf019f", "efe19c417bed055f2d69908248c6ba650fa135bc868b0e6abb3da181dab690a0"),
    "en_US-libritts_r-medium": ("en/en_US/libritts_r/medium/en_US-libritts_r-medium", "10bb85e071d616fcf4071f369f1799d0491492ab3c5d552ec19fb548fac13195", "b471dc60d2d8335e819c393d196d6fbf792817f40051257b269878505bc9afb3"),
    "en_US-mike-medium": ("en/en_US/mike/medium/en_US-mike-medium", "3157e69e2c580cab297483f4b301ee975a4590c17d35a9757e33347d0e90fae2", "0a2538c0b1e06a6cab7c46b97c79abd5e6a34a6c05b74b9376874c7099d81dad"),
    "en_US-norman-medium": ("en/en_US/norman/medium/en_US-norman-medium", "b9739443232a80a59c7d18810dd856899bf16a7964725f5ab81ea49b1351cb71", "6c2db7f558a4a8deb9fe822583c1c5105f6c4e834dd0f9de8ad17a888ee9fe1d"),
    "en_US-ryan-medium": ("en/en_US/ryan/medium/en_US-ryan-medium", "abf4c274862564ed647ba0d2c47f8ee7c9b717d27bdad9219100eb310db4047a", "44034c056cb15681b2ad494307c7f3f2e4499d1253c700c711fa0a4607ffe78d"),
    "en_US-sam-medium": ("en/en_US/sam/medium/en_US-sam-medium", "56417b3b4afe8ec6bb4cabf06e17d67261fdd5bf334592abcfc80052fba11163", "8c7fb47f19683b0b81037c5564f9a5ad4699a9da685e0e5da0a72fd3c3f5c1c4"),
    "es_AR-daniela-high": ("es/es_AR/daniela/high/es_AR-daniela-high", "7ceb1fc0dab349418c5b54a639ae9ee595212d7c9ea422220d8419163d5cc985", "aedbf69647e1d754c62ecf8e0366ca5f16af3e768e3c6b5329af6eb6bde3852b"),
    "es_ES-carlfm-x_low": ("es/es_ES/carlfm/x_low/es_ES-carlfm-x_low", "d69677323a907cd4963f42b29c20a98b5d6bfa7f3e64df339915e4650c00d125", "d9bdfa9ff01eb2bc9e62e7d2593939d1e4c4d8eb7cf75f972731539d12399966"),
    "es_ES-davefx-medium": ("es/es_ES/davefx/medium/es_ES-davefx-medium", "6658b03b1a6c316ee4c265a9896abc1393353c2d9e1bca7d66c2c442e222a917", "0e0dda87c732f6f38771ff274a6380d9252f327dca77aa2963d5fbdf9ec54842"),
    "es_ES-mls_10246-low": ("es/es_ES/mls_10246/low/es_ES-mls_10246-low", "3f9d76d2778778942297aab052aa7b2e67248d3f43614c889ee82901a230e197", "a865944d7f6972af347263b0b8152466dabba3b78b8fe5a6985f7d3b19fd06a1"),
    "es_ES-mls_9972-low": ("es/es_ES/mls_9972/low/es_ES-mls_9972-low", "afdd61beb26d3aba18245c0352a8173e7f96196fbe4979e115590e8f775c95f0", "32234a0701c480bb6ba62d4f05d0c03a95369f2133aa655370db1c00b2193340"),
    "es_ES-sharvard-medium": ("es/es_ES/sharvard/medium/es_ES-sharvard-medium", "40febfb1679c69a4505ff311dc136e121e3419a13a290ef264fdf43ddedd0fb1", "7438c9b699c72b0c3388dae1b68d3f364dc66a2150fe554a1c11f03372957b2c"),
    "es_MX-ald-medium": ("es/es_MX/ald/medium/es_MX-ald-medium", "019b3803293c93e34a206dd2e53a3889209a514e786fd7144f7b70196c579b63", "5a71498158e04afc8099bfd019c7e87c68eb9d042505a2b1a87e5c1ac2b1a61d"),
    "es_MX-claude-high": ("es/es_MX/claude/high/es_MX-claude-high", "3ef40a71ea63852cd8ab7e6fa7d2ecdcfa67a0b47c9c48e3f10e02ee02083ea0", "1afc81f703c0e4cb3b4d7c0dca096b8b54a98806807f0170cf5eb5557723c12d"),
    "pt_BR-cadu-medium": ("pt/pt_BR/cadu/medium/pt_BR-cadu-medium", "765f0809a6ea9035d4a6d0d008dbf8876e68b2dd32029312672fa8f405bdb535", "5fe03aa3d4901880554905b12075713cd552598c8a350455a1ec73f8b4e6be19"),
    "pt_BR-jeff-medium": ("pt/pt_BR/jeff/medium/pt_BR-jeff-medium", "3a6f4c46355813c2b7bbc4d16b6d13d60ed72074b952a393baace82a7d0c94b5", "7bf8145b572b36806f5ce0f1d3322b6711975bc7d0473e8d36fced4a9ec0030d"),
}

# the three voices of fetch.py (always present)
BASE_VOICES = ["pt_BR-faber-medium", "pt_BR-edresson-low", "pt_PT-tugao-medium"]

TEST_VOICES = [
    "pt_BR-jeff-medium", "es_ES-sharvard-medium", "es_MX-claude-high", "en_GB-alan-medium", "en_US-kusal-medium",
    "en_US-amy-medium", "en_GB-northern_english_male-medium", "en_US-hfc_female-medium",
]
VAL_VOICES = ["en_US-lessac-medium", "en_GB-alba-medium", "es_MX-ald-medium", "en_US-joe-medium"]
TEST_FRAC = 0.11
VAL_FRAC = 0.07
# at most this many speakers are used from a multi-speaker voice
SPEAKER_CAP = {"en_US-libritts_r-medium": 160}


def families(voice: str) -> str:
    return voice.split("-")[0]  # pt_BR, pt_PT, es_ES, en_US ...


def is_pt(voice: str) -> bool:
    return voice.startswith("pt_")


def onnx_path(voice: str) -> pathlib.Path:
    return VOICE_DIR / f"{voice}.onnx"


def fetch_extra() -> None:
    for name, (rel, onnx_sha, json_sha) in EXTRA.items():
        for suffix, expected in ((".onnx", onnx_sha), (".onnx.json", json_sha)):
            dest = VOICE_DIR / f"{name}{suffix}"
            if dest.exists() and sha256(dest) == expected:
                continue
            dest.parent.mkdir(parents=True, exist_ok=True)
            tmp = dest.with_suffix(dest.suffix + ".part")
            print("downloading", dest.name, flush=True)
            urllib.request.urlretrieve(f"{HF_BASE}/{urllib.parse.quote(rel)}{suffix}", tmp)
            got = sha256(tmp)
            if got != expected:
                tmp.unlink()
                raise SystemExit(f"SHA-256 mismatch for {dest.name}: {got}")
            tmp.replace(dest)


def check_extra() -> None:
    for name, (_rel, onnx_sha, json_sha) in EXTRA.items():
        for suffix, expected in ((".onnx", onnx_sha), (".onnx.json", json_sha)):
            p = VOICE_DIR / f"{name}{suffix}"
            if not p.exists() or sha256(p) != expected:
                raise SystemExit(f"{p} missing or SHA-256 mismatch: run fetch.py")


def num_speakers(voice: str) -> int:
    cfg = json.loads((VOICE_DIR / f"{voice}.onnx.json").read_text(encoding="utf-8"))
    return int(cfg.get("num_speakers", 1))


def _h(key: str) -> int:
    return int(hashlib.sha256(key.encode()).hexdigest(), 16)


def speaker_split(voice: str, speaker: int | None, n_used: int, rank: int) -> str:
    """rank = position of the speaker in the hash order of the speakers used from this voice."""
    if voice in TEST_VOICES:
        return "test"
    if voice in VAL_VOICES:
        return "val"
    if speaker is None:
        return "train"
    if rank < max(1, round(n_used * TEST_FRAC)):
        return "test"
    if rank < max(1, round(n_used * TEST_FRAC)) + max(1, round(n_used * VAL_FRAC)):
        return "val"
    return "train"


def speakers_of(voice: str) -> list[tuple[int | None, str]]:
    """[(speaker id or None, split)] for a voice."""
    n = num_speakers(voice)
    if n <= 1:
        return [(None, speaker_split(voice, None, 1, 0))]
    order = sorted(range(n), key=lambda s: _h(f"{voice}#{s}"))[: SPEAKER_CAP.get(voice, n)]
    return [(s, speaker_split(voice, s, len(order), i)) for i, s in enumerate(order)]


if __name__ == "__main__":  # python voices_extra.py: download + verify the extra voices
    fetch_extra()
    print("ok:", VOICE_DIR)

# every voice used, with its native language of the phonemizer
ALL_VOICES = BASE_VOICES + [
    "pt_BR-cadu-medium", "pt_BR-jeff-medium",
    "es_ES-davefx-medium", "es_ES-mls_10246-low", "es_ES-mls_9972-low", "es_ES-sharvard-medium", "es_ES-carlfm-x_low",
    "es_MX-ald-medium", "es_MX-claude-high", "es_AR-daniela-high",
    "en_GB-vctk-medium", "en_US-libritts_r-medium", "en_US-l2arctic-medium", "en_US-arctic-medium", "en_GB-aru-medium",
    "en_GB-semaine-medium",
    "en_US-ryan-medium", "en_US-lessac-medium", "en_US-amy-medium", "en_US-joe-medium", "en_US-john-medium",
    "en_US-kusal-medium", "en_US-norman-medium", "en_US-hfc_male-medium", "en_US-hfc_female-medium",
    "en_US-kathleen-low", "en_US-bryce-medium", "en_US-sam-medium", "en_US-mike-medium",
    "en_GB-alan-medium", "en_GB-alba-medium", "en_GB-jenny_dioco-medium", "en_GB-northern_english_male-medium",
    "en_GB-cori-medium", "en_GB-southern_english_female-low",
]
