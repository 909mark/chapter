# Qwen3-TTS Local Adapter (GGUF / Vulkan + DirectML)

Drop-in Kokoro-compatible HTTP wrapper for running quantized **Qwen3-TTS 1.7B** locally on a 4 GB+ GPU (tested on GTX 1650 Ti at ~1.7 GB VRAM and ~0.65× RTF).

## What's Tracked vs. Local Only

Tracked in git:
- `kokoro_adapter.py` — HTTP wrapper (`GET /health`, `GET /voices`, `POST /synthesize`) returning 24 kHz 16-bit mono WAV with `X-Audio-Duration` and `X-Sample-Rate` headers
- `start_adapter.ps1` — Windows launcher with Vulkan env fixes
- `docker-compose.qwen3.yml` — Compose override routing `chapter-server` to `http://host.docker.internal:5001`
- `design_voices.py` — generates synthetic voice anchors using VoiceDesign (`model-design`)
- `pronunciation.json` — hot-reloaded word/acronym pronunciation overrides
- `test_tts.py` — standalone smoke test / benchmark
- `voices/` — synthetic reference voice anchors (`.json` + `.wav`)

Gitignored (download locally):
- `app/` — prebuilt Windows Vulkan bundle (`HaujetZhao/Qwen3-TTS-GGUF` release `v0.2`)
- `runtime/` — pure-Python `qwen3_tts_gguf` package + `inference/bin` Vulkan DLLs copied from `app/internal/qwen3_tts_gguf`
- `model-base/` — quantized `Qwen3-TTS-12Hz-1.7B-Base` weights (`Solidaxel/Qwen3-TTS-GGUF`, ~2.3 GB)
- `model-design/` — optional quantized `VoiceDesign` weights (~2.3 GB, only needed for `design_voices.py`)
- `.venv/` — local Python virtual environment

## Setup (Windows)

```powershell
python -m venv --system-site-packages services\qwen3-tts\.venv
& "services\qwen3-tts\.venv\Scripts\python.exe" -m pip install onnxruntime-directml tokenizers soundfile sounddevice gguf
```

Place the extracted `qwen3_tts_gguf` package (with `inference/bin`) under `services/qwen3-tts/runtime/` and the quantized weights under `services/qwen3-tts/model-base/`.

## Usage

1. Start the local adapter:
   ```powershell
   & ".\services\qwen3-tts\start_adapter.ps1"
   ```
   *(Sets `VK_LOADER_LAYERS_DISABLE=~implicit~` and `GGML_VK_VISIBLE_DEVICES=0` to avoid dual-GPU/overlay Vulkan hangs on Windows.)*

2. Start `chapter` using the override (from repo root):
   ```powershell
   docker compose -f docker-compose.yml -f services/qwen3-tts/docker-compose.qwen3.yml up -d --no-build
   ```

3. Clear any previously cached Kokoro audio in **Settings → Clear Audio Cache**.

## Revert to Kokoro

```powershell
docker compose -f docker-compose.yml up -d --no-build
```
