"""Stage 6-7: fit each spoken line into the original speaker's time slot and build the final audio and video.
Every line is anchored to its own original start time, so nothing can drift over a long video."""
import re
import subprocess
from pathlib import Path

import numpy as np
import soundfile as sf

from .common import FF, duration, log, progress, run

SR = 48000
TRIM = ("silenceremove=start_periods=1:start_threshold=-42dB:start_silence=0.03,areverse,"
        "silenceremove=start_periods=1:start_threshold=-42dB:start_silence=0.05,areverse")
MIN_TEMPO, MAX_TEMPO = 0.90, 1.15        # rule: never faster than 1.15x


# Clear-voice filter: less boom, more presence, gentle compressor, soft 's'.
# Loudness is matched to the original line later in build_track, so no loudnorm here.
CLEAR = ("highpass=f=90,equalizer=f=220:t=q:w=1:g=-5,equalizer=f=3200:t=q:w=1.2:g=5,highshelf=f=7500:g=3,"
         "acompressor=threshold=-20dB:ratio=3:attack=5:release=80:makeup=2,deesser")


def trimmed(src, dst, clear=False):
    af = TRIM + "," + (CLEAR if clear else "highpass=f=60")
    run([FF, "-y", "-v", "error", "-i", src, "-af", af, "-ar", str(SR), "-ac", "1", dst])
    return duration(dst)


def stretch(src, dst, tempo):
    if abs(tempo - 1) < 0.01:
        run([FF, "-y", "-v", "error", "-i", src, "-ar", str(SR), "-ac", "1", dst])
    else:
        run([FF, "-y", "-v", "error", "-i", src, "-af", f"rubberband=tempo={tempo:.4f}:window=standard",
             "-ar", str(SR), "-ac", "1", dst])
    return duration(dst)


def room_after(sents, i, total):
    """How far a line may run past its own end without touching the next line."""
    nxt = sents[i + 1]["s"] if i + 1 < len(sents) else total
    return max(0.0, nxt - sents[i]["e"] - 0.08)


def plan_tempo(natural, slot, room):
    """Tempo that makes the line fill its slot. Returns (tempo, ok). ok=False means re-word the line."""
    t = natural / slot
    if MIN_TEMPO <= t <= MAX_TEMPO:
        return t, True
    if t < MIN_TEMPO:
        gap = slot - natural / MIN_TEMPO                 # silence left before the speaker really stops
        return MIN_TEMPO, gap <= 0.30 or slot < 1.3      # more than that: ask for fuller wording
    # too long even at 1.15x: may it borrow some of the pause after it?
    if natural / MAX_TEMPO <= slot + min(room, 0.35):
        return MAX_TEMPO, True
    return MAX_TEMPO, False


def _rms(a):
    return float(np.sqrt(np.mean(a.astype("float64") ** 2)) + 1e-9)


def _load(path, sr=SR, mono=True):
    x, r = sf.read(str(path), dtype="float32", always_2d=True)
    if r != sr:
        import torch
        import torchaudio.functional as AF
        x = AF.resample(torch.from_numpy(x.T.copy()), r, sr).numpy().T
    return x.mean(1) if mono else x


def build_track(job, sents, lines, total):
    """Place every fitted line at its start time; match each line's loudness to the original line."""
    vox = _load(job.p("vocals.wav"))
    n = int(total * SR) + SR
    track = np.zeros(n, dtype="float32")
    placed = []
    for i, (s, ln) in enumerate(zip(sents, lines)):
        a = _load(ln["fitted"])
        o = vox[int(s["s"] * SR):int(s["e"] * SR)]
        gain = np.clip(_rms(o) / _rms(a), 0.25, 4.0) if len(o) > SR * 0.2 else 1.0
        a = a * gain
        fade = min(len(a) // 4, int(0.012 * SR))
        if fade:
            a[:fade] *= np.linspace(0, 1, fade)
            a[-fade:] *= np.linspace(1, 0, fade)
        st = int(round(s["s"] * SR))
        nxt = int(round(sents[i + 1]["s"] * SR)) if i + 1 < len(sents) else n
        a = a[:max(0, min(len(a), nxt - st, n - st))]      # never spill over the next line
        track[st:st + len(a)] += a
        placed.append({"id": i, "start": round(st / SR, 3), "end": round((st + len(a)) / SR, 3)})
        progress("mix", 80 * (i + 1) / len(sents))
    peak = np.abs(track).max()
    if peak > 0.98:
        track *= 0.98 / peak
    sf.write(job.p("voice_track.wav"), track[:int(total * SR)], SR)
    job.write_json("placed.json", placed)
    return placed


def louder(src, out):
    """The level of normal online video (-16 LUFS); never quieter than before, never clipping."""
    r = subprocess.run([FF, "-hide_banner", "-nostats", "-i", str(src), "-af", "ebur128=framelog=quiet", "-f", "null", "-"],
                       capture_output=True, text=True, encoding="utf-8", errors="replace")
    m = re.findall(r"I:\s+(-?[\d.]+) LUFS", r.stderr or "")
    gain = min(14.0, max(0.0, -16 - float(m[-1]))) if m and float(m[-1]) > -60 else 0.0
    run([FF, "-y", "-v", "error", "-i", str(src), "-af", f"volume={gain:.2f}dB,alimiter=limit=0.84:level=disabled",
         "-ar", "48000", "-c:a", "pcm_s16le", str(out)])


def _phone_ready(video):
    """(is already H.264 4:2:0, bitrate for a new encode)"""
    r = subprocess.run([FF, "-hide_banner", "-i", str(video)], capture_output=True, text=True, encoding="utf-8", errors="replace")
    ln = next((x for x in r.stderr.splitlines() if "Video:" in x), "")
    wh = re.search(r"(\d{2,5})x(\d{2,5})", ln)
    fps = re.search(r"([\d.]+) fps", ln)
    w, h = (int(wh[1]), int(wh[2])) if wh else (1920, 1080)
    src = Path(video).stat().st_size * 8 / max(1, duration(video))
    # enough for the size, but not many times bigger than the original file
    rate = min(60e6, max(1.5e6, min(max(4e6, w * h * min(60, float(fps[1]) if fps else 30) * 0.15), src * 2.2)))
    return bool(re.search(r"Video: h264.*yuvj?420p[,(]", ln)), f"{int(rate / 1000)}k"


def _mix(job):
    run([FF, "-y", "-v", "error", "-i", job.p("background.wav"), "-i", job.p("voice_track.wav"),
         "-filter_complex", "[0:a]aresample=48000,aformat=channel_layouts=stereo[b];"
         "[1:a]aformat=channel_layouts=stereo[v];[b][v]amix=inputs=2:normalize=0:duration=first,"
         "anull[m]", "-map", "[m]", "-ar", "48000", "-c:a", "pcm_f32le", job.p("dub_mix_raw.wav")])
    louder(job.p("dub_mix_raw.wav"), job.p("dub_mix.wav"))
    progress("mix", 90)


def mix_audio(job, out_audio):
    """Audio-only input (podcast, voice note, song): dubbed voice + original background as .m4a."""
    _mix(job)
    run([FF, "-y", "-v", "error", "-i", job.p("dub_mix.wav"), "-c:a", "aac", "-b:a", "192k", out_audio])
    progress("mix", 100)


def mix_and_mux(job, video, out_video, total, keep_original=False):
    _mix(job)
    cmd = [FF, "-y", "-v", "error", "-i", video, "-i", job.p("dub_mix.wav"), "-map", "0:v:0", "-map", "1:a:0"]
    if keep_original:
        cmd += ["-map", "0:a:0"]
    cmd += ["-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-t", f"{total:.3f}"]
    if keep_original:
        cmd += ["-metadata:s:a:0", "title=Dub", "-metadata:s:a:1", "title=Original", "-disposition:a:1", "0"]
    tail = ["-movflags", "+faststart", out_video]
    ok, rate = _phone_ready(video)
    k = cmd.index("-c:v")
    tries = [["-c:v", "copy"]] if ok else []
    if not ok:
        log("making the video an H.264 MP4 so it plays on phones")
    for enc in (["h264_nvenc", "-preset", "p5"], ["h264_qsv"], ["h264_amf"], ["h264_mf"], ["libopenh264"]):
        tries.append(["-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p", "-c:v", *enc, "-b:v", rate])
    tries.append(["-c:v", "copy"])
    for n, vc in enumerate(tries):
        try:
            run(cmd[:k] + vc + cmd[k + 2:] + tail)
            break
        except RuntimeError:
            if n == len(tries) - 1:
                raise
    progress("mix", 100)


def srt(lines, sents, path, key="text"):
    def ts(t):
        h, r = divmod(t, 3600)
        m, s = divmod(r, 60)
        return f"{int(h):02d}:{int(m):02d}:{int(s):02d},{int(round((s - int(s)) * 1000)):03d}"
    with open(path, "w", encoding="utf-8") as f:
        for n, (s, ln) in enumerate(zip(sents, lines), 1):
            f.write(f"{n}\n{ts(s['s'])} --> {ts(s['e'])}\n{ln[key]}\n\n")
