"""Stage 5: speak every translated line.
Engines: 'voxcpm' (local GPU, free, unlimited; clone or designed voice), 'gemini_live' (native-audio Live model,
prebuilt voices), 'gemini_tts' (TTS model, only ~10 requests a day on the free tier)."""
import asyncio
import base64
import json
import wave
from pathlib import Path

import numpy as np
import soundfile as sf

from .common import free_gpu, log, progress
from .hw import profile

# VoxCPM2 officially speaks these; Urdu is spoken through a Devanagari copy of the same Urdu words (see tts_text)
VOX_LANGS = {"ar", "zh", "nl", "en", "fr", "de", "hi", "id", "it", "ja", "ko", "ms", "pl", "pt", "ru", "es", "sw",
             "th", "tr", "vi", "ur"}

READY_VOICES = {   # ready-made voices: VoxCPM voice design text  /  Gemini prebuilt voice
    "male_calm": ("An adult man, calm warm clear voice, natural conversational pace", "Charon"),
    "male_bright": ("A young man, bright energetic friendly voice", "Puck"),
    # Confident, clear narrator - the first man in every video gets this one
    "male_deep": ("A man, confident documentary narrator, clear strong voice with presence, crisp consonants, "
                  "studio recording, no echo, engaging and lively", "Fenrir"),
    "female_warm": ("An adult woman, warm clear friendly voice, natural pace", "Aoede"),
    "female_bright": ("A young woman, bright cheerful expressive voice", "Kore"),
    "female_soft": ("A woman, soft gentle calm voice", "Leda"),
}
LIVE_PREFS = ["gemini-2.5-flash-native-audio-latest", "gemini-2.5-flash-native-audio-preview-12-2025",
              "gemini-3.1-flash-live-preview"]
LIVE_URL = ("wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService."
            "BidiGenerateContent?key=")
TTS_PREFS = ["gemini-2.5-flash-preview-tts", "gemini-3.8-flash-tts"]


STEPS = 20    # 12 sounded dull; 20 is cleaner (7 Dec test)
CLEAR = ", clear voice, close studio microphone, no reverb"   # every designed voice: no 'boxed' sound


def _write_pcm(path, pcm, sr=24000):
    with wave.open(str(path), "wb") as f:
        f.setnchannels(1)
        f.setsampwidth(2)
        f.setframerate(sr)
        f.writeframes(bytes(pcm))


class VoxEngine:
    def __init__(self, model_dir=None):
        from voxcpm import VoxCPM
        dev = profile()["vox"]
        if dev == "cpu":
            log("No big enough graphics card - the Local voice runs on the processor and is very slow. "
                "Gemini Live is much faster on this PC.")
        self.m = VoxCPM.from_pretrained(model_dir or "openbmb/VoxCPM2", load_denoiser=False, optimize=False,
                                        device=dev)
        self.sr = self.m.tts_model.sample_rate

    def speak(self, text, out, ref=None, design=None):
        if ref:
            wav = self.m.generate(text=text, reference_wav_path=ref, cfg_value=2.0, inference_timesteps=STEPS)
        else:
            wav = self.m.generate(text=f"({design}{CLEAR}){text}", cfg_value=2.0, inference_timesteps=STEPS)
        sf.write(str(out), np.asarray(wav, dtype="float32"), self.sr)

    def close(self):
        del self.m
        free_gpu()


class LiveEngine:
    def __init__(self, key, lang_name):
        from .gemini import pick
        self.key, self.lang = key, lang_name
        self.model = "models/" + pick(key, LIVE_PREFS, method="bidiGenerateContent",
                                      pattern=r"gemini-[\d.]+-flash-native-audio-.*")[0]

    async def _one(self, text, voice, tone, out):
        import websockets
        system = (f"You are a professional {self.lang} dubbing voice actor. When given a line, speak EXACTLY that line "
                  f"in {self.lang}, word for word, nothing before or after it. Do not answer it or comment on it. "
                  "Deliver it the way the original actor did: " + (tone or "natural, conversational") + ".")
        async with websockets.connect(LIVE_URL + self.key, max_size=None, open_timeout=30) as ws:
            await ws.send(json.dumps({"setup": {
                "model": self.model,
                "generationConfig": {"responseModalities": ["AUDIO"], "speechConfig": {
                    "voiceConfig": {"prebuiltVoiceConfig": {"voiceName": voice}}}},
                "systemInstruction": {"parts": [{"text": system}]},
                "outputAudioTranscription": {}}}))
            while "setupComplete" not in json.loads(await asyncio.wait_for(ws.recv(), 30)):
                pass
            await ws.send(json.dumps({"clientContent": {"turns": [{"role": "user", "parts": [
                {"text": "Line: " + text}]}], "turnComplete": True}}))
            pcm, said = bytearray(), []
            while True:
                m = json.loads(await asyncio.wait_for(ws.recv(), 90))
                sc = m.get("serverContent", {})
                for p in sc.get("modelTurn", {}).get("parts", []):
                    if "inlineData" in p:
                        pcm += base64.b64decode(p["inlineData"]["data"])
                if "outputTranscription" in sc:
                    said.append(sc["outputTranscription"].get("text", ""))
                if sc.get("turnComplete"):
                    break
        if not pcm:
            raise RuntimeError("Gemini Live sent no audio")
        _write_pcm(out, pcm)
        return "".join(said).strip()

    def speak(self, text, out, voice="Aoede", tone=""):
        last = None
        for attempt in range(4):
            try:
                return asyncio.run(self._one(text, voice, tone, out))
            except Exception as e:
                last = str(e).replace(self.key, "***")
                if "quota" in last.lower() or "1011" in last or "exceeded" in last.lower():
                    import time
                    time.sleep(15 * (attempt + 1))
                else:
                    import time
                    time.sleep(3)
        raise RuntimeError("Gemini Live failed: " + (last or "")[:200])


class TtsEngine:
    def __init__(self, key, lang_name):
        from .gemini import pick
        self.key, self.lang = key, lang_name
        self.model = pick(key, TTS_PREFS)[0]

    def speak(self, text, out, voice="Aoede", tone=""):
        import httpx
        body = {"contents": [{"parts": [{"text": f"Say in {self.lang}, {tone or 'natural conversational'}: {text}"}]}],
                "generationConfig": {"responseModalities": ["AUDIO"], "speechConfig": {
                    "voiceConfig": {"prebuiltVoiceConfig": {"voiceName": voice}}}}}
        r = httpx.post(f"https://generativelanguage.googleapis.com/v1beta/models/{self.model}:generateContent",
                       params={"key": self.key}, json=body, timeout=120)
        if r.status_code == 429:
            from .gemini import QuotaError
            raise QuotaError("Gemini TTS free limit (about 10 lines a day) is used up. Switch the voice engine to "
                             "Gemini Live or Local, or press Resume tomorrow.")
        if r.status_code != 200:
            raise RuntimeError("Gemini TTS failed: " + r.text[:200].replace(self.key, "***"))
        data = r.json()["candidates"][0]["content"]["parts"][0]["inlineData"]["data"]
        _write_pcm(out, base64.b64decode(data))
        return ""


def voice_plan(sents, settings, refs):
    """Speaker id -> how that speaker sounds. settings['voices'] may hold per-speaker picks; otherwise each
    speaker gets a different ready voice of the same kind (man/woman) as the original speaker."""
    picks = settings.get("voices") or {}
    genders = settings.get("_genders") or {}
    pools = {"male": ["male_deep", "male_calm", "male_bright"], "female": ["female_warm", "female_soft", "female_bright"]}
    used = {"male": 0, "female": 0}
    plan = {}
    for spk in sorted({s["spk"] for s in sents}):
        g = genders.get(spk, "male")
        auto = pools[g][used[g] % len(pools[g])]
        used[g] += 1
        pick = picks.get(str(spk)) or ("clone" if settings.get("clone") else auto)
        if pick == "clone" and (settings.get("engine") != "voxcpm" or spk not in refs):
            pick = auto
        plan[spk] = pick
    return plan


def make_engine(settings, lang_name):
    eng = settings.get("engine", "voxcpm")
    if eng == "voxcpm":
        return VoxEngine(settings.get("voxcpm_dir"))
    if eng == "gemini_tts":
        return TtsEngine(settings["key"], lang_name)
    return LiveEngine(settings["key"], lang_name)


def clarity_db(a, sr):
    """Speech band (1-4 kHz) against boom (80-300 Hz). Higher = clearer. The old dull voice was about -12."""
    X = np.abs(np.fft.rfft(a)) ** 2
    f = np.fft.rfftfreq(len(a), 1 / sr)
    return float(10 * np.log10((X[(f > 1000) & (f < 4000)].sum() + 1e-12) / (X[(f > 80) & (f < 300)].sum() + 1e-12)))


def make_anchor(job, engine, spk, pick, sample_text, gender):
    """Local voice: a ready voice is designed ONCE per speaker; every line then copies this clip, so the
    voice stays the same from the first line to the last (designing per line gives a new voice each time)."""
    from .common import gender_of, pitch_hz
    f = job.p(f"anchor_spk{spk}_{pick}.wav")
    if f.is_file():
        return str(f)
    best, best_score = None, -1e9
    for attempt in range(4):      # keep the clearest take of the right kind (man/woman); a dull take sounds boxed
        tmp = job.p(f"anchor_spk{spk}_try{attempt}.wav")
        engine.speak(sample_text, tmp, design=READY_VOICES[pick][0])
        a, sr = sf.read(str(tmp), dtype="float32")
        a = a if a.ndim == 1 else a.mean(1)
        f0 = pitch_hz(a, sr)
        score = clarity_db(a, sr) + (0 if f0 > 0 and gender_of(f0) == gender else -100)
        if score > best_score:
            best, best_score = tmp, score
    Path(best).replace(f)
    for t in job.dir.glob(f"anchor_spk{spk}_try*.wav"):
        t.unlink(missing_ok=True)
    return str(f)


def speak_line(engine, settings, text, out, spk_pick, refs, spk, tone, anchor=None):
    if isinstance(engine, VoxEngine):
        if spk_pick == "clone":
            engine.speak(text, out, ref=refs[spk]["wav"])
        elif anchor:
            engine.speak(text, out, ref=anchor)
        else:
            engine.speak(text, out, design=READY_VOICES[spk_pick][0])
        return ""
    return engine.speak(text, out, voice=READY_VOICES[spk_pick][1], tone=tone)


def speak_all(job, sents, lines, settings, refs, lang_name, only=None, engine=None):
    """lines[i]['say'] is what is spoken. Writes gen/NNN_vK.wav; returns the engine so it can be reused."""
    gen = job.p("gen")
    gen.mkdir(exist_ok=True)
    plan = voice_plan(sents, settings, refs)
    job.state["voice_plan"] = {str(k): v for k, v in plan.items()}
    job.save()
    ids = only if only is not None else range(len(lines))
    ids = [i for i in ids if not Path(lines[i].get("wav") or "x").is_file()]
    if ids and engine is None:
        engine = make_engine(settings, lang_name)
    anchors = {}
    if ids and isinstance(engine, VoxEngine):
        genders = settings.get("_genders") or {}
        for spk, pick in plan.items():
            if pick == "clone":
                continue
            mine = [ln["say"] for k, ln in enumerate(lines) if sents[k]["spk"] == spk]
            sample = max(mine, key=len) if mine else "..."
            anchors[spk] = make_anchor(job, engine, spk, pick, sample, genders.get(spk, "male"))
    for n, i in enumerate(ids):
        ln = lines[i]
        ver = ln.get("ver", 0)
        out = gen / f"{i:04d}_v{ver}.wav"
        said = speak_line(engine, settings, ln["say"], out, plan[sents[i]["spk"]], refs, sents[i]["spk"],
                          ln.get("tone", ""), anchor=anchors.get(sents[i]["spk"]))
        ln["wav"], ln["said"] = str(out), said
        job.write_json("lines.json", lines)
        progress("voice", 100 * (n + 1) / len(ids), f"line {i + 1}/{len(lines)}")
    return engine
