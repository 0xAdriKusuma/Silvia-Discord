import asyncio
import contextlib
import io
import logging
import os
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional

import numpy as np
import soundfile as sf
import torch
import uvicorn
from fastapi import FastAPI, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field

from chatterbox.tts_turbo import ChatterboxTurboTTS

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("tts-server")

BASE_DIR = Path(__file__).resolve().parent
REF_WAV_PATH = Path(os.getenv("REF_WAV_PATH", BASE_DIR / "voices" / "ref.wav"))
DEVICE = "cuda" if torch.cuda.is_available() else "cpu"
WARMUP_TEXT = "Hey, I'm ready to talk."


def _resolve_autocast_dtype() -> Optional[torch.dtype]:
    raw = os.getenv("TTS_AUTOCAST_DTYPE", "bf16").strip().lower()
    if raw in ("none", "fp32", "float32", "off", "0", "false"):
        return None
    if not torch.cuda.is_available():
        return None
    if raw in ("bf16", "bfloat16"):
        return torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
    if raw in ("fp16", "float16", "half"):
        return torch.float16
    logger.warning("Unknown TTS_AUTOCAST_DTYPE=%r; disabling autocast.", raw)
    return None


AUTOCAST_DTYPE: Optional[torch.dtype] = _resolve_autocast_dtype()

model: Optional[ChatterboxTurboTTS] = None
gpu_lock = asyncio.Lock()
model_ready = False
startup_error: Optional[str] = None


class TTSRequest(BaseModel):
    text: str = Field(..., min_length=1, max_length=1000)


def _vram_stats_mb() -> dict:
    if not torch.cuda.is_available():
        return {"cuda_available": False}
    props = torch.cuda.get_device_properties(0)
    return {
        "cuda_available": True,
        "device_name": props.name,
        "allocated_mb": round(torch.cuda.memory_allocated(0) / (1024**2), 1),
        "reserved_mb": round(torch.cuda.memory_reserved(0) / (1024**2), 1),
        "peak_allocated_mb": round(torch.cuda.max_memory_allocated(0) / (1024**2), 1),
        "total_mb": round(props.total_memory / (1024**2), 1),
    }


def _synthesize_wav(text: str, *, log_label: str = "TTS") -> tuple[bytes, dict]:
    if model is None:
        raise RuntimeError("TTS model is not loaded.")

    if torch.cuda.is_available():
        torch.cuda.synchronize()
        torch.cuda.reset_peak_memory_stats(0)

    t0 = time.perf_counter()
    amp_ctx = (
        torch.autocast(device_type="cuda", dtype=AUTOCAST_DTYPE)
        if AUTOCAST_DTYPE is not None and DEVICE == "cuda"
        else contextlib.nullcontext()
    )
    with torch.inference_mode(), amp_ctx:
        wav = model.generate(text)
    if torch.cuda.is_available():
        torch.cuda.synchronize()
    synth_sec = time.perf_counter() - t0

    audio = wav.squeeze(0).detach().cpu().numpy()
    if audio.ndim != 1:
        audio = np.reshape(audio, (-1,))
    audio = np.clip(audio, -1.0, 1.0)

    sample_rate = int(model.sr)
    duration_sec = len(audio) / sample_rate if sample_rate > 0 else 0.0
    rtf = synth_sec / duration_sec if duration_sec > 0 else float("inf")

    buf = io.BytesIO()
    sf.write(buf, audio, sample_rate, format="WAV", subtype="PCM_16")
    wav_bytes = buf.getvalue()

    peak_vram_mb = (
        round(torch.cuda.max_memory_allocated(0) / (1024**2), 1)
        if torch.cuda.is_available()
        else None
    )

    metrics = {
        "synth_sec": round(synth_sec, 3),
        "duration_sec": round(duration_sec, 3),
        "rtf": round(rtf, 3),
        "peak_vram_mb": peak_vram_mb,
        "sample_rate": sample_rate,
    }
    logger.info(
        "%s | chars=%d | synth=%.3fs | audio=%.3fs | RTF=%.3f | peak_vram=%s MiB",
        log_label,
        len(text),
        synth_sec,
        duration_sec,
        rtf,
        peak_vram_mb if peak_vram_mb is not None else "n/a",
    )
    return wav_bytes, metrics


def _load_and_warmup() -> None:
    global model, model_ready, startup_error

    if DEVICE != "cuda":
        raise RuntimeError(
            "CUDA is not available. Check PyTorch CUDA installation and NVIDIA drivers."
        )

    if not REF_WAV_PATH.is_file():
        raise FileNotFoundError(
            f"Reference voice file not found at {REF_WAV_PATH}. "
            "Place a clean reference clip (> 5 seconds) there before starting the server."
        )

    info = sf.info(str(REF_WAV_PATH))
    if info.duration <= 5.0:
        raise ValueError(
            f"Reference voice {REF_WAV_PATH} is only {info.duration:.2f}s. "
            "ChatterboxTurboTTS.prepare_conditionals requires > 5.0 seconds."
        )

    torch.backends.cuda.matmul.allow_tf32 = True
    torch.backends.cudnn.allow_tf32 = True
    torch.backends.cudnn.benchmark = True

    logger.info(
        "Loading ChatterboxTurboTTS on %s (autocast=%s, tf32=True) ...",
        DEVICE,
        str(AUTOCAST_DTYPE).replace("torch.", "") if AUTOCAST_DTYPE else "none",
    )
    t_load = time.perf_counter()
    loaded = ChatterboxTurboTTS.from_pretrained(device=DEVICE)
    logger.info("Model loaded in %.2fs (sr=%d)", time.perf_counter() - t_load, loaded.sr)

    logger.info("Preparing voice conditionals from %s (%.2fs) ...", REF_WAV_PATH, info.duration)
    t_cond = time.perf_counter()
    loaded.prepare_conditionals(str(REF_WAV_PATH))
    logger.info("Conditionals prepared in %.2fs", time.perf_counter() - t_cond)

    model = loaded
    _synthesize_wav(WARMUP_TEXT, log_label="WARMUP")
    model_ready = True
    startup_error = None
    logger.info("TTS server ready on http://127.0.0.1:8000 | vram=%s", _vram_stats_mb())


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global model, model_ready, startup_error
    try:
        await asyncio.to_thread(_load_and_warmup)
    except Exception as exc:
        startup_error = str(exc)
        logger.exception("Failed to initialize TTS server: %s", exc)
        raise
    yield
    model_ready = False
    model = None
    if torch.cuda.is_available():
        torch.cuda.empty_cache()


app = FastAPI(title="Silvia TTS Server", lifespan=lifespan)


@app.get("/health")
async def health():
    return {
        "status": "ok" if model_ready else "loading",
        "model_loaded": model_ready,
        "device": DEVICE,
        "autocast": str(AUTOCAST_DTYPE).replace("torch.", "") if AUTOCAST_DTYPE else "none",
        "sample_rate": int(model.sr) if model is not None else None,
        "ref_wav_exists": REF_WAV_PATH.is_file(),
        "startup_error": startup_error,
        "vram": _vram_stats_mb(),
    }


@app.post("/tts")
async def tts(req: TTSRequest):
    text = req.text.strip()
    if not text:
        raise HTTPException(status_code=400, detail="Text must not be empty.")
    if not model_ready or model is None:
        raise HTTPException(status_code=503, detail="TTS model is not ready.")

    try:
        async with gpu_lock:
            wav_bytes, _metrics = await asyncio.to_thread(_synthesize_wav, text)
    except Exception as exc:
        logger.exception("Synthesis failed: %s", exc)
        raise HTTPException(status_code=500, detail=f"Synthesis failed: {exc}") from exc

    return Response(content=wav_bytes, media_type="audio/wav")


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=8000)

