"""Stage 1-3: pull the audio out, split voice from background (Demucs), find every sentence with exact times
(faster-whisper word timestamps), and tell speakers apart (ECAPA voice prints + clustering)."""
import re

import numpy as np
import soundfile as sf

from .common import FF, free_gpu, has_audio, load16, log, progress, run
from .hw import profile

SENT_END = re.compile(r"[.!?。！？؟।]+[\"')\]]*$")


def extract(job, video):
    if not has_audio(video):
        raise RuntimeError("This video has no sound track.")
    if not job.p("src44.wav").is_file():
        run([FF, "-y", "-v", "error", "-i", video, "-vn", "-ac", "2", "-ar", "44100", job.p("src44.wav")])
    progress("extract", 100)


def separate(job):
    if job.p("vocals.wav").is_file() and job.p("background.wav").is_file():
        progress("separate", 100)
        return
    import torch
    from demucs.apply import apply_model
    from demucs.pretrained import get_model
    x, sr = sf.read(job.p("src44.wav"), dtype="float32", always_2d=True)
    name, dev = profile()["demucs"]
    m = get_model(name)
    m.eval()
    log(f"separating voice and background on {dev}")
    t = torch.from_numpy(x.T.copy())
    ref = t.mean(0)
    mu, sd = ref.mean(), ref.std() + 1e-8
    # long videos: work in 60 s blocks with 2 s overlap so memory stays flat and the bar moves
    block, ov = 60 * sr, 2 * sr
    n = t.shape[1]
    out = torch.zeros(len(m.sources), 2, n)
    weight = torch.zeros(n)
    starts = list(range(0, max(1, n - ov), block - ov)) or [0]
    for k, s in enumerate(starts):
        e = min(n, s + block)
        with torch.no_grad():
            y = apply_model(m, ((t[:, s:e] - mu) / sd)[None], device=dev, shifts=1, split=True, overlap=0.25,
                            progress=False)[0] * sd + mu
        w = torch.ones(e - s)
        if s > 0:
            w[:ov] = torch.linspace(0, 1, ov)
        if e < n:
            w[-ov:] = torch.minimum(w[-ov:], torch.linspace(1, 0, ov))
        out[:, :, s:e] += y * w
        weight[s:e] += w
        progress("separate", 100 * (k + 1) / len(starts))
        if e >= n:
            break
    out /= weight.clamp(min=1e-6)
    i = m.sources.index("vocals")
    sf.write(job.p("vocals.wav"), out[i].numpy().T, sr)
    sf.write(job.p("background.wav"), (out.sum(0) - out[i]).numpy().T, sr)
    del m, out, t
    free_gpu()


def _sentences(words, max_len=11.0, gap_split=0.55):
    """Words -> sentences. Split on sentence punctuation, on a real pause, or when a line gets too long."""
    out, cur = [], []
    for i, w in enumerate(words):
        cur.append(w)
        nxt = words[i + 1] if i + 1 < len(words) else None
        dur = cur[-1]["e"] - cur[0]["s"]
        end_punct = bool(SENT_END.search(w["w"].strip()))
        gap = (nxt["s"] - w["e"]) if nxt else 99
        comma = w["w"].strip().endswith((",", "،", ";", ":"))
        if (nxt is None or gap >= gap_split or (end_punct and dur > 0.6) or (dur > max_len and (comma or gap > 0.2))
                or dur > max_len + 4):
            text = "".join(x["w"] for x in cur).strip()
            if text:
                out.append({"s": round(cur[0]["s"], 3), "e": round(cur[-1]["e"], 3), "text": text,
                            "words": [{"w": x["w"], "s": x["s"], "e": x["e"]} for x in cur]})
            cur = []
    return out


def transcribe(job, src_lang=None):
    have = job.load_json("sentences.json")
    if have is not None:
        progress("transcribe", 100)
        return have
    from faster_whisper import WhisperModel
    model_name, dev, ctype = profile()["listen"]
    model = WhisperModel(model_name, device=dev, compute_type=ctype, cpu_threads=profile()["threads"])
    # 16 kHz mono of the separated voice: music does not confuse the timing
    run([FF, "-y", "-v", "error", "-i", job.p("vocals.wav"), "-ac", "1", "-ar", "16000", job.p("vocals16.wav")])
    total = sf.info(job.p("vocals16.wav")).duration
    segs, info = model.transcribe(load16(job.p("vocals16.wav")), language=src_lang or None, word_timestamps=True,
                                  vad_filter=True, vad_parameters={"min_silence_duration_ms": 300},
                                  beam_size=5, condition_on_previous_text=False)
    words = []
    for seg in segs:
        for w in seg.words or []:
            if w.word.strip():
                words.append({"w": w.word, "s": float(w.start), "e": float(w.end)})
        progress("transcribe", min(99, 100 * seg.end / max(total, 1)))
    sents = _sentences(words)
    job.state["source_language"] = info.language
    job.save()
    job.write_json("sentences.json", sents)
    log(f"heard {len(sents)} sentences in '{info.language}'")
    del model
    free_gpu()
    progress("transcribe", 100)
    return sents


def diarize(job, sents, n_speakers=0):
    """Give each sentence a speaker id. n_speakers=0 means find out how many."""
    if all("spk" in s for s in sents) and sents:
        return sents
    if len(sents) < 2:
        for s in sents:
            s["spk"] = 0
        job.write_json("sentences.json", sents)
        return sents
    import torch
    from speechbrain.inference.speaker import EncoderClassifier
    from speechbrain.utils.fetching import LocalStrategy
    dev = profile()["ecapa"]
    enc = EncoderClassifier.from_hparams(source="speechbrain/spkrec-ecapa-voxceleb",
                                         savedir=str(job.models_dir / "ecapa"), run_opts={"device": dev},
                                         local_strategy=LocalStrategy.COPY)
    x, sr = sf.read(job.p("vocals16.wav"), dtype="float32")
    embs, ok = [], []
    for i, s in enumerate(sents):
        a = x[int(s["s"] * sr):int(s["e"] * sr)]
        if len(a) < sr * 0.8:
            embs.append(None)
            continue
        with torch.no_grad():
            e = enc.encode_batch(torch.from_numpy(a)[None].to(dev)).squeeze().cpu().numpy()
        embs.append(e / (np.linalg.norm(e) + 1e-9))
        ok.append(i)
        progress("speakers", 100 * (i + 1) / len(sents))
    labels = np.zeros(len(sents), dtype=int)
    if len(ok) >= 2:
        from sklearn.cluster import AgglomerativeClustering
        E = np.stack([embs[i] for i in ok])
        if n_speakers and n_speakers > 0:
            cl = AgglomerativeClustering(n_clusters=min(n_speakers, len(ok)), metric="cosine", linkage="average")
        else:
            cl = AgglomerativeClustering(n_clusters=None, distance_threshold=0.62, metric="cosine", linkage="average")
        lab = cl.fit_predict(E)
        # order speakers by who talks first; fold tiny clusters (< 3 % of talk time) into the nearest big one
        talk = {}
        for i, l in zip(ok, lab):
            talk[l] = talk.get(l, 0) + sents[i]["e"] - sents[i]["s"]
        tot = sum(talk.values())
        cent = {l: np.mean([embs[i] for i, ll in zip(ok, lab) if ll == l], axis=0) for l in talk}
        big = [l for l in talk if talk[l] >= 0.03 * tot] or list(talk)
        remap = {}
        for l in talk:
            remap[l] = l if l in big else max(big, key=lambda b: float(np.dot(cent[l], cent[b])))
        lab = [remap[l] for l in lab]
        order = []
        for l in lab:
            if l not in order:
                order.append(l)
        for i, l in zip(ok, lab):
            labels[i] = order.index(l)
        # short lines: same speaker as the nearest line in time
        for i, e in enumerate(embs):
            if e is None:
                near = min(ok, key=lambda j: abs(sents[j]["s"] - sents[i]["s"]))
                labels[i] = labels[near]
    for s, l in zip(sents, labels):
        s["spk"] = int(l)
    job.write_json("sentences.json", sents)
    log(f"found {len(set(labels.tolist()))} speaker(s)")
    del enc
    free_gpu()
    progress("speakers", 100)
    return sents


def speaker_refs(job, sents, min_len=4.0, max_len=12.0):
    """Cut a clean reference clip per speaker (longest lines joined, up to ~12 s) for voice cloning."""
    x, sr = sf.read(job.p("vocals.wav"), dtype="float32", always_2d=True)
    x = x.mean(1)
    refs = {}
    for spk in sorted({s["spk"] for s in sents}):
        mine = sorted([s for s in sents if s["spk"] == spk], key=lambda s: s["e"] - s["s"], reverse=True)
        parts, got, texts = [], 0.0, []
        for s in mine:
            if got >= min_len and got + (s["e"] - s["s"]) > max_len:
                continue
            a = x[int(max(0, s["s"] - 0.05) * sr):int((s["e"] + 0.1) * sr)]
            parts += [a, np.zeros(int(0.25 * sr), dtype="float32")]
            texts.append(s["text"])
            got += s["e"] - s["s"]
            if got >= max_len:
                break
        if not parts:
            continue
        a = np.concatenate(parts)
        a = a / (np.abs(a).max() + 1e-6) * 0.9
        f = job.p(f"ref_spk{spk}.wav")
        sf.write(f, a, sr)
        refs[spk] = {"wav": str(f), "text": " ".join(texts), "seconds": round(got, 1)}
    return refs


def speaker_voices(job, sents):
    """Speaker id -> {'f0', 'gender'} from the original vocals, so ready voices match man/woman."""
    from .common import gender_of, pitch_hz
    x, sr = sf.read(job.p("vocals.wav"), dtype="float32", always_2d=True)
    x = x.mean(1)
    out = {}
    for spk in sorted({s["spk"] for s in sents}):
        mine = sorted([s for s in sents if s["spk"] == spk], key=lambda s: s["e"] - s["s"], reverse=True)[:6]
        a = np.concatenate([x[int(s["s"] * sr):int(s["e"] * sr)] for s in mine]) if mine else np.zeros(1)
        f0 = pitch_hz(a, sr)
        out[spk] = {"f0": round(f0, 1), "gender": gender_of(f0) if f0 else "male"}
    return out
