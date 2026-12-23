"""Provider-agnostic HTTP TTS server for local quantized Qwen3-TTS (GGUF + ONNX).

Implements the generic HTTP TTS provider contract:
  - GET  /health     -> 200 when model is loaded and ready, 503 while loading/unavailable
  - GET  /voices     -> 200 JSON { "voices": [...], "default": "<voice_id>" }
  - POST /synthesize -> 200 audio/wav with X-Audio-Duration and X-Sample-Rate headers
"""

from __future__ import annotations

import argparse
import ctypes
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
RUNTIME_DIR = Path(os.environ.get("RUNTIME_DIR", str(BASE_DIR / "runtime")))
DEFAULT_MODEL_DIR = Path(os.environ.get("MODEL_DIR", str(BASE_DIR / "model-base")))
VOICES_DIR = Path(os.environ.get("VOICES_DIR", str(BASE_DIR / "voices")))
DEFAULT_VOICE_ID = os.environ.get("DEFAULT_VOICE", "grant_style_05_calm_clear")
PRONUNCIATION_FILE = Path(os.environ.get("PRONUNCIATION_FILE", str(BASE_DIR / "pronunciation.json")))

if str(RUNTIME_DIR) not in sys.path:
    sys.path.insert(0, str(RUNTIME_DIR))

import numpy as np  # noqa: E402

SAMPLE_RATE = 24000


def _env_bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


def _detect_cuda_available() -> bool:
    """Return True if a usable CUDA GPU is visible to this process."""
    for lib_name in ("libcuda.so.1", "libcuda.so", "nvcuda.dll"):
        try:
            libcuda = ctypes.CDLL(lib_name)
        except OSError:
            continue
        try:
            if libcuda.cuInit(0) != 0:
                return False
            count = ctypes.c_int(0)
            if libcuda.cuDeviceGetCount(ctypes.byref(count)) != 0:
                return False
            return count.value > 0
        except Exception:
            return False
    return False


def _resolve_cpu_threads() -> int:
    """Determine optimal CPU thread count (defaults to all available logical CPUs)."""
    raw = (os.environ.get("LLAMA_THREADS") or "").strip()
    if raw:
        try:
            val = int(raw)
            if val > 0:
                return val
        except ValueError:
            pass
    return max(1, os.cpu_count() or 4)


def _resolve_llm_use_gpu(raw_value: str | bool, cuda_available: bool) -> bool:
    if isinstance(raw_value, bool):
        return raw_value
    normalized = str(raw_value or "auto").strip().lower()
    if normalized in ("auto", ""):
        return cuda_available
    if normalized in ("1", "true", "yes", "on"):
        if not cuda_available:
            print(
                "[qwen3-tts] WARNING: LLM_USE_GPU requested but no CUDA GPU detected; falling back to CPU",
                flush=True,
            )
            return False
        return True
    return False


def _resolve_onnx_provider(raw_value: str, cuda_available: bool) -> str:
    normalized = (raw_value or "AUTO").strip().upper()
    if normalized == "AUTO":
        if cuda_available:
            try:
                import onnxruntime as ort

                if "CUDAExecutionProvider" in ort.get_available_providers():
                    return "CUDA"
            except Exception:
                pass
        return "CPU"
    if normalized in ("GPU", "CUDA", "TRT", "TENSORRT") and not cuda_available:
        print(
            f"[qwen3-tts] WARNING: ONNX_PROVIDER={normalized} requested but no CUDA GPU detected; falling back to CPU",
            flush=True,
        )
        return "CPU"
    return normalized


def _patch_runtime_threading(cpu_threads: int) -> None:
    """Override qwen3_tts_gguf's conservative thread defaults (cpu_count // 2, OMP_NUM_THREADS=4)."""
    os.environ["OMP_NUM_THREADS"] = str(cpu_threads)
    os.environ["OPENBLAS_NUM_THREADS"] = str(cpu_threads)
    os.environ["MKL_NUM_THREADS"] = str(cpu_threads)

    try:
        from qwen3_tts_gguf.inference import llama as llama_mod

        orig_init = llama_mod.LlamaContext.__init__
        if not getattr(orig_init, "_chapter_patched", False):

            def _patched_init(
                self,
                model,
                n_ctx=2048,
                n_batch=2048,
                n_ubatch=512,
                n_seq_max=1,
                embeddings=False,
                pooling_type=0,
                flash_attn=True,
                offload_kqv=True,
                no_perf=True,
                n_threads=None,
                n_threads_batch=None,
            ):
                resolved_threads = n_threads or cpu_threads
                resolved_batch = n_threads_batch or cpu_threads
                return orig_init(
                    self,
                    model,
                    n_ctx=n_ctx,
                    n_batch=n_batch,
                    n_ubatch=n_ubatch,
                    n_seq_max=n_seq_max,
                    embeddings=embeddings,
                    pooling_type=pooling_type,
                    flash_attn=False,
                    offload_kqv=offload_kqv,
                    no_perf=no_perf,
                    n_threads=resolved_threads,
                    n_threads_batch=resolved_batch,
                )

            _patched_init._chapter_patched = True  # type: ignore[attr-defined]
            llama_mod.LlamaContext.__init__ = _patched_init  # type: ignore[assignment]
    except Exception as exc:
        print(f"[qwen3-tts] WARNING: could not patch llama thread count: {exc}", flush=True)

    # Also ensure ONNX Runtime CPU sessions use all available threads when running on CPU
    try:
        import onnxruntime as ort

        orig_session = ort.InferenceSession
        if not getattr(orig_session, "_chapter_patched", False):

            class _ThreadedInferenceSession(orig_session):
                _chapter_patched = True

                def __init__(self, path_or_bytes, sess_options=None, providers=None, **kwargs):
                    opts = sess_options or ort.SessionOptions()
                    if getattr(opts, "intra_op_num_threads", 0) == 0:
                        opts.intra_op_num_threads = cpu_threads
                    if getattr(opts, "inter_op_num_threads", 0) == 0:
                        opts.inter_op_num_threads = max(1, min(2, cpu_threads // 2))
                    super().__init__(path_or_bytes, sess_options=opts, providers=providers, **kwargs)

            ort.InferenceSession = _ThreadedInferenceSession  # type: ignore[misc]
    except Exception as exc:
        print(f"[qwen3-tts] WARNING: could not patch ONNX Runtime thread count: {exc}", flush=True)


def _format_voice_name(stem: str) -> str:
    parts = [p for p in re.split(r"[_\-]+", stem) if p]
    if not parts:
        return stem
    return " ".join(p.capitalize() for p in parts)


def _extract_voice_metadata(voice_path: Path) -> dict[str, Any]:
    stem = voice_path.stem
    meta: dict[str, Any] = {
        "id": stem,
        "name": _format_voice_name(stem),
        "language": "en",
    }
    if voice_path.suffix.lower() == ".json":
        try:
            data = json.loads(voice_path.read_text(encoding="utf-8"))
            info = str(data.get("info") or "")
            if info:
                lower = info.lower()
                if "gender: male" in lower:
                    meta["gender"] = "male"
                elif "gender: female" in lower:
                    meta["gender"] = "female"
                tone_match = re.search(r"tone:\s*([^\n.]+)", info, re.IGNORECASE)
                if tone_match:
                    meta["description"] = tone_match.group(1).strip()
        except Exception:
            pass
    return meta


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
    def __init__(
        self,
        model_dir: Path,
        voices_dir: Path,
        language: str = "english",
        onnx_provider: str = "AUTO",
        llm_use_gpu: str | bool = "auto",
    ):
        self.model_dir = model_dir
        self.voices_dir = voices_dir
        self.language = language
        self.cpu_count = os.cpu_count() or 1
        self.llama_threads = _resolve_cpu_threads()
        self.cuda_available = _detect_cuda_available()
        self.onnx_provider = _resolve_onnx_provider(onnx_provider, self.cuda_available)
        self.llm_use_gpu = _resolve_llm_use_gpu(llm_use_gpu, self.cuda_available)
        self.active_onnx_provider: str | None = None
        self.lock = threading.Lock()
        self.engine: Any = None
        self.stream: Any = None
        self.voice_cache: dict[Path, Any] = {}
        self.ready = False
        self.status = "loading"
        self.error: str | None = None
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
            print(f"[qwen3-tts] Loaded {len(mapping)} pronunciation override(s)", flush=True)
        except Exception as exc:
            print(f"[qwen3-tts] WARNING: failed to load {PRONUNCIATION_FILE}: {exc}", flush=True)

    def apply_pronunciation_overrides(self, text: str) -> str:
        self._reload_pronunciations_if_changed()
        if not self._pron_pattern:
            return text
        return self._pron_pattern.sub(lambda m: self._pron_map[m.group(0).lower()], text)

    def load(self) -> None:
        t0 = time.perf_counter()
        try:
            required = [
                "qwen3_tts_talker.q5_k.gguf",
                "qwen3_tts_predictor.q8_0.gguf",
                "qwen3_tts_decoder.fp16.onnx",
                "tokenizer.json",
            ]
            missing = [f for f in required if not (self.model_dir / f).is_file()]
            if missing:
                self.status = "unavailable"
                self.error = (
                    f"Missing Qwen3-TTS model files in {self.model_dir}: {', '.join(missing)}"
                )
                print(f"[qwen3-tts] WARNING: {self.error}", flush=True)
                return

            from qwen3_tts_gguf.inference import TTSEngine

            # Patch thread defaults after importing qwen3_tts_gguf (decoder.py sets OMP_NUM_THREADS=4 on import)
            _patch_runtime_threading(self.llama_threads)

            print(
                f"[qwen3-tts] Loading model from {self.model_dir} "
                f"(cuda_available={self.cuda_available}, onnx_provider={self.onnx_provider}, "
                f"llm_use_gpu={self.llm_use_gpu}, llama_threads={self.llama_threads}/{self.cpu_count}) ...",
                flush=True,
            )
            engine = TTSEngine(
                model_dir=str(self.model_dir),
                onnx_provider=self.onnx_provider,
                llm_use_gpu=self.llm_use_gpu,
                subprocess_decoder=False,
                verbose=True,
            )
            if not engine.ready:
                raise RuntimeError("TTSEngine failed to initialize")

            self.engine = engine
            dec = getattr(engine, "decoder", None)
            inner_dec = getattr(dec, "_dec", dec)
            self.active_onnx_provider = getattr(inner_dec, "active_provider", None)
            self.stream = engine.create_stream()

            try:
                default_voice_path = self.resolve_voice_path(DEFAULT_VOICE_ID)
                anchor = self.stream.set_voice(str(default_voice_path))
                if anchor:
                    self.voice_cache[default_voice_path] = anchor
            except FileNotFoundError as exc:
                print(f"[qwen3-tts] WARNING: {exc}", flush=True)

            self.ready = True
            self.status = "ok"
            self.error = None
            print(f"[qwen3-tts] Ready in {time.perf_counter() - t0:.2f}s", flush=True)
        except Exception as exc:
            self.ready = False
            self.status = "error"
            self.error = str(exc)
            print(f"[qwen3-tts] ERROR during model load: {exc}", flush=True)

    def _iter_voice_files(self) -> list[Path]:
        if not self.voices_dir.is_dir():
            return []
        by_stem: dict[str, Path] = {}
        # Prefer .json voice anchors over .wav when both exist
        for entry in sorted(self.voices_dir.iterdir()):
            if not entry.is_file() or not entry.stem.isascii():
                continue
            ext = entry.suffix.lower()
            if ext == ".json":
                by_stem[entry.stem] = entry.resolve()
            elif ext == ".wav" and entry.stem not in by_stem:
                by_stem[entry.stem] = entry.resolve()
        return list(by_stem.values())

    def resolve_voice_path(self, voice_id: str) -> Path:
        """Resolve a requested voice ID to a local .json/.wav anchor, falling back to default."""
        name = (voice_id or "").strip()
        if name and self.voices_dir.is_dir():
            for ext in (".json", ".wav"):
                candidate = self.voices_dir / f"{name}{ext}"
                if candidate.is_file():
                    return candidate.resolve()

        if self.voices_dir.is_dir():
            for ext in (".json", ".wav"):
                default_candidate = self.voices_dir / f"{DEFAULT_VOICE_ID}{ext}"
                if default_candidate.is_file():
                    return default_candidate.resolve()

        all_voices = self._iter_voice_files()
        if all_voices:
            return all_voices[0]

        raise FileNotFoundError(f"No reference voice files found in {self.voices_dir}")

    def list_voices(self) -> list[dict[str, Any]]:
        voices = [_extract_voice_metadata(path) for path in self._iter_voice_files()]
        # Put default voice first for UX convenience
        voices.sort(key=lambda v: (0 if v["id"] == DEFAULT_VOICE_ID else 1, v["id"]))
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
        from qwen3_tts_gguf.inference import TTSConfig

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
                raise RuntimeError(self.error or "Engine not ready")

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

            with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
                duration = wf.getnframes() / float(wf.getframerate())

            elapsed = time.perf_counter() - t0
            rtf = elapsed / duration if duration > 0 else float("inf")
            print(
                f"[qwen3-tts] Synthesized {len(chunks)} chunk(s), "
                f"voice={voice_id}->{voice_path.stem}, speed={spd:.2f}, temp={temp:.2f}, "
                f"dur={duration:.2f}s, gen={elapsed:.2f}s, rtf={rtf:.2f}x",
                flush=True,
            )
            return wav_bytes, duration


def make_handler(backend: QwenTTSBackend):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:
            print(f"[qwen3-tts] {self.address_string()} - {format % args}", flush=True)

        def _send_json(self, status: int, payload: dict[str, Any]) -> None:
            body = json.dumps(payload).encode("utf-8")
            try:
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                if status >= 400:
                    self.send_header("Connection", "close")
                    self.close_connection = True
                self.end_headers()
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                print("[qwen3-tts] Client disconnected before JSON response completed", flush=True)

        def do_GET(self) -> None:
            path = self.path.split("?", 1)[0]
            if path == "/health":
                max_chunk_chars = int(os.environ.get("MAX_CHUNK_CHARS", "300"))
                if backend.ready:
                    self._send_json(
                        200,
                        {
                            "status": "ok",
                            "service": "qwen3-tts",
                            "ready": True,
                            "cuda_available": backend.cuda_available,
                            "onnx_provider": backend.onnx_provider,
                            "active_onnx_provider": backend.active_onnx_provider,
                            "llm_use_gpu": backend.llm_use_gpu,
                            "llama_threads": backend.llama_threads,
                            "cpu_count": backend.cpu_count,
                            "maxChunkChars": max_chunk_chars,
                        },
                    )
                else:
                    payload: dict[str, Any] = {
                        "status": backend.status,
                        "service": "qwen3-tts",
                        "ready": False,
                    }
                    if backend.error:
                        payload["error"] = backend.error
                    self._send_json(503, payload)
                return

            if path == "/voices":
                voices = backend.list_voices()
                default_id = (
                    DEFAULT_VOICE_ID
                    if any(v["id"] == DEFAULT_VOICE_ID for v in voices)
                    else (voices[0]["id"] if voices else DEFAULT_VOICE_ID)
                )
                self._send_json(200, {"voices": voices, "default": default_id})
                return

            self._send_json(404, {"error": "Not found"})

        def do_POST(self) -> None:
            path = self.path.split("?", 1)[0]
            try:
                content_len = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                content_len = 0
            raw = self.rfile.read(content_len) if content_len > 0 else b"{}"

            if path != "/synthesize":
                self._send_json(404, {"error": "Not found"})
                return

            if not backend.ready:
                self._send_json(
                    503,
                    {"error": backend.error or "Qwen3 TTS service is still loading"},
                )
                return

            try:
                payload = json.loads(raw.decode("utf-8"))
            except Exception as exc:
                self._send_json(400, {"error": f"Invalid JSON body: {exc}"})
                return

            text = payload.get("text", "")
            if not isinstance(text, str) or not text.strip():
                self._send_json(400, {"error": "Field 'text' must be a non-empty string"})
                return

            settings = payload.get("settings")
            if not isinstance(settings, dict):
                settings = {}

            voice = str(payload.get("voiceId") or payload.get("voice") or DEFAULT_VOICE_ID)
            raw_speed = payload.get("speed", settings.get("speed", 1.0))
            raw_temp = payload.get("temperature", settings.get("temperature", 0.7))
            try:
                speed = float(raw_speed)
                temperature = float(raw_temp)
            except (TypeError, ValueError):
                self._send_json(400, {"error": "Fields 'speed' and 'temperature' must be numbers"})
                return

            language = payload.get("language", settings.get("language"))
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
                print(f"[qwen3-tts] ERROR: {exc}", flush=True)
                self._send_json(500, {"error": str(exc)})
                return

            try:
                self.send_response(200)
                self.send_header("Content-Type", "audio/wav")
                self.send_header("Content-Length", str(len(wav_bytes)))
                self.send_header("X-Audio-Duration", f"{duration:.3f}")
                self.send_header("X-Sample-Rate", str(SAMPLE_RATE))
                self.end_headers()
                self.wfile.write(wav_bytes)
            except (BrokenPipeError, ConnectionResetError):
                print(
                    "[qwen3-tts] Client disconnected before audio response completed",
                    flush=True,
                )

    return Handler


def main() -> None:
    parser = argparse.ArgumentParser(description="HTTP TTS server for quantized Qwen3-TTS (GGUF)")
    parser.add_argument("--host", default=os.environ.get("HOST", "0.0.0.0"), help="Bind host")
    parser.add_argument(
        "--port", type=int, default=int(os.environ.get("PORT", "5001")), help="Bind port"
    )
    parser.add_argument(
        "--model-dir", type=Path, default=DEFAULT_MODEL_DIR, help="Path to GGUF/ONNX model dir"
    )
    parser.add_argument(
        "--voices-dir", type=Path, default=VOICES_DIR, help="Path to reference voices dir"
    )
    parser.add_argument(
        "--language",
        default=os.environ.get("DEFAULT_LANGUAGE", "english"),
        help="Default synthesis language",
    )
    parser.add_argument(
        "--onnx-provider",
        default=os.environ.get("ONNX_PROVIDER", "AUTO"),
        help="ONNX Runtime execution provider (AUTO, CPU, GPU, CUDA, DML)",
    )
    parser.add_argument(
        "--llm-use-gpu",
        default=os.environ.get("LLM_USE_GPU", "auto"),
        help="Offload GGUF Talker/Predictor layers to GPU (auto, true, false)",
    )
    args = parser.parse_args()

    backend = QwenTTSBackend(
        model_dir=args.model_dir,
        voices_dir=args.voices_dir,
        language=args.language,
        onnx_provider=args.onnx_provider,
        llm_use_gpu=args.llm_use_gpu,
    )

    # Start loading model in background so HTTP server binds immediately and /health reports status
    loader = threading.Thread(target=backend.load, name="qwen3-loader", daemon=True)
    loader.start()

    server = ThreadingHTTPServer((args.host, args.port), make_handler(backend))
    print(f"[qwen3-tts] Listening on http://{args.host}:{args.port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[qwen3-tts] Shutting down...", flush=True)
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
