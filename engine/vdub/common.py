"""Shared helpers: ffmpeg, progress lines for the app, job state."""
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")


def _find(name):
    env = os.environ.get("VDUB_" + name.upper())
    if env and Path(env).is_file():
        return env
    here = Path(__file__).resolve().parents[2] / "bin" / (name + ".exe")
    if here.is_file():
        return str(here)
    return shutil.which(name) or name


FF = _find("ffmpeg")
FP = _find("ffprobe")


def run(cmd):
    r = subprocess.run([str(c) for c in cmd], capture_output=True, text=True, encoding="utf-8", errors="replace")
    if r.returncode:
        raise RuntimeError(f"{Path(str(cmd[0])).name} failed: {r.stderr.strip()[-600:]}")
    return r


def duration(path):
    r = run([FP, "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path])
    return float(r.stdout.strip() or 0)


def has_audio(path):
    r = run([FP, "-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", path])
    return bool(r.stdout.strip())


def emit(kind, **data):
    """One JSON line per event; the desktop app reads these from stdout."""
    data["event"] = kind
    print(json.dumps(data, ensure_ascii=False), flush=True)


def progress(stage, pct, msg=""):
    emit("progress", stage=stage, pct=round(float(pct), 1), msg=msg)


def log(msg):
    emit("log", msg=str(msg))


class Job:
    """A job folder keeps every stage's output, so a stopped job resumes where it stopped."""

    def __init__(self, folder):
        self.dir = Path(folder)
        self.dir.mkdir(parents=True, exist_ok=True)
        self.models_dir = self.dir / "models"
        self.state_path = self.dir / "job.json"
        self.state = json.loads(self.state_path.read_text(encoding="utf-8")) if self.state_path.is_file() else {}

    def p(self, name):
        return self.dir / name

    def save(self):
        tmp = self.state_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.state, ensure_ascii=False, indent=1), encoding="utf-8")
        os.replace(tmp, self.state_path)

    def load_json(self, name, default=None):
        f = self.p(name)
        return json.loads(f.read_text(encoding="utf-8")) if f.is_file() else default

    def write_json(self, name, data):
        f = self.p(name)
        tmp = f.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
        os.replace(tmp, f)


def gpu_ok(min_free_gb=1.5):
    try:
        import torch
        return torch.cuda.is_available() and torch.cuda.mem_get_info()[0] > min_free_gb * 1e9
    except Exception:
        return False


def free_gpu():
    import gc
    gc.collect()
    try:
        import torch
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


def load16(path):
    """Any audio file -> 16 kHz mono float32 numpy array (what Whisper wants), decoded by our own ffmpeg."""
    import numpy as np
    r = subprocess.run([FF, "-v", "error", "-i", str(path), "-ac", "1", "-ar", "16000", "-f", "f32le", "-"],
                       capture_output=True)
    if r.returncode:
        raise RuntimeError("ffmpeg could not read " + Path(str(path)).name)
    return np.frombuffer(r.stdout, dtype=np.float32).copy()


def pitch_hz(a, sr):
    """Median voice pitch (Hz) of a mono float array - simple autocorrelation, 70-400 Hz. 0 if no voice."""
    import numpy as np
    a = np.asarray(a, dtype="float32")
    if sr != 16000:
        idx = np.arange(0, len(a), sr / 16000.0).astype(int)
        a, sr = a[idx[idx < len(a)]], 16000
    n, hop = 640, 320                       # 40 ms frames
    lo, hi = sr // 400, sr // 70
    f0 = []
    loud = np.sqrt(np.mean(a ** 2)) + 1e-9
    for k in range(0, len(a) - n, hop):
        f = a[k:k + n] - a[k:k + n].mean()
        if np.sqrt(np.mean(f ** 2)) < 0.5 * loud:
            continue
        c = np.correlate(f, f, "full")[n - 1:]
        if c[0] <= 0:
            continue
        c = c / c[0]
        lag = lo + int(np.argmax(c[lo:hi]))
        if c[lag] > 0.5:
            f0.append(sr / lag)
    return float(np.median(f0)) if len(f0) >= 5 else 0.0


def gender_of(f0):
    return "female" if f0 >= 180 else "male"     # men ~85-170 Hz, women ~180-255 Hz
