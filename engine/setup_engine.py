"""First-run model download + GPU check. Run by the app after the Python packages are installed:
    python -I setup_engine.py <engine_home>
Writes <engine_home>/ready.json when everything is in place."""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from vdub.common import emit  # noqa: E402

from vdub.hw import profile  # noqa: E402

home = sys.argv[1]
mode = sys.argv[2] if len(sys.argv) > 2 else "no-voice"     # no-voice (first install) | voice-only (later, on request)
with_voice = mode in ("with-voice", "voice-only")
os.makedirs(os.path.join(home, "models"), exist_ok=True)
P = profile()               # the same choice every job makes, so only the models this PC will use are downloaded
steps = [(f"Whisper {P['listen'][0]} (listening)", "whisper", P["listen"][0]),
         (f"Whisper {P['check'][0]} (checking)", "whisper", P["check"][0]),
         ("Voice separation (Demucs)", "demucs", P["demucs"][0]),
         ("Speaker prints (ECAPA)", "hf", "speechbrain/spkrec-ecapa-voxceleb")]
if mode == "voice-only":                 # the Local voice is downloaded later, only when the user asks for it
    steps = []
if with_voice:
    steps.append(("Local voice (VoxCPM2)", "hf", "openbmb/VoxCPM2"))
for n, (label, kind, name) in enumerate(steps):
    emit("progress", stage="models", pct=100 * n / len(steps), msg=label)
    if kind == "whisper":
        from faster_whisper.utils import download_model
        download_model(name)
    elif kind == "demucs":
        from demucs.pretrained import get_model
        get_model(name)
    else:
        from huggingface_hub import snapshot_download
        snapshot_download(name)
emit("progress", stage="models", pct=99, msg="Checking the graphics card")
import torch  # noqa: E402

gpu, vram = "", 0
if torch.cuda.is_available():
    gpu = torch.cuda.get_device_name(0)
    vram = round(torch.cuda.get_device_properties(0).total_memory / 2**30, 1)
    torch.zeros(1).cuda()                  # fails here if the driver is too old for this PyTorch
rp = os.path.join(home, "ready.json")
old = {}
try:                                       # a repair install keeps a Local voice downloaded earlier
    with open(rp, encoding="utf-8") as f:
        old = json.load(f)
except Exception:
    old = {}
with open(rp, "w", encoding="utf-8") as f:
    json.dump({**old, "gpu": gpu, "vram": vram, "torch": torch.__version__, "tier": P["tier"],
               "localVoice": with_voice or bool(old.get("localVoice"))}, f)
emit("progress", stage="models", pct=100, msg="Ready")
