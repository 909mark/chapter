# Stage 1: Build llama.cpp shared libraries with dynamic CPU + CUDA backends
FROM nvidia/cuda:12.4.1-devel-ubuntu22.04 AS llama-builder

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    ca-certificates \
    cmake \
    curl \
    ninja-build \
    && rm -rf /var/lib/apt/lists/*

ARG LLAMA_CPP_TAG=b10621
# 75=Turing (GTX 16xx/RTX 20xx) with PTX for forward-compat on Ampere/Ada/Blackwell
ARG CUDA_ARCHITECTURES="75"

WORKDIR /tmp/llama-build
RUN curl -fsSL "https://github.com/ggml-org/llama.cpp/archive/refs/tags/${LLAMA_CPP_TAG}.tar.gz" \
    | tar -xz --strip-components=1 \
    && cmake -B build -G Ninja \
        -DCMAKE_BUILD_TYPE=Release \
        -DBUILD_SHARED_LIBS=ON \
        -DGGML_CUDA=ON \
        -DGGML_CUDA_FA=OFF \
        -DGGML_BACKEND_DL=ON \
        -DGGML_NATIVE=OFF \
        -DCMAKE_CUDA_ARCHITECTURES="${CUDA_ARCHITECTURES}" \
        -DLLAMA_BUILD_TESTS=OFF \
        -DLLAMA_BUILD_EXAMPLES=OFF \
        -DLLAMA_BUILD_TOOLS=OFF \
        -DLLAMA_BUILD_SERVER=OFF \
        -DLLAMA_BUILD_COMMON=OFF \
        -DLLAMA_CURL=OFF \
    && cmake --build build --target llama ggml ggml-base ggml-cpu ggml-cuda -j"$(nproc)" \
    && mkdir -p /out/bin \
    && find build/bin -maxdepth 1 \( -type f -o -type l \) -name "*.so*" -exec cp -P {} /out/bin/ \;

# Stage 2: Runtime image with CUDA 12.4 + cuDNN 9 + automatic CPU fallback
FROM nvidia/cuda:12.4.1-cudnn-runtime-ubuntu22.04

ENV DEBIAN_FRONTEND=noninteractive
WORKDIR /app

# System runtime dependencies (Python 3, ffmpeg for speed adjustment, libsndfile1, libgomp1)
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    ffmpeg \
    libgomp1 \
    libsndfile1 \
    python-is-python3 \
    python3 \
    python3-pip \
    && rm -rf /var/lib/apt/lists/*

# Python dependencies for Qwen3-TTS GGUF + ONNX (GPU + CPU fallback)
COPY requirements.txt /app/requirements.txt
RUN pip3 install --no-cache-dir --upgrade pip \
    && pip3 install --no-cache-dir -r /app/requirements.txt

# Fetch pure-Python qwen3_tts_gguf inference package and install compiled llama.cpp CUDA+CPU libs
ARG QWEN3_TTS_GGUF_REF=main
RUN mkdir -p /tmp/qwen3_src /app/runtime \
    && curl -fsSL "https://github.com/HaujetZhao/Qwen3-TTS-GGUF/archive/${QWEN3_TTS_GGUF_REF}.tar.gz" \
       | tar -xz --strip-components=1 -C /tmp/qwen3_src \
    && mv /tmp/qwen3_src/qwen3_tts_gguf /app/runtime/qwen3_tts_gguf \
    && rm -rf /tmp/qwen3_src \
    && mkdir -p /app/runtime/qwen3_tts_gguf/inference/bin

COPY --from=llama-builder /out/bin/ /app/runtime/qwen3_tts_gguf/inference/bin/

# Copy HTTP server, pronunciation overrides, and reference voice anchors
COPY server.py /app/server.py
COPY pronunciation.json /app/pronunciation.json
COPY voices /app/voices

ENV HOST=0.0.0.0 \
    PORT=5001 \
    MODEL_DIR=/app/model-base \
    VOICES_DIR=/app/voices \
    DEFAULT_VOICE=grant_style_05_calm_clear \
    DEFAULT_LANGUAGE=english \
    ONNX_PROVIDER=AUTO \
    LLM_USE_GPU=auto \
    LLAMA_THREADS= \
    NVIDIA_VISIBLE_DEVICES=all \
    NVIDIA_DRIVER_CAPABILITIES=compute,utility \
    PYTHONUNBUFFERED=1 \
    LD_LIBRARY_PATH=/app/runtime/qwen3_tts_gguf/inference/bin:/usr/local/cuda/lib64

EXPOSE 5001

HEALTHCHECK --interval=15s --timeout=5s --start-period=60s --retries=5 \
    CMD curl -fsS http://127.0.0.1:5001/health || exit 1

CMD ["python3", "/app/server.py"]
