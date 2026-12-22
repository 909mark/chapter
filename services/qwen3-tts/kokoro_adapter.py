"""Drop-in Kokoro-compatible HTTP wrapper for local quantized Qwen3-TTS (GGUF)."""

from __future__ import annotations

import argparse
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

# Prevent dual-GPU / overlay Vulkan layer hangs on Windows before loading llama.cpp
os.environ.setdefault("VK_LOADER_LAYERS_DISABLE", "~implicit~")
os.environ.setdefault("GGML_VK_VISIBLE_DEVICES", "0")

BASE_DIR = Path(__file__).resolve().parent
RUNTIME_DIR = BASE_DIR / "runtime"
DEFAULT_MODEL_DIR = BASE_DIR / "model-base"
CUSTOM_VOICES_DIR = BASE_DIR / "voices"
BUNDLED_VOICES_DIR = BASE_DIR / "app" / "output" / "elaborate"
DEFAULT_VOICE_FILE = CUSTOM_VOICES_DIR / "grant_style_05_calm_clear.json"
PRONUNCIATION_FILE = BASE_DIR / "pronunciation.json"

sys.path.insert(0, str(RUNTIME_DIR))

import numpy as np  # noqa: E402
from qwen3_tts_gguf.inference import TTSConfig, TTSEngine  # noqa: E402

SAMPLE_RATE = 24000
DEFAULT_VOICE_ID = "af_bella"
KOKORO_VOICE_IDS = [
    "af_bella",
    "af_nicole",
    "af_sarah",
    "af_sky",
    "am_adam",
    "am_michael",
    "bf_emma",
    "bf_isabella",
    "bm_george",
]


def split_text_into_chunks(text: str, target_chars: int = 240, max_chars: int = 360) -> list[str]:
    """Split text on sentence/clause boundaries so each GGUF generation fits context cleanly."""
    cleaned = re.sub(r"\s+", " ", text).strip()
    if not cleaned:
        return []
    if len(cleaned) <= max_chars:
        return [cleaned]

    pieces: list[str] = []
    for sentence in re.split(r"(?<=[.!?])\s+", cleaned):
        if len(sentence) <= max_chars:
            pieces.append(sentence)
            continue
        cur = ""
        for clause in re.split(r"(?<=[,;:])\s+", sentence):
            if len(clause) > max_chars:
                if cur:
                    pieces.append(cur)
                    cur = ""
                words = clause.split(" ")
                buf = ""
                for word in words:
                    candidate = f"{buf} {word}".strip() if buf else word
                    if len(candidate) > max_chars and buf:
                        pieces.append(buf)
                        buf = word
                    else:
                        buf = candidate
                if buf:
                    pieces.append(buf)
                continue
            candidate = f"{cur} {clause}".strip() if cur else clause
            if len(candidate) > max_chars and cur:
                pieces.append(cur)
                cur = clause
            else:
                cur = candidate
        if cur:
            pieces.append(cur)

    chunks: list[str] = []
    cur = ""
    for piece in pieces:
        candidate = f"{cur} {piece}".strip() if cur else piece
        if cur and len(candidate) > max_chars:
            chunks.append(cur)
            cur = piece
        else:
            cur = candidate
        if len(cur) >= target_chars:
            chunks.append(cur)
            cur = ""
    if cur:
        chunks.append(cur)
    return chunks


def pcm_float_to_wav_bytes(audio: np.ndarray, sample_rate: int = SAMPLE_RATE) -> bytes:
    """Encode mono float32 audio in [-1, 1] as 16-bit PCM WAV bytes."""
    clipped = np.clip(np.asarray(audio, dtype=np.float32), -1.0, 1.0)
    pcm16 = (clipped * 32767.0).astype("<i2")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm16.tobytes())
    return buf.getvalue()


def build_atempo_filter(speed: float) -> str:
    """Chain ffmpeg atempo filters for arbitrary positive speeds (each stage must be 0.5..2.0)."""
    remaining = max(0.25, min(4.0, speed))
    parts: list[str] = []
    while remaining > 2.0:
        parts.append("atempo=2.0")
        remaining /= 2.0
    while remaining < 0.5:
        parts.append("atempo=0.5")
        remaining /= 0.5
    parts.append(f"atempo={remaining:.4f}")
    return ",".join(parts)


def apply_speed_ffmpeg(wav_bytes: bytes, speed: float) -> bytes:
    """Time-stretch WAV bytes with ffmpeg atempo, preserving 24 kHz mono 16-bit PCM."""
    if abs(speed - 1.0) <= 0.02 or not shutil.which("ffmpeg"):
        return wav_bytes

    in_path = None
    out_path = None
    try:
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as fin:
            fin.write(wav_bytes)
            in_path = fin.name
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as fout:
            out_path = fout.name
        subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-loglevel",
                "error",
                "-i",
                in_path,
                "-filter:a",
                build_atempo_filter(speed),
                "-ar",
                str(SAMPLE_RATE),
                "-ac",
                "1",
                "-c:a",
                "pcm_s16le",
                out_path,
            ],
            check=True,
        )
        return Path(out_path).read_bytes()
    finally:
        for p in (in_path, out_path):
            if p and os.path.exists(p):
                os.unlink(p)


class QwenTTSBackend:
    def __init__(self, model_dir: Path, language: str = "english"):
        self.model_dir = model_dir
        self.language = language
        self.lock = threading.Lock()
        self.engine: TTSEngine | None = None
        self.stream: Any = None
        self.voice_cache: dict[Path, Any] = {}
        self.ready = False
        self._pron_mtime: float = -1.0
        self._pron_pattern: re.Pattern[str] | None = None
        self._pron_map: dict[str, str] = {}

    def _reload_pronunciations_if_changed(self) -> None:
        if not PRONUNCIATION_FILE.is_file():
            self._pron_mtime = -1.0
            self._pron_pattern = None
            self._pron_map = {}
            return
        mtime = PRONUNCIATION_FILE.stat().st_mtime
        if mtime == self._pron_mtime:
            return
        try:
            raw = json.loads(PRONUNCIATION_FILE.read_text(encoding="utf-8"))
            if not isinstance(raw, dict):
                raise ValueError("pronunciation.json must be a JSON object")
            mapping = {
                str(k).strip().lower(): str(v)
                for k, v in raw.items()
                if str(k).strip() and isinstance(v, str)
            }
            if mapping:
                keys = sorted(mapping.keys(), key=len, reverse=True)
                self._pron_pattern = re.compile(
                    r"\b(?:" + "|".join(re.escape(k) for k in keys) + r")\b",
                    re.IGNORECASE,
                )
            else:
                self._pron_pattern = None
            self._pron_map = mapping
            self._pron_mtime = mtime
            print(f"[qwen3-adapter] Loaded {len(mapping)} pronunciation override(s)", flush=True)
        except Exception as exc:
            print(f"[qwen3-adapter] WARNING: failed to load {PRONUNCIATION_FILE}: {exc}", flush=True)

    def apply_pronunciation_overrides(self, text: str) -> str:
        self._reload_pronunciations_if_changed()
        if not self._pron_pattern:
            return text
        return self._pron_pattern.sub(lambda m: self._pron_map[m.group(0).lower()], text)

    def load(self) -> None:
        t0 = time.perf_counter()
        print(f"[qwen3-adapter] Loading model from {self.model_dir} ...", flush=True)
        engine = TTSEngine(
            model_dir=str(self.model_dir),
            onnx_provider="DML",
            llm_use_gpu=True,
            subprocess_decoder=False,
            verbose=True,
        )
        if not engine.ready:
            raise RuntimeError("TTSEngine failed to initialize")
        self.engine = engine
        self.stream = engine.create_stream()
        if DEFAULT_VOICE_FILE.exists():
            anchor = self.stream.set_voice(str(DEFAULT_VOICE_FILE))
            if anchor:
                self.voice_cache[DEFAULT_VOICE_FILE.resolve()] = anchor
        self.ready = True
        print(f"[qwen3-adapter] Ready in {time.perf_counter() - t0:.2f}s", flush=True)

    def resolve_voice_path(self, voice_id: str) -> Path:
        """Resolve a requested voice ID to a local .json/.wav anchor, falling back to DEFAULT_VOICE_FILE."""
        name = (voice_id or "").strip()
        if name:
            for directory in (CUSTOM_VOICES_DIR, BUNDLED_VOICES_DIR):
                if not directory.is_dir():
                    continue
                for ext in (".json", ".wav"):
                    candidate = directory / f"{name}{ext}"
                    if candidate.is_file():
                        return candidate.resolve()
        if DEFAULT_VOICE_FILE.is_file():
            return DEFAULT_VOICE_FILE.resolve()
        raise FileNotFoundError(f"No default reference voice found at {DEFAULT_VOICE_FILE}")

    def list_voices(self) -> list[str]:
        voices = list(KOKORO_VOICE_IDS)
        seen = set(voices)
        for directory in (CUSTOM_VOICES_DIR, BUNDLED_VOICES_DIR):
            if not directory.is_dir():
                continue
            for entry in sorted(directory.iterdir()):
                if entry.suffix.lower() in (".json", ".wav") and entry.stem.isascii():
                    if entry.stem not in seen:
                        voices.append(entry.stem)
                        seen.add(entry.stem)
        return voices

    def _get_voice_anchor(self, voice_path: Path) -> Any:
        assert self.stream is not None
        if voice_path in self.voice_cache:
            return self.voice_cache[voice_path]
        anchor = self.stream.set_voice(str(voice_path))
        if not anchor:
            raise RuntimeError(f"Failed to load reference voice: {voice_path}")
        self.voice_cache[voice_path] = anchor
        return anchor

    def synthesize(
        self,
        text: str,
        voice_id: str = DEFAULT_VOICE_ID,
        speed: float = 1.0,
        temperature: float = 0.7,
        language: str | None = None,
    ) -> tuple[bytes, float]:
        text = self.apply_pronunciation_overrides(text)
        chunks = split_text_into_chunks(text)
        if not chunks:
            raise ValueError("Text is empty")

        lang = (language or self.language).strip().lower() or "english"
        # Qwen3-TTS GGUF can miss EOS below 0.5 temperature.
        temp = max(0.5, min(1.5, float(temperature)))
        spd = float(speed) if speed else 1.0

        with self.lock:
            if not self.ready or self.engine is None or self.stream is None:
                raise RuntimeError("Engine not ready")

            voice_path = self.resolve_voice_path(voice_id)
            anchor = self._get_voice_anchor(voice_path)
            pause = np.zeros(int(SAMPLE_RATE * 0.12), dtype=np.float32)
            segments: list[np.ndarray] = []

            t0 = time.perf_counter()
            for idx, chunk in enumerate(chunks):
                audio_chunk = None
                est_steps = max(400, min(1600, len(chunk.split()) * 22))
                for attempt in range(2):
                    cfg = TTSConfig(
                        temperature=temp,
                        sub_temperature=temp,
                        seed=42 + idx + attempt * 17,
                        sub_seed=45 + idx + attempt * 17,
                        streaming=False,
                        max_steps=est_steps,
                    )
                    self.stream.set_voice(anchor)
                    res = self.stream.clone(text=chunk, language=lang, config=cfg)
                    if res is not None and res.audio is not None and len(res.audio) > 0:
                        audio_chunk = np.asarray(res.audio, dtype=np.float32)
                        break
                    # Reset stream on empty result and retry once with shifted seed.
                    self.stream = self.engine.create_stream()
                    anchor = self.stream.set_voice(str(voice_path))
                    self.voice_cache[voice_path] = anchor

                if audio_chunk is None:
                    raise RuntimeError(f"Empty audio returned for chunk {idx + 1}/{len(chunks)}")
                if segments:
                    segments.append(pause)
                segments.append(audio_chunk)

            merged = np.concatenate(segments) if len(segments) > 1 else segments[0]
            wav_bytes = pcm_float_to_wav_bytes(merged, SAMPLE_RATE)
            wav_bytes = apply_speed_ffmpeg(wav_bytes, spd)

            # Compute exact duration from final WAV PCM frame count.
            with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
                duration = wf.getnframes() / float(wf.getframerate())

            elapsed = time.perf_counter() - t0
            rtf = elapsed / duration if duration > 0 else float("inf")
            print(
                f"[qwen3-adapter] Synthesized {len(chunks)} chunk(s), "
                f"voice={voice_id}->{voice_path.stem}, speed={spd:.2f}, temp={temp:.2f}, "
                f"dur={duration:.2f}s, gen={elapsed:.2f}s, rtf={rtf:.2f}x",
                flush=True,
            )
            return wav_bytes, duration


def make_handler(backend: QwenTTSBackend):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:
            print(f"[http] {self.address_string()} - {format % args}", flush=True)

        def _send_json(self, status: int, payload: dict[str, Any]) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:
            path = self.path.split("?", 1)[0]
            if path == "/health":
                if backend.ready:
                    self._send_json(200, {"status": "ok", "service": "qwen3-tts"})
                else:
                    self._send_json(503, {"status": "loading", "service": "qwen3-tts"})
                return
            if path == "/voices":
                self._send_json(
                    200,
                    {"voices": backend.list_voices(), "default": DEFAULT_VOICE_ID},
                )
                return
            self._send_json(404, {"error": "Not found"})

        def do_POST(self) -> None:
            path = self.path.split("?", 1)[0]
            if path != "/synthesize":
                self._send_json(404, {"error": "Not found"})
                return

            try:
                content_len = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(content_len) if content_len > 0 else b"{}"
                payload = json.loads(raw.decode("utf-8"))
            except Exception as exc:
                self._send_json(400, {"error": f"Invalid JSON body: {exc}"})
                return

            text = payload.get("text", "")
            if not isinstance(text, str) or not text.strip():
                self._send_json(400, {"error": "Field 'text' must be a non-empty string"})
                return

            voice = str(payload.get("voice") or DEFAULT_VOICE_ID)
            try:
                speed = float(payload.get("speed", 1.0))
                temperature = float(payload.get("temperature", 0.7))
            except (TypeError, ValueError):
                self._send_json(400, {"error": "Fields 'speed' and 'temperature' must be numbers"})
                return

            language = payload.get("language")
            if language is not None and not isinstance(language, str):
                language = None

            try:
                wav_bytes, duration = backend.synthesize(
                    text=text,
                    voice_id=voice,
                    speed=speed,
                    temperature=temperature,
                    language=language,
                )
            except Exception as exc:
                print(f"[qwen3-adapter] ERROR: {exc}", flush=True)
                self._send_json(500, {"error": str(exc)})
                return

            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Content-Length", str(len(wav_bytes)))
            self.send_header("X-Audio-Duration", f"{duration:.3f}")
            self.send_header("X-Sample-Rate", str(SAMPLE_RATE))
            self.end_headers()
            self.wfile.write(wav_bytes)

    return Handler


def main() -> None:
    parser = argparse.ArgumentParser(description="Kokoro-compatible HTTP wrapper for Qwen3-TTS GGUF")
    parser.add_argument("--host", default="0.0.0.0", help="Bind host (default: 0.0.0.0)")
    parser.add_argument("--port", type=int, default=5001, help="Bind port (default: 5001)")
    parser.add_argument("--model-dir", type=Path, default=DEFAULT_MODEL_DIR, help="Path to GGUF model dir")
    parser.add_argument("--language", default="english", help="Default synthesis language")
    args = parser.parse_args()

    backend = QwenTTSBackend(model_dir=args.model_dir, language=args.language)
    backend.load()

    server = ThreadingHTTPServer((args.host, args.port), make_handler(backend))
    print(f"[qwen3-adapter] Listening on http://{args.host}:{args.port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[qwen3-adapter] Shutting down...", flush=True)
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
