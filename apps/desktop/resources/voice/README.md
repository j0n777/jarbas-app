# Modelos de voz no repositório

Rodam só na janela oculta de áudio, em WebAssembly (`onnxruntime-web` 1.30.0). O processo principal confere o SHA-256
de cada um (`src/main/voice/models.ts`) antes de entregá-los à janela; um arquivo que não confere não é usado.

| arquivo | origem | licença |
|---|---|---|
| `silero_vad.onnx` | snakers4/silero-vad v6.2.3 | MIT |
| `melspectrogram.onnx`, `embedding_model.onnx` | dscripka/openWakeWord v0.5.1 (release) | CC BY-NC-SA 4.0 (modelos pré-treinados do openWakeWord) |
| `jarbas.onnx` | treinado em `tools/wakeword/` (Plano 3B, Task 12) | herda a restrição não comercial dos modelos acima |

Enquanto `jarbas.onnx` não existir (ou seu hash não estiver fixado em `WAKE_MODEL_SHA256`), a palavra de ativação fica
desligada e só as palmas acordam o Jarbas.

Uso pessoal, não comercial.
