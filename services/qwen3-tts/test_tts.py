import os
import subprocess
import sys
import time
from pathlib import Path

os.environ.setdefault("VK_LOADER_LAYERS_DISABLE", "~implicit~")
os.environ.setdefault("GGML_VK_VISIBLE_DEVICES", "0")

BASE = Path(__file__).resolve().parent
sys.path.insert(0, str(BASE / "runtime"))

from qwen3_tts_gguf.inference import TTSEngine, TTSConfig  # noqa: E402


def vram_info() -> str:
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=memory.used,memory.free,memory.total", "--format=csv,noheader"],
            text=True,
        ).strip()
        return out
    except Exception as exc:
        return f"unavailable ({exc})"


def main():
    model_dir = BASE / "model-base"
    voice_json = BASE / "app" / "output" / "elaborate" / "Vivian.json"
    out_wav = BASE / "test_output.wav"

    print(f"VRAM before load: {vram_info()}", flush=True)
    t0 = time.perf_counter()
    engine = TTSEngine(
        model_dir=str(model_dir),
        onnx_provider="DML",
        llm_use_gpu=True,
        subprocess_decoder=False,
        verbose=True,
    )
    if not engine.ready:
        raise RuntimeError("TTSEngine failed to initialize")
    t_load = time.perf_counter() - t0
    print(f"Engine load time: {t_load:.2f}s | VRAM after load: {vram_info()}", flush=True)

    stream = engine.create_stream()
    ok = stream.set_voice(str(voice_json))
    if not ok:
        raise RuntimeError("Failed to set reference voice")

    text = "Hello! Qwen three T T S is now running locally on your laptop using quantized G G U F weights."
    cfg = TTSConfig(
        temperature=0.8,
        sub_temperature=0.8,
        seed=42,
        sub_seed=45,
        streaming=False,
        max_steps=600,
    )

    print(f"Generating: {text}", flush=True)
    t1 = time.perf_counter()
    result = stream.clone(text=text, language="english", config=cfg)
    t_gen = time.perf_counter() - t1

    if result is None or result.audio is None or len(result.audio) == 0:
        raise RuntimeError("Generation returned empty audio")

    sr = getattr(result, "sr", None) or getattr(result, "sample_rate", 24000)
    dur = len(result.audio) / sr
    rtf = t_gen / dur if dur > 0 else float("inf")

    result.save(str(out_wav))
    print(f"Saved: {out_wav}", flush=True)
    print(f"Audio duration: {dur:.2f}s ({sr} Hz)", flush=True)
    print(f"Generation time: {t_gen:.2f}s | RTF: {rtf:.2f}x", flush=True)
    print(f"VRAM after gen: {vram_info()}", flush=True)


if __name__ == "__main__":
    main()
