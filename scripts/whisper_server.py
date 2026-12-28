# /// script
# requires-python = ">=3.12"
# dependencies = ["transcribe-cpp==0.6.0", "numpy", "huggingface_hub"]
# ///
"""Long-running local speech-to-text for Discord voice messages and voice calls (model kept loaded).
Model: Cohere Transcribe 2.0, Q4_K_M GGUF on transcribe.cpp (owner request 2026-12-28; about 1.4 GB VRAM).
The "whisper" file, unit and socket names are kept so callers do not change.
Unix socket at $XDG_RUNTIME_DIR/omp-whisper.sock. Request: one line with an audio file path.
Reply: one JSON line {"text": ..., "device": ...} or {"error": ...}. Nothing leaves the rig.
"""
import json
import os
import socket
import subprocess

import numpy as np
import transcribe_cpp
from huggingface_hub import hf_hub_download

MODEL = ("handy-computer/cohere-transcribe-2.0-gguf", "cohere-transcribe-2.0-Q4_K_M.gguf")
try:  # no network call once the model is cached
    weights = hf_hub_download(*MODEL, local_files_only=True)
except Exception:
    weights = hf_hub_download(*MODEL)


def load(backend):
    model = transcribe_cpp.Model(weights, backend=backend)
    session = model.session()
    # Warm up short and long audio: the first run of each size compiles GPU shaders (up to 20 s).
    if backend == "vulkan":
        noise = np.random.default_rng(0).normal(0, 0.05, 16000 * 40).astype(np.float32)
        for seconds in (5, 20, 40):
            session.run(noise[: 16000 * seconds], language="en")
    return model, session


try:
    model, session = load("vulkan")
    device = "vulkan"
except Exception:  # no GPU or no free VRAM
    model, session = load("cpu")
    device = "cpu"

path = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "omp-whisper.sock")
if os.path.exists(path):
    os.unlink(path)
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(path)
os.chmod(path, 0o600)
srv.listen(4)
print(f"ready device={device} socket={path}", flush=True)

while True:
    conn, _ = srv.accept()
    with conn:
        try:
            audio_path = conn.makefile().readline().strip()
            pcm = subprocess.run(["ffmpeg", "-loglevel", "error", "-i", audio_path, "-f", "s16le", "-ac", "1", "-ar", "16000", "-"],
                                 check=True, capture_output=True, timeout=60).stdout
            audio = np.frombuffer(pcm, np.int16).astype(np.float32) / 32768
            # "clean" drops "um" and repeated words. Silence and noise give "".
            text = session.run(audio, language="en", transcript_style="clean").text
            reply = {"text": text.strip(), "device": device}
        except Exception as e:  # report the class only
            reply = {"error": type(e).__name__}
        conn.sendall((json.dumps(reply) + "\n").encode())
