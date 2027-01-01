# Third-party notices

The Jarbas source code is under the license in [LICENSE.md](LICENSE.md). The files below come from other projects and keep their own terms.

## Models in this repository (`apps/desktop/resources/voice/`)

| File | Origin | License |
|---|---|---|
| `silero_vad.onnx` | [snakers4/silero-vad](https://github.com/snakers4/silero-vad) v6.2.3 | MIT |
| `melspectrogram.onnx`, `embedding_model.onnx` | [dscripka/openWakeWord](https://github.com/dscripka/openWakeWord) v0.5.1 | CC BY-NC-SA 4.0 |
| `jarbas.onnx` | trained in `tools/wakeword/` on the features of the two models above | CC BY-NC-SA 4.0 |

The CC BY-NC-SA 4.0 models do not allow commercial use, whoever the user is. A commercial version of Jarbas needs a wake word that does not depend on them.

## Downloaded by the app, only after a click

Voice engines, voices and local models are not in this repository. The app downloads them from their own publishers and checks their SHA-256. Among them, the pronunciation data of eSpeak NG, and the sherpa-onnx 1.13.8 binary that links it, include code under GPL-3.0-or-later.

### TinyASR, the fast recognition engine

Downloaded from [dkaraush/tinyasr](https://github.com/dkaraush/tinyasr) at commit `c2e03f26442ab2e4b9e14c3919a85eede2f86d84`: the speech model, the speech detector and the WebAssembly builds. `apps/desktop/resources/voice/tinyasr-worker.mjs` follows the loader of that project's web page.

- TinyASR, including its model files: [Apache License 2.0](https://github.com/dkaraush/tinyasr/blob/c2e03f26442ab2e4b9e14c3919a85eede2f86d84/LICENSE).
- The models were trained primarily on [YODAS v3](https://huggingface.co/datasets/espnet/yodas3) (ESPnet, [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/)), Creative Commons licensed YouTube audio; per-source attribution is on the dataset card.
- Speech detection in it: [Silero VAD](https://github.com/snakers4/silero-vad), MIT, Copyright (c) 2020-present Silero Team.

## npm dependencies

Listed in `pnpm-lock.yaml`. `pnpm licenses list` shows the license of each one. `web-push` is under the MPL-2.0 and is used unmodified.

## Trademarks

Claude, Codex, OpenAI, Gemini, Antigravity, Hermes, Grok and Muse belong to their owners. Jarbas is an independent project and is not affiliated with or endorsed by them.
