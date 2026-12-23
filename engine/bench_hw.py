"""Low-end PC test: run every heavy stage with the settings this PC tier would use, and time it.
    VDUB_FORCE_CPU=1 python bench_hw.py <clip> <job_dir>        (no graphics card: AMD / Intel / old laptop)
    VDUB_MAX_VRAM_GB=4 python bench_hw.py <clip> <job_dir>      (small NVIDIA card)
Writes <job_dir>/bench.json. Needs no Gemini key (no translation; speaks the first line in English)."""
import json
import os
import sys
import time
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from vdub import check, listen, voices  # noqa: E402
from vdub.common import Job, duration  # noqa: E402
from vdub.hw import profile  # noqa: E402

clip, jd = sys.argv[1], sys.argv[2]
job = Job(jd)
job.models_dir = Path(__file__).resolve().parent / "models"
P = profile()
res = {"tier": P["tier"], "gpu": P["gpu"], "vram": P["vram"], "threads": P["threads"], "clip_s": round(duration(clip), 1)}
t = time.time()


def lap(name):
    global t
    res[name] = round(time.time() - t, 1)
    print(name, res[name], "s", flush=True)
    t = time.time()


listen.extract(job, clip); lap("extract")
listen.separate(job); lap("separate")
sents = listen.transcribe(job, "en"); lap("transcribe")
sents = listen.diarize(job, sents); lap("diarize")
res["sentences"] = len(sents)
info = listen.speaker_voices(job, sents); lap("speaker_voices")
if os.environ.get("VDUB_BENCH_VOICE", "1") == "1":
    e = voices.VoxEngine(); lap("voice_load")
    out = job.p("bench_line0.wav")
    e.speak(sents[0]["text"], out, design=voices.READY_VOICES["male_deep"][0]); lap("voice_line0")
    res["line0_audio_s"] = round(duration(str(out)), 1)
    e.close()
    c = check.Checker(); lap("check_load")
    res["heard"] = c.text(str(out), "en"); lap("check_line0")
job.write_json("bench.json", res)
print(json.dumps(res, ensure_ascii=False))
