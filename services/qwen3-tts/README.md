# Qwen3-TTS Service (GGUF + ONNX)

Containerized HTTP TTS service for local quantized **Qwen3-TTS 1.7B**, implementing Chapter's provider-agnostic HTTP TTS contract:

- `GET /health` — returns `200` when the model is loaded and ready (`503` while loading or if model files are missing)
- `GET /voices` — returns available reference voices and the default voice ID
- `POST /synthesize` — accepts `{ "text", "voice" | "voiceId", "speed", "temperature", "language" }` and returns 24 kHz 16-bit mono WAV with `X-Audio-Duration` and `X-Sample-Rate` headers

## Docker Compose (Default)

`qwen3-tts` starts automatically as part of the default Docker Compose stack from the repository root:

```bash
docker compose up -d --build
```

`server` and `tts-worker` default to:
- `TTS_DEFAULT_PROVIDER=http`
- `TTS_PROVIDER_URL=http://qwen3-tts:5001`
- `TTS_PROVIDER_NAME=Qwen3 TTS`

`server` does **not** depend on `qwen3-tts` health, so ebook reading works even while Qwen3-TTS is starting up or if model weights are not yet present. To switch to the built-in mock provider (e.g., for fast CI/testing), set `TTS_DEFAULT_PROVIDER=mock` in `.env`.

## Model Weights

Model weights are gitignored and mounted read-only into the container from `services/qwen3-tts/model-base` to `/app/model-base`.

Place the quantized `Qwen3-TTS-12Hz-1.7B-Base` files (`Solidaxel/Qwen3-TTS-GGUF`, ~2.3 GB) in `services/qwen3-tts/model-base/`:
- `qwen3_tts_talker.q5_k.gguf`
- `qwen3_tts_predictor.q8_0.gguf`
- `qwen3_tts_decoder.fp16.onnx`
- `qwen3_tts_codec_encoder.fp16.onnx`
- `qwen3_tts_speaker_encoder.fp16.onnx`
- `tokenizer.json`
- `embeddings/*.npy`

## Tracked Files

- `Dockerfile` — Linux container image with `qwen3_tts_gguf`, `llama.cpp` `b10621` shared libraries, ONNX Runtime, and `ffmpeg`
- `server.py` — provider-agnostic HTTP TTS server
- `requirements.txt` — Python runtime dependencies
- `pronunciation.json` — hot-reloaded word/acronym pronunciation overrides
- `voices/` — synthetic reference voice anchors (`.json` + `.wav`)
- `design_voices.py` — optional utility for generating new synthetic voice anchors
- `test_tts.py` — standalone smoke test
