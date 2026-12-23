"""Whisper checks: (a) every generated clip says the right words, (b) the final dub starts/stops on time."""
import re
import unicodedata

import numpy as np

from .common import FF, free_gpu, load16, progress, run
from .hw import profile


def norm(t):
    t = unicodedata.normalize("NFKC", t or "").lower()
    t = re.sub(r"[\W_]+", " ", t, flags=re.UNICODE)
    return re.sub(r"\s+", " ", t).strip()


def cer(ref, hyp):
    a, b = norm(ref).replace(" ", ""), norm(hyp).replace(" ", "")
    if not a:
        return 0.0 if not b else 1.0
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1] / len(a)


class Checker:
    def __init__(self):
        from faster_whisper import WhisperModel
        model, dev, ctype = profile()["check"]
        self.m = WhisperModel(model, device=dev, compute_type=ctype, cpu_threads=profile()["threads"])

    def text(self, wav, lang):
        segs, _ = self.m.transcribe(load16(wav), language=lang, beam_size=3, vad_filter=False,
                                    condition_on_previous_text=False)
        return " ".join(s.text for s in segs).strip()

    def words(self, wav, lang):
        segs, _ = self.m.transcribe(load16(wav), language=lang, beam_size=5, word_timestamps=True, vad_filter=True,
                                    vad_parameters={"min_silence_duration_ms": 250},
                                    condition_on_previous_text=False)
        out = []
        for s in segs:
            for w in s.words or []:
                if w.word.strip():
                    out.append({"w": w.word, "s": float(w.start), "e": float(w.end)})
        return out

    def close(self):
        del self.m
        free_gpu()


def _edges_db(path):
    """10 ms loudness curve (dB) of a wav file."""
    a = load16(path)
    h = 160
    n = len(a) // h
    return 20 * np.log10(np.sqrt((a[:n * h].reshape(n, h) ** 2).mean(1) + 1e-12))


def verify(job, sents, lines, wlang, checker, start_tol=0.20, end_tol=0.30):
    """Measure where each dubbed line really starts/stops on the finished voice track.
    The voice track holds only the new voice, so its loudness shows the true edges (Whisper word times
    drift by 0.2-0.8 s on non-English speech, so they are only used to show what was heard)."""
    db = _edges_db(job.p("voice_track.wav"))
    loud = db[db > -90]
    thr = (np.percentile(loud, 95) - 30) if len(loud) else -50
    progress("verify", 30)
    try:
        words = checker.words(job.p("voice_track.wav"), wlang)
    except Exception:
        words = []
    progress("verify", 70)
    rows = []
    for i, s in enumerate(sents):
        lo = (sents[i - 1]["e"] + s["s"]) / 2 if i else max(0.0, s["s"] - 1.0)
        hi = (s["e"] + sents[i + 1]["s"]) / 2 if i + 1 < len(sents) else s["e"] + 1.0
        seg = db[int(lo * 100):int(hi * 100)]
        on = np.where(seg > thr)[0]
        if not len(on):
            rows.append({"id": i, "orig_start": s["s"], "orig_end": s["e"], "found": False})
            continue
        st, en = float(lo + on[0] / 100), float(lo + (on[-1] + 1) / 100)
        ds, de = st - s["s"], en - s["e"]
        heard = "".join(w["w"] for w in words if lo <= (w["s"] + w["e"]) / 2 < hi).strip()
        rows.append({"id": i, "orig_start": s["s"], "orig_end": s["e"], "found": True,
                     "dub_start": round(st, 3), "dub_end": round(en, 3),
                     "start_diff_ms": round(ds * 1000), "end_diff_ms": round(de * 1000),
                     "heard": heard,
                     "ok": bool(abs(ds) <= start_tol and abs(de) <= end_tol)})
    found = [r for r in rows if r["found"]]
    sd = np.array([r["start_diff_ms"] for r in found]) if found else np.zeros(1)
    ed = np.array([r["end_diff_ms"] for r in found]) if found else np.zeros(1)
    t = np.array([r["orig_start"] for r in found]) if found else np.zeros(1)
    drift = float(np.polyfit(t / 60.0, sd, 1)[0]) if len(found) > 3 else 0.0     # ms per minute
    summary = {"lines": len(rows), "heard": len(found),
               "on_time": sum(1 for r in found if r["ok"]),
               "start_median_ms": int(np.median(np.abs(sd))), "start_p95_ms": int(np.percentile(np.abs(sd), 95)),
               "end_median_ms": int(np.median(np.abs(ed))), "end_p95_ms": int(np.percentile(np.abs(ed), 95)),
               "drift_ms_per_min": round(drift, 1),
               "start_tolerance_ms": int(start_tol * 1000), "end_tolerance_ms": int(end_tol * 1000)}
    job.write_json("timing_report.json", {"summary": summary, "lines": rows})
    progress("verify", 100)
    return summary, rows
