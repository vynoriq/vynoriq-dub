"""Gemini text calls (translate / re-fit lines) with the user's own key. The key is never printed."""
import json
import re
import time

import httpx

from .common import log

API = "https://generativelanguage.googleapis.com/v1beta/models/{m}:generateContent"
# preferred order; the list is checked against what this key can use (Google retires model names often)
TEXT_PREFS = ["gemini-flash-latest", "gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.5-flash", "gemini-2.5-flash",
              "gemini-flash-lite-latest", "gemini-3.5-flash-lite"]
_avail = {}


def available(key):
    """Model names (without 'models/') this key can call, with their methods. Cached per run."""
    if key in _avail:
        return _avail[key]
    out = {}
    try:
        tok = None
        for _ in range(5):
            params = {"key": key, "pageSize": 200}
            if tok:
                params["pageToken"] = tok
            r = httpx.get("https://generativelanguage.googleapis.com/v1beta/models", params=params, timeout=30)
            if r.status_code != 200:
                break
            d = r.json()
            for m in d.get("models", []):
                out[m["name"].split("/", 1)[-1]] = m.get("supportedGenerationMethods", [])
            tok = d.get("nextPageToken")
            if not tok:
                break
    except httpx.HTTPError:
        pass
    _avail[key] = out
    return out


def pick(key, prefs, method="generateContent", pattern=None):
    """First preferred model this key has; else newest one matching the pattern; else the preferences as-is."""
    have = available(key)
    if not have:
        return list(prefs)
    got = [m for m in prefs if method in have.get(m, [])]
    if pattern:
        extra = sorted([m for m in have if re.fullmatch(pattern, m) and method in have[m] and m not in got],
                       key=lambda m: [int(x) if x.isdigit() else 0 for x in re.findall(r"\d+", m)], reverse=True)
        got += extra
    return got or list(prefs)


def text_models(key):
    return pick(key, TEXT_PREFS, pattern=r"gemini-[\d.]+-flash")


class QuotaError(RuntimeError):
    pass


def _clean(msg, key):
    return msg.replace(key, "***") if key else msg


def generate_json(key, prompt, schema=None, models=None, temperature=0.4, tries=6):
    if not key:
        raise RuntimeError("Gemini API key is missing. Add your free key in Settings.")
    models = list(models or text_models(key))
    cfg = {"temperature": temperature, "responseMimeType": "application/json"}
    if schema:
        cfg["responseSchema"] = schema
    body = {"contents": [{"role": "user", "parts": [{"text": prompt}]}], "generationConfig": cfg}
    last = ""
    mi = 0
    fails = 0
    for attempt in range(tries):
        m = models[mi % len(models)]
        try:
            r = httpx.post(API.format(m=m), params={"key": key}, json=body,
                           timeout=httpx.Timeout(120, connect=20))
        except httpx.HTTPError as e:
            last = _clean(str(e), key)
            fails += 1
            if fails >= 2 and len(models) > 1:      # this model keeps hanging: try the next one
                log(f"{m} is not answering, trying the next Gemini model")
                mi += 1
                fails = 0
            time.sleep(3 + 3 * attempt)
            continue
        if r.status_code == 200:
            d = r.json()
            try:
                txt = "".join(p.get("text", "") for p in d["candidates"][0]["content"]["parts"])
                return json.loads(txt)
            except Exception:
                last = "Gemini sent a reply that was not valid JSON"
                continue
        last = _clean(r.text[:400], key)
        if r.status_code in (400, 401, 403) and ("API_KEY" in r.text or "API key" in r.text):
            raise RuntimeError("Gemini rejected the API key. Check the key in Settings.")
        if r.status_code == 404 or (r.status_code == 400 and "not supported" in r.text.lower()):
            log(f"{m} is not available, trying the next Gemini model")
            mi += 1
            if mi >= len(models):
                break
            continue
        if r.status_code == 429:
            if "PerDay" in r.text:
                log(f"{m}: today's free limit is used up, trying the next Gemini model")
                mi += 1           # daily limit of this model: try the next model
                if mi >= len(models):
                    raise QuotaError("Today's free Gemini limit is used up. The job is saved - press Resume "
                                     "tomorrow, or use a different key.")
                continue
            wait = 20
            mm = re.search(r'"retryDelay":\s*"(\d+)', r.text)
            if mm:
                wait = int(mm.group(1)) + 1
            log(f"Gemini asked to slow down, waiting {wait} s")
            time.sleep(min(wait, 70))
            continue
        time.sleep(4 + 4 * attempt)
    raise RuntimeError("Gemini did not answer: " + last)
