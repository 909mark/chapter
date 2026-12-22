"""Generate Grant Sanderson-inspired synthetic male voice candidates using Qwen3-TTS VoiceDesign.

Saves auditionable .wav files and model-base-ready .json voice anchors (with spk_emb populated)
to services/qwen3-tts/voices/.
"""

from __future__ import annotations

import gc
import os
import sys
import time
import wave
from pathlib import Path

os.environ.setdefault("VK_LOADER_LAYERS_DISABLE", "~implicit~")
os.environ.setdefault("GGML_VK_VISIBLE_DEVICES", "0")

BASE = Path(__file__).resolve().parent
sys.path.insert(0, str(BASE / "runtime"))

import numpy as np  # noqa: E402
from qwen3_tts_gguf.inference import TTSConfig, TTSEngine  # noqa: E402
from qwen3_tts_gguf.inference.encoder import SpeakerEncoder  # noqa: E402
from qwen3_tts_gguf.inference.utils.audio import load_audio  # noqa: E402

SAMPLE_RATE = 24000
DESIGN_MODEL_DIR = BASE / "model-design"
BASE_MODEL_DIR = BASE / "model-base"
OUT_DIR = BASE / "voices"

ANCHOR_TEXT = (
    "Now, at first glance, this might seem completely straightforward. "
    "But if you pause and look at it from a slightly different angle, "
    "something really interesting starts to emerge."
)

CANDIDATES: list[dict[str, object]] = [
    {
        "name": "grant_style_01_warm",
        "seed": 101,
        "sub_seed": 107,
        "temperature": 0.75,
        "instruct": (
            "A warm, clear young American male narrator in his early thirties with a "
            "medium-tenor voice and smooth, unforced timbre. He speaks like a thoughtful, "
            "curious math educator guiding a listener through a fascinating idea—calm, "
            "welcoming, and genuinely engaged, with crisp studio clarity, measured pacing, "
            "and gentle pauses for ideas to sink in. Not booming or theatrical."
        ),
    },
    {
        "name": "grant_style_02_tenor",
        "seed": 202,
        "sub_seed": 211,
        "temperature": 0.70,
        "instruct": (
            "gender: Male.\n"
            "age: Early 30s, young adult.\n"
            "pitch: Medium-to-tenor vocal register, light and clear, never booming.\n"
            "speed: Moderate and measured with brief thoughtful pauses.\n"
            "volume: Conversational, steady, close-microphone studio level.\n"
            "clarity: Crisp, clean, effortless articulation.\n"
            "fluency: Natural conversational flow, sounds like thinking aloud.\n"
            "accent: General American English.\n"
            "texture: Smooth, clean, light intellectual warmth, no rasp.\n"
            "emotion: Quietly curious and gently enthusiastic.\n"
            "tone: Friendly peer explaining a clever insight, non-condescending.\n"
            "personality: Calm, inquisitive, approachable educator."
        ),
    },
    {
        "name": "grant_style_03_thoughtful",
        "seed": 303,
        "sub_seed": 313,
        "temperature": 0.70,
        "instruct": (
            "gender: Male.\n"
            "age: Late 20s to mid 30s.\n"
            "pitch: Balanced medium male pitch with gentle natural upward inflection on key phrases.\n"
            "speed: Deliberate, unhurried, thoughtful pacing that lets concepts breathe.\n"
            "volume: Soft-to-moderate, intimate narration volume.\n"
            "clarity: Very clear pronunciation, clean consonants.\n"
            "fluency: Smooth, reflective, like speaking naturally without a stiff script.\n"
            "accent: Neutral American English.\n"
            "texture: Warm, slightly bright, clean studio microphone tone.\n"
            "emotion: Wonder, patience, understated excitement at a neat pattern.\n"
            "tone: Explanatory, inviting, reflective.\n"
            "personality: Gentle, analytical, genuinely curious."
        ),
    },
    {
        "name": "grant_style_04_conversational",
        "seed": 404,
        "sub_seed": 419,
        "temperature": 0.75,
        "instruct": (
            "Young adult American male with a clean, approachable medium-high voice, "
            "speaking directly to a friend while exploring an intriguing puzzle. "
            "Natural conversational rhythm, understated emphasis instead of loud hype, "
            "subtle micro-pauses before surprising ideas, warm dry studio recording."
        ),
    },
    {
        "name": "grant_style_05_calm_clear",
        "seed": 505,
        "sub_seed": 521,
        "temperature": 0.65,
        "instruct": (
            "gender: Male.\n"
            "age: Early 30s.\n"
            "pitch: Natural mid-range male voice, steady and relaxed.\n"
            "speed: Even, comfortable audiobook pace, slightly unhurried.\n"
            "volume: Consistent, gentle, clear broadcast-free level.\n"
            "clarity: Extremely articulate and easy to follow for long listening sessions.\n"
            "fluency: Fluid, calm, naturally paced.\n"
            "accent: Standard American English.\n"
            "texture: Smooth, crisp, lightly warm, zero vocal fry or announcer bass.\n"
            "emotion: Serene, curious, attentive.\n"
            "tone: Grounded, patient, lucid narrator.\n"
            "personality: Thoughtful, clear-headed, encouraging."
        ),
    },
]


def save_pcm16_wav(path: Path, audio: np.ndarray, sr: int = SAMPLE_RATE) -> float:
    clipped = np.clip(np.asarray(audio, dtype=np.float32), -1.0, 1.0)
    pcm16 = (clipped * 32767.0).astype("<i2")
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(pcm16.tobytes())
    return len(pcm16) / float(sr)


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    print(f"[design] Loading VoiceDesign engine from {DESIGN_MODEL_DIR} ...", flush=True)
    t0 = time.perf_counter()
    engine = TTSEngine(
        model_dir=str(DESIGN_MODEL_DIR),
        onnx_provider="DML",
        llm_use_gpu=True,
        subprocess_decoder=False,
        verbose=True,
    )
    if not engine.ready:
        raise RuntimeError("VoiceDesign TTSEngine failed to initialize")
    print(f"[design] Engine ready in {time.perf_counter() - t0:.2f}s", flush=True)

    stream = engine.create_stream()
    saved_items: list[tuple[str, Path, Path, object]] = []

    for idx, spec in enumerate(CANDIDATES, start=1):
        name = str(spec["name"])
        seed = int(spec["seed"])
        sub_seed = int(spec["sub_seed"])
        temp = float(spec["temperature"])
        instruct = str(spec["instruct"])

        print(f"\n[design] ({idx}/{len(CANDIDATES)}) Generating {name} (seed={seed}, temp={temp}) ...", flush=True)
        res = None
        for attempt in range(2):
            cfg = TTSConfig(
                temperature=temp,
                sub_temperature=temp,
                seed=seed + attempt * 17,
                sub_seed=sub_seed + attempt * 17,
                streaming=False,
                max_steps=450,
            )
            t1 = time.perf_counter()
            res = stream.design(text=ANCHOR_TEXT, instruct=instruct, language="auto", config=cfg)
            elapsed = time.perf_counter() - t1
            if res is not None and res.audio is not None and len(res.audio) > SAMPLE_RATE * 2:
                dur = len(res.audio) / float(SAMPLE_RATE)
                print(
                    f"[design]   -> OK: dur={dur:.2f}s, gen={elapsed:.2f}s, rtf={elapsed / dur:.2f}x",
                    flush=True,
                )
                break
            print(f"[design]   -> Retry attempt {attempt + 1} (empty or too short)", flush=True)
            stream = engine.create_stream()

        if res is None or res.audio is None or len(res.audio) == 0:
            print(f"[design]   -> FAILED for {name}", flush=True)
            continue

        wav_path = OUT_DIR / f"{name}.wav"
        json_path = OUT_DIR / f"{name}.json"
        save_pcm16_wav(wav_path, res.audio, SAMPLE_RATE)
        res.info = f"seed={seed}; temp={temp}; {instruct}"
        saved_items.append((name, wav_path, json_path, res))

    print("\n[design] Shutting down VoiceDesign engine to free VRAM ...", flush=True)
    stream.shutdown()
    engine.shutdown()
    del stream, engine
    gc.collect()

    spk_enc_path = BASE_MODEL_DIR / "qwen3_tts_speaker_encoder.fp16.onnx"
    print(f"[design] Extracting speaker embeddings using {spk_enc_path} (CPU) ...", flush=True)
    spk_encoder = SpeakerEncoder(str(spk_enc_path))

    for name, wav_path, json_path, res in saved_items:
        samples = load_audio(wav_path, SAMPLE_RATE)
        if samples is not None:
            res.spk_emb = spk_encoder.encode(samples)
        res.save_json(str(json_path))
        has_emb = res.spk_emb is not None
        emb_shape = tuple(res.spk_emb.shape) if has_emb else None
        print(
            f"[design] Saved {wav_path.name} + {json_path.name} "
            f"(codes={res.codes.shape}, spk_emb={emb_shape})",
            flush=True,
        )

    print(f"\n[design] Done! Generated {len(saved_items)}/{len(CANDIDATES)} voice anchors in {OUT_DIR}", flush=True)


if __name__ == "__main__":
    main()
