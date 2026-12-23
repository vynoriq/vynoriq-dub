"""Pick models and devices that fit THIS PC: big NVIDIA card, small NVIDIA card, or no usable GPU (AMD, Intel,
old card, laptop) -> CPU. Same answer in setup (what to download) and in every job (what to load).
Testing overrides: VDUB_FORCE_CPU=1, VDUB_MAX_VRAM_GB=<n>."""
import os
from functools import lru_cache


@lru_cache(maxsize=1)
def profile():
    vram, name = 0.0, ""
    if os.environ.get("VDUB_FORCE_CPU") != "1":
        try:
            import torch
            if torch.cuda.is_available():
                p = torch.cuda.get_device_properties(0)
                vram, name = p.total_memory / 2**30, p.name
                torch.zeros(1).cuda()                     # driver too old for this build -> raises -> CPU
        except Exception:
            vram, name = 0.0, ""
    cap = os.environ.get("VDUB_MAX_VRAM_GB")
    if cap and vram:
        vram = min(vram, float(cap))
    threads = max(2, (os.cpu_count() or 4) - 1)
    if vram >= 10:
        tier = "gpu_big"
    elif vram >= 6:
        tier = "gpu_mid"
    elif vram >= 3.5:
        tier = "gpu_small"
    else:
        tier = "cpu"
    P = {
        # listening model, its device and precision
        "gpu_big":   dict(listen=("large-v3", "cuda", "float16"), check=("large-v3-turbo", "cuda", "float16"),
                          demucs=("htdemucs_ft", "cuda"), ecapa="cuda:0", vox="cuda"),
        "gpu_mid":   dict(listen=("large-v3", "cuda", "int8_float16"), check=("large-v3-turbo", "cuda", "int8_float16"),
                          demucs=("htdemucs_ft", "cuda"), ecapa="cuda:0", vox="cuda"),
        "gpu_small": dict(listen=("large-v3-turbo", "cuda", "int8_float16"), check=("small", "cpu", "int8"),
                          demucs=("htdemucs", "cuda"), ecapa="cuda:0", vox="cpu"),
        "cpu":       dict(listen=("medium", "cpu", "int8"), check=("small", "cpu", "int8"),
                          demucs=("htdemucs", "cpu"), ecapa="cpu", vox="cpu"),
    }[tier]
    P.update(tier=tier, vram=round(vram, 1), gpu=name, threads=threads,
             local_voice_ok=tier in ("gpu_big", "gpu_mid"))   # VoxCPM2 on CPU works but is very slow
    try:
        import torch
        torch.set_num_threads(threads)
    except Exception:
        pass
    return P


def describe():
    p = profile()
    if p["tier"] == "cpu":
        return "No usable NVIDIA graphics card - running on the processor (slower, smaller models)."
    return f"{p['gpu']} ({p['vram']} GB) - {p['tier'].replace('_', ' ')} settings"
