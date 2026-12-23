"""Vynoriq Dub engine - one job from video to dubbed video.

    python -m vdub.run <settings.json>

settings = {video, out_dir, job_dir, target, key, engine: voxcpm|gemini_live|gemini_tts, clone: bool,
            voices: {"0": "clone"|"female_warm"...}, n_speakers: 0, source_lang: null, keep_original: false,
            voice_only: false}
Prints one JSON event per line (progress / log / done / error)."""
import json
import os
import shutil
import sys
import traceback
from pathlib import Path

from . import check, fit, listen, translate, voices
from .common import FP, Job, duration, emit, free_gpu, log, progress, run as sh
from .hw import describe, profile
from .gemini import QuotaError, generate_json

MAX_ROUNDS = 3          # re-word rounds for lines that do not fit
MAX_REDO = 2            # re-speak rounds for clips with wrong words
BAD_CER = 0.35


def devanagari_copy(job, lines, key, ids):
    """Urdu for the local voice: VoxCPM reads Devanagari; the words stay Urdu (same sounds)."""
    items = [{"id": i, "text": lines[i]["text"]} for i in ids]
    schema = {"type": "ARRAY", "items": {"type": "OBJECT", "properties": {"id": {"type": "INTEGER"},
                                                                         "dev": {"type": "STRING"}}}}
    for k in range(0, len(items), 60):
        b = items[k:k + 60]
        try:
            res = generate_json(key, "Transliterate each Urdu line into Devanagari script letter-for-sound, keeping "
                                "the exact Urdu words (do NOT translate into Hindi words, do not change any word). "
                                "Keep the Urdu sounds with nukta letters: ق=क़, خ=ख़, غ=ग़, ف=फ़, ز ذ ض ظ=ज़, "
                                "and write Urdu-style spellings (e.g. ज़रूरत, तजुर्बा, ख़ला, सलाहियत), never Hindi "
                                "pronunciations. Spell numbers as spoken words. Return a JSON array of {id, dev}.\n"
                                + "\n".join(f'{x["id"]} | {x["text"]}' for x in b), schema, temperature=0.1)
        except QuotaError:
            raise
        except Exception as e:      # keep going: these lines are read from the Urdu text instead
            log(f"could not make the Devanagari copy ({e}); using the Urdu text for {len(b)} line(s)")
            continue
        for r in res:
            if isinstance(r, dict) and r.get("dev"):
                lines[int(r["id"])]["say"] = r["dev"].strip()
    for i in ids:
        lines[i].setdefault("say", lines[i]["text"])


def main(settings_path):
    S = json.loads(Path(settings_path).read_text(encoding="utf-8"))
    S["key"] = S.get("key") or os.environ.get("VDUB_GEMINI_KEY", "")
    video = S["video"]
    target = S["target"]
    lname, _, wlang = translate.LANGS[target]
    job = Job(S["job_dir"])
    job.models_dir = Path(os.environ.get("VDUB_MODELS", Path(__file__).resolve().parents[1] / "models"))
    job.state.update({"video": video, "target": target, "engine": S.get("engine", "voxcpm")})
    job.save()
    total = duration(video)
    is_video = bool(sh([FP, "-v", "error", "-select_streams", "v", "-show_entries", "stream=codec_type", "-of", "csv=p=0",
                        video]).stdout.strip()) and Path(video).suffix.lower() not in (".mp3", ".wav", ".m4a", ".aac",
                                                                                      ".flac", ".ogg", ".opus", ".wma")
    log("this PC: " + describe())
    emit("hardware", tier=profile()["tier"], gpu=profile()["gpu"], vram=profile()["vram"])

    listen.extract(job, video)
    listen.separate(job)
    sents = listen.transcribe(job, S.get("source_lang"))
    if not sents:
        raise RuntimeError("No speech was found in this video.")
    sents = listen.diarize(job, sents, int(S.get("n_speakers") or 0))
    refs = listen.speaker_refs(job, sents) if S.get("clone") or "clone" in (S.get("voices") or {}).values() else {}
    spk_info = listen.speaker_voices(job, sents)
    S["_genders"] = {k: v["gender"] for k, v in spk_info.items()}
    log("speakers: " + ", ".join(f"{k + 1} = {v['gender']} ({v['f0']:.0f} Hz)" for k, v in spk_info.items()))
    tr = translate.translate_all(job, sents, target, S["key"])

    lines = job.load_json("lines.json")
    if not lines or len(lines) != len(sents) or lines[0].get("target") != target:
        lines = [{"id": i, "text": t["text"], "tone": t.get("tone", ""), "ver": 0, "round": 0, "redo": 0,
                  "target": target} for i, t in enumerate(tr)]
    vox_urdu = S.get("engine", "voxcpm") == "voxcpm" and target == "ur"
    need_say = [i for i, ln in enumerate(lines) if "say" not in ln]
    if need_say:
        if vox_urdu:
            devanagari_copy(job, lines, S["key"], need_say)
        for i in need_say:
            lines[i].setdefault("say", lines[i]["text"])
    job.write_json("lines.json", lines)

    engine, checker = None, None
    fitdir = job.p("fit")
    fitdir.mkdir(exist_ok=True)
    for rnd in range(MAX_ROUNDS + MAX_REDO + 1):
        pending = [i for i, ln in enumerate(lines) if not ln.get("fitted")]
        if not pending:
            break
        log(f"voice round {rnd + 1}: {len(pending)} line(s)")
        engine = voices.speak_all(job, sents, lines, S, refs, lname, only=pending, engine=engine)
        if checker is None:
            checker = check.Checker()
        reword = []
        for n, i in enumerate(pending):
            ln, s = lines[i], sents[i]
            tw = fitdir / f"{i:04d}_v{ln['ver']}_trim.wav"
            nat = fit.trimmed(ln["wav"], tw, clear=S.get("engine", "voxcpm") == "voxcpm")
            heard = checker.text(tw, wlang) if nat > 0.15 else ""
            err = check.cer(ln["text"], heard) if nat > 0.15 else 1.0
            ln.update({"natural": round(nat, 3), "heard": heard, "cer": round(err, 3)})
            slot = s["e"] - s["s"]
            if err > BAD_CER and ln["redo"] < MAX_REDO:
                ln["redo"] += 1
                ln["ver"] += 1
                ln.pop("wav", None)                 # same words, speak again
                continue
            tempo, ok = fit.plan_tempo(nat, slot, fit.room_after(sents, i, total))
            if not ok and ln["round"] < MAX_ROUNDS and S["key"]:
                reword.append({"id": i, "text": ln["text"], "seconds": slot, "spoken": nat, "src": s["text"]})
                continue
            if not ok and tempo >= fit.MAX_TEMPO:
                # still too long after every re-word: a little faster than 1.15x beats cutting words off
                room = min(fit.room_after(sents, i, total), 0.35)
                tempo = min(1.30, max(fit.MAX_TEMPO, nat / (slot + room)))
                ln["forced"] = True
                log(f"line {i + 1}: needed {tempo:.2f}x to fit")
            elif not ok:
                # still too short after every re-word: a touch slower (down to 0.85x) so it ends closer to on time
                tempo = max(0.85, nat / slot)
                ln["forced"] = True
                log(f"line {i + 1}: slowed to {tempo:.2f}x to fill its time")
            out = fitdir / f"{i:04d}_fit.wav"
            ln["tempo"] = round(tempo, 3)
            ln["fitted_len"] = round(fit.stretch(tw, out, tempo), 3)
            ln["fitted"] = str(out)
            ln["slot"] = round(slot, 3)
            progress("fit", 100 * (n + 1) / len(pending))
        if reword:
            log(f"asking Gemini to re-word {len(reword)} line(s) to fit their time")
            new = translate.refit(job, reword, target, S["key"])
            ids = []
            for x in reword:
                ln = lines[x["id"]]
                ln["round"] += 1
                if x["id"] in new:
                    ln["text"] = new[x["id"]]
                    ln["ver"] += 1
                    ln.pop("wav", None)
                    ln.pop("say", None)
                    ids.append(x["id"])
                else:
                    ln["round"] = MAX_ROUNDS            # Gemini skipped it: fit what we have next round
            if ids:
                if vox_urdu:
                    devanagari_copy(job, lines, S["key"], ids)
                for i in ids:
                    lines[i].setdefault("say", lines[i]["text"])
        job.write_json("lines.json", lines)

    if engine is not None and hasattr(engine, "close"):
        engine.close()
    engine = None
    free_gpu()
    missing = [i for i, ln in enumerate(lines) if not ln.get("fitted")]
    if missing:
        raise RuntimeError(f"{len(missing)} line(s) could not be voiced. Press Resume to try again.")

    placed = fit.build_track(job, sents, lines, total)
    out_dir = Path(S.get("out_dir") or Path(video).parent)
    out_dir.mkdir(parents=True, exist_ok=True)
    stem = Path(video).stem + f"_dub_{target}"
    results = {}
    if not S.get("voice_only") and is_video:
        fit.mix_and_mux(job, video, out_dir / f"{stem}.mp4", total, bool(S.get("keep_original")))
        results["video"] = str(out_dir / f"{stem}.mp4")
    elif not S.get("voice_only"):
        fit.mix_audio(job, out_dir / f"{stem}.m4a")
        results["audio"] = str(out_dir / f"{stem}.m4a")
    fit.louder(job.p("voice_track.wav"), out_dir / f"{stem}_voice.wav")
    results["voice"] = str(out_dir / f"{stem}_voice.wav")
    fit.srt(lines, sents, out_dir / f"{stem}.srt")
    results["subtitles"] = str(out_dir / f"{stem}.srt")

    if checker is None:
        checker = check.Checker()
    summary, rows = check.verify(job, sents, lines, wlang, checker)
    checker.close()
    shutil.copyfile(job.p("timing_report.json"), out_dir / f"{stem}_timing.json")
    results["report"] = str(out_dir / f"{stem}_timing.json")
    stats = {"lines": len(lines), "reworded": sum(1 for ln in lines if ln["round"]),
             "respoken": sum(1 for ln in lines if ln["redo"]),
             "speakers": len({s["spk"] for s in sents}),
             "max_tempo": max(ln["tempo"] for ln in lines), "min_tempo": min(ln["tempo"] for ln in lines)}
    job.state.update({"done": True, "results": results, "summary": summary, "stats": stats})
    job.save()
    emit("done", results=results, summary=summary, stats=stats)


def cli():
    try:
        main(sys.argv[1])
    except QuotaError as e:
        emit("error", msg=str(e), resumable=True)
        sys.exit(3)
    except Exception as e:
        emit("error", msg=str(e), resumable=True, trace=traceback.format_exc()[-2000:])
        sys.exit(1)


if __name__ == "__main__":
    cli()
