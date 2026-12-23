"""Stage 4: translate every sentence so it fits the time the original speaker took."""
from .common import log, progress
from .gemini import generate_json

# code -> (English name, script note for the TTS, whisper code)
LANGS = {
    "ur": ("Urdu", "Write in Urdu script (Nastaliq), natural spoken Pakistani Urdu, not overly formal.", "ur"),
    "hi": ("Hindi", "Write in Devanagari, natural spoken Hindi (everyday words, not heavy Sanskrit).", "hi"),
    "en": ("English", "Natural spoken English.", "en"),
    "ar": ("Arabic", "Modern Standard Arabic in Arabic script, natural spoken register.", "ar"),
    "pa": ("Punjabi", "Write in Shahmukhi (Urdu-style) script, natural spoken Punjabi.", "pa"),
    "bn": ("Bengali", "Write in Bengali script.", "bn"),
    "fa": ("Persian", "Write in Persian script.", "fa"),
    "tr": ("Turkish", "", "tr"),
    "es": ("Spanish", "Neutral Latin American Spanish.", "es"),
    "pt": ("Portuguese", "Brazilian Portuguese.", "pt"),
    "fr": ("French", "", "fr"),
    "de": ("German", "", "de"),
    "it": ("Italian", "", "it"),
    "ru": ("Russian", "", "ru"),
    "id": ("Indonesian", "", "id"),
    "ms": ("Malay", "", "ms"),
    "zh": ("Chinese (Mandarin)", "Simplified Chinese characters.", "zh"),
    "ja": ("Japanese", "", "ja"),
    "ko": ("Korean", "", "ko"),
    "vi": ("Vietnamese", "", "vi"),
    "th": ("Thai", "", "th"),
    "nl": ("Dutch", "", "nl"),
    "pl": ("Polish", "", "pl"),
    "uk": ("Ukrainian", "", "uk"),
    "ta": ("Tamil", "Write in Tamil script.", "ta"),
    "te": ("Telugu", "Write in Telugu script.", "te"),
    "sw": ("Swahili", "", "sw"),
}

ITEM = {"type": "OBJECT", "properties": {"id": {"type": "INTEGER"}, "text": {"type": "STRING"},
                                         "tone": {"type": "STRING"}}, "required": ["id", "text"]}
SCHEMA = {"type": "ARRAY", "items": ITEM}

RULES = """Rules:
- Each line will be spoken by a voice actor inside EXACTLY the given number of seconds (the original speaker's time).
  Make the spoken length match that time at a natural pace: not longer, not much shorter. Shorten or expand wording,
  never the meaning.
- Keep the speaker's register, emotion and intent (question stays a question, a joke stays a joke).
- Write every number, unit, symbol and abbreviation as spoken words in the target language.
- Keep names of people, places, brands and technical terms understandable (transliterate if needed).
- No notes, no brackets, no stage directions, no quotation marks around the line.
- "tone": 2-5 English words describing how the ORIGINAL line is spoken (e.g. "calm explaining", "excited question")."""


def _batches(items, n=45):
    for i in range(0, len(items), n):
        yield items[i:i + n]


def translate_all(job, sents, target, key):
    have = job.load_json("translated.json")
    if have and len(have) == len(sents) and all(h.get("text") for h in have):
        progress("translate", 100)
        return have
    lname, note, _ = LANGS[target]
    context = " ".join(s["text"] for s in sents)[:12000]
    out = {h["id"]: h for h in (have or []) if h.get("text")}
    todo = [{"id": i, "seconds": round(s["e"] - s["s"], 2), "speaker": s.get("spk", 0), "text": s["text"]}
            for i, s in enumerate(sents) if i not in out]
    done = len(out)
    for b in _batches(todo):
        prompt = (f"You are dubbing a video into {lname}. {note}\n{RULES}\n\n"
                  f"Whole transcript for context:\n{context}\n\n"
                  f"Translate these lines. Return a JSON array with one item per id.\n"
                  + "\n".join(f'{x["id"]} | {x["seconds"]} s | speaker {x["speaker"]} | {x["text"]}' for x in b))
        res = generate_json(key, prompt, SCHEMA)
        for r in res:
            if isinstance(r, dict) and r.get("id") is not None and r.get("text", "").strip():
                out[int(r["id"])] = {"id": int(r["id"]), "text": r["text"].strip(), "tone": r.get("tone", "")}
        missing = [x for x in b if x["id"] not in out]
        if missing:      # a line was skipped: ask once more just for those
            res = generate_json(key, prompt.split("Translate these lines.")[0] + "Translate these lines. Return a JSON "
                                "array.\n" + "\n".join(f'{x["id"]} | {x["seconds"]} s | {x["text"]}' for x in missing),
                                SCHEMA)
            for r in res:
                if isinstance(r, dict) and r.get("id") is not None and r.get("text", "").strip():
                    out[int(r["id"])] = {"id": int(r["id"]), "text": r["text"].strip(), "tone": r.get("tone", "")}
        done += len(b)
        job.write_json("translated.json", [out[k] for k in sorted(out)])
        progress("translate", 100 * done / max(1, len(sents)))
    res = []
    for i, s in enumerate(sents):
        if i not in out:
            raise RuntimeError(f"Gemini did not translate line {i + 1}. Press Resume to try again.")
        res.append(out[i])
    job.write_json("translated.json", res)
    log(f"translated {len(res)} lines to {lname}")
    return res


def refit(job, items, target, key):
    """items: [{id, text, seconds, spoken, src}] -> new text per id, re-written to fit `seconds`."""
    lname, note, _ = LANGS[target]
    out = {}
    for b in _batches(items, 40):
        lines = []
        for x in b:
            ratio = x["seconds"] / max(0.1, x["spoken"])
            how = "SHORTER" if ratio < 1 else "a little LONGER (fuller wording)"
            lines.append(f'{x["id"]} | needs {x["seconds"]:.2f} s, now {x["spoken"]:.2f} s -> make it {how}, about '
                         f'{round(100 * ratio)}% of the current length | original: {x["src"]} | current: {x["text"]}')
        prompt = (f"You are fixing a {lname} dub. {note}\n{RULES}\n\n"
                  "Each current line does not fit its time. Rewrite it so that spoken aloud it fits the needed seconds. "
                  "Keep the meaning of the original. Return a JSON array with one item per id.\n" + "\n".join(lines))
        for r in generate_json(key, prompt, SCHEMA, temperature=0.5):
            if isinstance(r, dict) and r.get("id") is not None and r.get("text", "").strip():
                out[int(r["id"])] = r["text"].strip()
    return out
