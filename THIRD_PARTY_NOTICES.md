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

## npm dependencies

Listed in `pnpm-lock.yaml`. `pnpm licenses list` shows the license of each one.

## Trademarks

Claude, Codex, OpenAI, Gemini, Antigravity, Hermes, Grok and Muse belong to their owners. Jarbas is an independent project and is not affiliated with or endorsed by them.
