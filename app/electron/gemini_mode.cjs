/* Vynoriq Dub — Gemini mode: dub with NO engine download. Runs as a child process:
 *   ELECTRON_RUN_AS_NODE=1 <electron> gemini_mode.cjs <settings.json>      (key in VDUB_GEMINI_KEY, ffmpeg in VDUB_FFMPEG)
 * Same settings, job files and JSON events as the Python engine (engine/vdub/run.py), so the window shows it the same way.
 * Differences from "Best quality": Gemini listens (the audio is sent to Google), the original sound is ducked under the
 * new voice instead of being split from the music, and there is no Whisper check (timing comes from the placement). */
'use strict';
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const S = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const KEY = process.env.VDUB_GEMINI_KEY || '';
const FF = process.env.VDUB_FFMPEG || 'ffmpeg';
const FP = process.env.VDUB_FFPROBE || 'ffprobe';
const JOB = S.job_dir;
const SR = 48000;
const MIN_TEMPO = 0.90, MAX_TEMPO = 1.15;          // rule: never faster than 1.15x (only after 3 re-wordings fail)
const MAX_ROUNDS = 4, CUT_ROUNDS = 5;              // up to 5 when the end of the line would otherwise be cut off
const LATE = 0.28;                                 // a line may run this long into the pause after it (the report calls 0.30 s on time)
const EARLY = 0.15;                                // and may start this much before the original when it would not fit otherwise and nobody is speaking (0.20 s is on time)
const PAUSE = 0.55;                                // a pause inside a line may grow by this much when the original speaker is slow
fs.mkdirSync(JOB, { recursive: true });

/* ---------- small helpers ---------- */
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const log = (msg) => { emit({ event: 'log', msg }); try { fs.appendFileSync(path.join(JOB, 'log.txt'), `${new Date().toISOString().slice(11, 19)} ${msg}\n`); } catch { /* log file is optional */ } };
const progress = (stage, pct, msg = '') => emit({ event: 'progress', stage, pct: Math.round(pct * 10) / 10, msg });
const P = (n) => path.join(JOB, n);
const readJ = (n, d) => { try { return JSON.parse(fs.readFileSync(P(n), 'utf8')); } catch { return d; } };
const writeJ = (n, o) => { fs.writeFileSync(P(n) + '.tmp', JSON.stringify(o, null, 1)); fs.renameSync(P(n) + '.tmp', P(n)); };
const clean = (s) => (KEY ? String(s).split(KEY).join('***') : String(s));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const state = readJ('job.json', {});
const saveState = () => writeJ('job.json', state);

function run(bin, args) {
  return new Promise((res, rej) => execFile(bin, args, { windowsHide: true, maxBuffer: 64 << 20 }, (err, out, errOut) => (err ? rej(new Error(`${path.basename(bin)}: ${String(errOut || err.message).slice(-400)}`)) : res(String(out) + String(errOut)))));
}
const ff = (args) => run(FF, ['-y', '-v', 'error', ...args]);
async function duration(f) { return Number((await run(FP, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f])).trim()) || 0; }

/* WAV (16-bit PCM) read/write, mono */
function readWav(f) {
  const b = fs.readFileSync(f); let o = 12; let sr = 0, ch = 1, data = null;
  while (o + 8 <= b.length) {
    const id = b.toString('ascii', o, o + 4); const n = b.readUInt32LE(o + 4);
    if (id === 'fmt ') { ch = b.readUInt16LE(o + 10); sr = b.readUInt32LE(o + 12); }
    if (id === 'data') { data = b.subarray(o + 8, Math.min(b.length, o + 8 + n)); break; }
    o += 8 + n + (n & 1);
  }
  const frames = Math.floor(data.length / 2 / ch); const x = new Float32Array(frames);
  for (let i = 0; i < frames; i++) { let s = 0; for (let c = 0; c < ch; c++) s += data.readInt16LE((i * ch + c) * 2); x[i] = s / ch / 32768; }
  return { sr, x };
}
function writeWav(f, x, sr, isPcm = false) {
  const n = isPcm ? x.length / 2 : x.length; const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  if (isPcm) Buffer.from(x).copy(b, 44);
  else for (let i = 0; i < n; i++) b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(x[i] * 32767))), 44 + i * 2);
  fs.writeFileSync(f, b);
}

/* ---------- Gemini (the user's own key) ---------- */
const API = 'https://generativelanguage.googleapis.com/v1beta';
const TEXT_PREFS = ['gemini-flash-latest', 'gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.5-flash', 'gemini-2.5-flash', 'gemini-flash-lite-latest', 'gemini-3.5-flash-lite'];
const LIVE_PREFS = ['gemini-2.5-flash-native-audio-latest', 'gemini-2.5-flash-native-audio-preview-12-2025', 'gemini-3.1-flash-live-preview'];
const TTS_PREFS = ['gemini-2.5-flash-preview-tts', 'gemini-3.8-flash-tts'];
let avail = null;
async function available() {
  if (avail) return avail; avail = {};
  try {
    let tok = '';
    for (let k = 0; k < 5; k++) {
      const r = await fetch(`${API}/models?pageSize=200${tok ? '&pageToken=' + tok : ''}`, { headers: { 'x-goog-api-key': KEY }, signal: AbortSignal.timeout(30000) });
      if (!r.ok) break; const d = await r.json();
      for (const m of d.models || []) avail[m.name.split('/').pop()] = m.supportedGenerationMethods || [];
      tok = d.nextPageToken; if (!tok) break;
    }
  } catch { /* offline: use the preferences as they are */ }
  return avail;
}
const vnum = (m) => (m.match(/\d+/g) || []).map(Number);
async function pick(prefs, method = 'generateContent', pattern = null) {
  const have = await available(); if (!Object.keys(have).length) return [...prefs];
  const got = prefs.filter((m) => (have[m] || []).includes(method));
  if (pattern) {
    const extra = Object.keys(have).filter((m) => pattern.test(m) && have[m].includes(method) && !got.includes(m))
      .sort((a, b) => { const x = vnum(a), y = vnum(b); for (let i = 0; i < Math.max(x.length, y.length); i++) if ((y[i] || 0) !== (x[i] || 0)) return (y[i] || 0) - (x[i] || 0); return 0; });
    got.push(...extra);
  }
  return got.length ? got : [...prefs];
}
class QuotaError extends Error {}

// little thinking = fast answers; these jobs are transcription and translation, not puzzles
const noThink = new Set();
const thinkCfg = (m) => (noThink.has(m) ? null : /^gemini-2\.5/.test(m) ? (/lite/.test(m) ? null : { thinkingBudget: 0 }) : /^gemini-(flash|[3-9])/.test(m) ? { thinkingLevel: 'low' } : null);
// models that are out for this whole run (not offered to this key, or today's free limit used up)
const deadModels = new Set();
// the model that answered last goes first, models that were busy or silent go last: no second long wait for the same one
let goodModel = ''; const slowModels = new Set();
const rank = (m) => (m === goodModel ? 0 : slowModels.has(m) ? 2 : 1);
async function generateJson(parts, schema, temperature = 0.4, tries = 0, timeoutMs = 150000, quick = false) {
  if (!KEY) throw new Error('Gemini API key is missing. Add your free key in Settings.');
  const all = (await pick(TEXT_PREFS, 'generateContent', /^gemini-[\d.]+-flash(-lite)?$/)).sort((a, b) => rank(a) - rank(b) || /-lite/.test(a) - /-lite/.test(b));
  // quick jobs: when the first model is busy go straight to the small one, it has its own much bigger free limit
  if (quick === 'small') all.sort((a, b) => /-lite/.test(b) - /-lite/.test(a) || slowModels.has(a) - slowModels.has(b));
  else if (quick) { const [first, ...rest] = all; all.splice(0, all.length, first, ...rest.filter((m) => /flash-lite/.test(m)), ...rest.filter((m) => !/flash-lite/.test(m))); }
  const contents = [{ role: 'user', parts: typeof parts === 'string' ? [{ text: parts }] : parts }];
  let mi = 0, last = '', quota = false;
  const pool = () => all.filter((x) => !deadModels.has(x));
  const n = tries || Math.max(8, all.length * 3);
  for (let a = 0; a < n; a++) {
    const models = pool();
    if (!models.length) break;
    const m = models[mi % models.length];
    const tc = thinkCfg(m);
    const body = { contents, generationConfig: { temperature, responseMimeType: 'application/json', ...(schema ? { responseSchema: schema } : {}), ...(tc ? { thinkingConfig: tc } : {}) } };
    let r, txt;
    const t0 = Date.now();
    try {
      r = await fetch(`${API}/models/${m}:generateContent`, { method: 'POST', headers: { 'x-goog-api-key': KEY, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
      txt = await r.text();
    } catch (e) {
      last = clean(e.message);
      log(`${m} did not answer in ${Math.round((Date.now() - t0) / 1000)} s (${last}), trying ${models.length > 1 ? 'the next Gemini model' : 'again'}`);
      slowModels.add(m); mi++; await sleep(2000); continue;
    }
    if (!r.ok && r.status === 400 && tc && /thinking/i.test(txt)) { noThink.add(m); a--; continue; }
    if (r.ok) {
      log(`${m} answered in ${Math.round((Date.now() - t0) / 1000)} s`); if (quick !== 'small') goodModel = m; slowModels.delete(m);
      try { const d = JSON.parse(txt); return JSON.parse(d.candidates[0].content.parts.map((p) => p.text || '').join('')); } catch { last = 'Gemini sent a reply that was not valid JSON'; continue; }
    }
    last = clean(txt.slice(0, 400));
    let why = last; try { why = JSON.parse(txt).error.message; } catch { /* not JSON */ }
    log(`${m} error ${r.status} after ${Math.round((Date.now() - t0) / 1000)} s: ${clean(why).replace(/\s+/g, ' ').slice(0, 140)}`);
    if ([400, 401, 403].includes(r.status) && /API[_ ]key/i.test(txt)) throw new Error('Gemini rejected the API key. Check the key in Settings.');
    if (r.status === 404 || (r.status === 400 && /not supported/i.test(txt))) { log(`${m} is not available, trying the next Gemini model`); deadModels.add(m); a--; continue; }
    if (r.status === 429) {
      if (/PerDay/.test(txt)) { log(`${m}: today's free limit is used up, trying the next Gemini model`); deadModels.add(m); quota = true; a--; continue; }
      const w = Number((txt.match(/"retryDelay":\s*"(\d+)/) || [])[1] || 20) + 1; log(`Gemini asked to slow down, waiting ${w} s`); await sleep(Math.min(w, 70) * 1000); continue;
    }
    // 500/503 = Google is busy: move to the next model, and wait a little more each full round
    slowModels.add(m); mi++; await sleep(models.length > 1 ? 1500 + 1000 * Math.floor(a / models.length) : 4000 + 4000 * a);
  }
  if (quota && !pool().length) throw new QuotaError("Today's free Gemini limit is used up. The job is saved - press Resume tomorrow, or use a different key.");
  throw new Error('Gemini is busy right now and did not answer. The job is saved - press Resume in a few minutes.');
}

/* ---------- languages + rules (same as engine/vdub/translate.py) ---------- */
const LANGS = {
  ur: ['Urdu', 'Write in Urdu script (Nastaliq), natural spoken Pakistani Urdu, not overly formal.'], hi: ['Hindi', 'Write in Devanagari, natural spoken Hindi (everyday words, not heavy Sanskrit).'],
  en: ['English', 'Natural spoken English.'], ar: ['Arabic', 'Modern Standard Arabic in Arabic script, natural spoken register.'], pa: ['Punjabi', 'Write in Shahmukhi (Urdu-style) script, natural spoken Punjabi.'],
  bn: ['Bengali', 'Write in Bengali script.'], fa: ['Persian', 'Write in Persian script.'], tr: ['Turkish', ''], es: ['Spanish', 'Neutral Latin American Spanish.'], pt: ['Portuguese', 'Brazilian Portuguese.'],
  fr: ['French', ''], de: ['German', ''], it: ['Italian', ''], ru: ['Russian', ''], id: ['Indonesian', ''], ms: ['Malay', ''], zh: ['Chinese (Mandarin)', 'Simplified Chinese characters.'], ja: ['Japanese', ''],
  ko: ['Korean', ''], vi: ['Vietnamese', ''], th: ['Thai', ''], nl: ['Dutch', ''], pl: ['Polish', ''], uk: ['Ukrainian', ''], ta: ['Tamil', 'Write in Tamil script.'], te: ['Telugu', 'Write in Telugu script.'], sw: ['Swahili', ''],
};
const RULES = `Rules:
- A line may be only a part of a sentence that goes on in the next line: translate just that part, so that the lines read in order make the sentence.
- Each line will be spoken by a voice actor inside EXACTLY the given number of seconds (the original speaker's time).
  Make the spoken length match that time at a natural pace: not longer, not much shorter. Shorten or expand wording,
  never the meaning.
- Keep the speaker's register, emotion and intent (question stays a question, a joke stays a joke).
- Write every number, unit, symbol and abbreviation as spoken words in the target language.
- Keep names of people, places, brands and technical terms understandable (transliterate if needed).
- No notes, no brackets, no stage directions, no quotation marks around the line.
- "tone": 2-5 English words describing how the ORIGINAL line is spoken (e.g. "calm explaining", "excited question").`;
const ITEM_SCHEMA = { type: 'ARRAY', items: { type: 'OBJECT', properties: { id: { type: 'INTEGER' }, text: { type: 'STRING' }, tone: { type: 'STRING' } }, required: ['id', 'text'] } };
const batches = (a, n) => { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };

/* ---------- 1. sound out of the file ---------- */
async function extract() {
  if (!fs.existsSync(P('src48.wav'))) await ff(['-i', S.video, '-vn', '-ac', '1', '-ar', String(SR), P('src48.wav')]);
  if (!fs.existsSync(P('src_stereo.wav'))) await ff(['-i', S.video, '-vn', '-ac', '2', '-ar', String(SR), P('src_stereo.wav')]);
  progress('extract', 100);
}

/* speech edges from the voice band, used to snap Gemini's timestamps to where speech really starts/stops */
async function speechEdges() {
  const out = await run(FF, ['-v', 'info', '-i', P('src48.wav'), '-af', 'highpass=f=200,lowpass=f=3500,silencedetect=noise=-32dB:d=0.18', '-f', 'null', '-']);
  const starts = [], ends = [];       // speech starts at silence_end, speech ends at silence_start
  for (const m of out.matchAll(/silence_(start|end): ([\d.]+)/g)) (m[1] === 'end' ? starts : ends).push(Number(m[2]));
  return { starts, ends };
}
const nearest = (arr, t, win) => { let best = null, d = win; for (const v of arr) { const k = Math.abs(v - t); if (k < d) { d = k; best = v; } } return best; };

/* ---------- 2-3. Gemini listens: words and speakers. The TIMES come from the sound itself ----------
 * Gemini's own timestamps were wrong by up to 13 s inside a 90 s piece (17 Dec). So the sound is cut at the speaker's real pauses into
 * short clips. Gemini hears the whole piece once (best words, who speaks) and every clip once alone (which words are in it); the two are
 * matched word by word, and each line gets the time of its own clip. */
const SEG_SCHEMA = { type: 'OBJECT', properties: { language: { type: 'STRING' }, segments: { type: 'ARRAY', items: { type: 'OBJECT', properties: {
  speaker: { type: 'INTEGER' }, gender: { type: 'STRING' }, text: { type: 'STRING' } }, required: ['speaker', 'gender', 'text'] } } }, required: ['segments'] };
const CLIP_SCHEMA = { type: 'OBJECT', properties: { text: { type: 'STRING' }, gender: { type: 'STRING' }, from: { type: 'NUMBER' }, to: { type: 'NUMBER' } }, required: ['text', 'from', 'to'] };
/* clips of 2.5-10 s that begin and end in a pause; the longer the pause, the better the cut */
function cutClips(total, { starts, ends }, soft = []) {
  const out = cutAt(0, total, { starts, ends });
  // music under the voice hides the pauses: in a long piece use the moments when the voice drops far below its own level
  return out.flatMap(([a, b]) => {
    if (b - a <= 11) return [[a, b]];
    const g = soft.filter(([x, y]) => x > a + 0.8 && y < b - 0.8); const parts = g.length ? cutAt(a, b, { starts: g.map((x) => x[1]), ends: g.map((x) => x[0]) }) : [[a, b]];
    // still no pause at all: pieces of at most 20 s
    return parts.flatMap(([c, d]) => { const n = Math.ceil((d - c) / 20); return n < 2 ? [[c, d]] : Array.from({ length: n }, (_, k) => [c + (d - c) * k / n, c + (d - c) * (k + 1) / n]); });
  });
}
/* [from, to] of every moment of 0.14 s or more in which the voice band is 13 dB under the loudest sound near it */
async function softPauses() {
  await ff(['-i', P('src48.wav'), '-af', 'highpass=f=300,lowpass=f=3400', '-ac', '1', '-ar', '8000', P('band.wav')]);
  const { x, sr } = readWav(P('band.wav')); const h = sr / 100; const e = []; for (let i = 0; i + h <= x.length; i += h) e.push(20 * Math.log10(rms(x, i, i + h)));
  const sm = e.map((_, i) => (e[Math.max(0, i - 1)] + e[i] + e[Math.min(e.length - 1, i + 1)]) / 3); const out = []; let a = -1;
  const top = e.map(() => -99); const B = 25; for (let i = 0; i < e.length; i += B) { const w = sm.slice(Math.max(0, i - 120), i + B + 120).sort((p, q) => p - q); const v = w[Math.floor(w.length * 0.9)]; for (let k = i; k < Math.min(e.length, i + B); k++) top[k] = v; }
  for (let i = 0; i <= sm.length; i++) { if (i < sm.length && sm[i] < top[i] - 13) { if (a < 0) a = i; } else if (a >= 0) { if (i - a >= 14) out.push([a / 100, i / 100]); a = -1; } }
  fs.rmSync(P('band.wav'), { force: true }); return out;
}
function cutAt(from0, total, { starts, ends }) {
  const gaps = [[from0 - 0.01, from0]]; for (const a of ends) { const b = starts.find((x) => x > a); if (a <= from0 + 0.05) gaps[0] = [a, b ?? from0]; else gaps.push([a, b ?? total]); }
  if (gaps[gaps.length - 1][1] < total - 0.05) gaps.push([total, total]);
  // best chain of cuts: cost of every clip length, minus a bonus for a long pause
  const cost = (len) => (len < 2.5 ? (2.5 - len) * 1.2 : len <= 9 ? 0 : len <= 11 ? (len - 9) * 0.6 : 1.2 + (len - 11) * 1.5) + 0.55;
  const best = gaps.map(() => Infinity), from = gaps.map(() => 0); best[0] = 0;
  for (let j = 1; j < gaps.length; j++) for (let i = j - 1; i >= 0; i--) {
    const len = gaps[j][0] - gaps[i][1]; if (len > 60 && i < j - 1) break;
    const v = best[i] + cost(Math.max(0, len)) - Math.min(1.2, (gaps[j][1] - gaps[j][0]) * 1.6); if (v < best[j]) { best[j] = v; from[j] = i; }
  }
  const chain = []; for (let j = gaps.length - 1; j > 0; j = from[j]) chain.unshift([gaps[from[j]][1], gaps[j][0]]);
  return chain.filter(([a, b]) => b - a >= 0.25);
}
/* words with their place in the text; Chinese, Japanese and Thai have no spaces, there every letter counts */
function tokens(t) {
  const out = []; for (const m of String(t).matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]|[^\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]+/gu)) {
    const n = m[0].toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, ''); if (n) out.push({ n, a: m.index, b: m.index + m[0].length });
  } return out;
}
/* longest common word order of two texts: for every word of x its partner in y, or -1 */
function matchWords(x, y) {
  const W = y.length + 1; const t = new Uint16Array((x.length + 1) * W);
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) t[i * W + j] = x[i].n === y[j].n ? t[(i + 1) * W + j + 1] + 1 : Math.max(t[(i + 1) * W + j], t[i * W + j + 1]);
  const m = x.map(() => -1); for (let i = 0, j = 0; i < x.length && j < y.length;) { if (x[i].n === y[j].n) m[i++] = j++; else if (t[(i + 1) * W + j] >= t[i * W + j + 1]) i++; else j++; }
  return m;
}
/* heard = what each clip says, whole = the same sound heard in one go. Gives lines { clip, text, spk, gender, f0, f1 } (f = place inside the clip, 0-1) */
function placeWords(heard, whole, secs) {
  let text = ''; const wt = [];
  for (const g of whole) { const at = text.length ? text.length + 1 : 0; text += (text ? ' ' : '') + String(g.text).trim(); for (const k of tokens(String(g.text).trim())) wt.push({ ...k, a: k.a + at, b: k.b + at, g }); }
  const ht = heard.flatMap((h, c) => tokens(h.text).map((k) => ({ ...k, c }))); const m = matchWords(ht, wt);
  const first = heard.map(() => -1), last = heard.map(() => -1), hit = heard.map(() => 0), num = heard.map(() => 0);
  ht.forEach((k, i) => { num[k.c]++; if (m[i] >= 0) { if (first[k.c] < 0) first[k.c] = m[i]; last[k.c] = m[i]; hit[k.c]++; } });
  const good = heard.map((h, c) => num[c] > 0 && hit[c] >= Math.max(1, num[c] * 0.5)); const lines = [];
  // Every word of the whole piece must land somewhere: in a clip with two speakers the short listening often writes down only one of them.
  // Words between two clips go where there is time for them, best at a change of speaker or the end of a sentence.
  const lo = [...first], hi = [...last]; const size = (i, j) => (j < i ? 0 : letters(text.slice(wt[i].a, wt[j].b)));
  const full = heard.map((h, c) => c).filter((c) => good[c]);
  const rates = full.filter((c) => secs[c] > 2).map((c) => size(first[c], last[c]) / secs[c]).sort((x, y) => x - y); const usual = rates[Math.floor(rates.length * 0.6)] || 13;
  const fit = (c, i, j) => { const q = size(i, j) / Math.max(0.3, secs[c]) / usual; return q > 1 ? Math.log(q) * 2.5 : -Math.log(Math.max(q, 0.05)); };
  const give = (from, to, x, y) => {                                            // words from..to between clip x and clip y
    if (from > to) return;
    const mid = []; for (let c = (x ?? -1) + 1; c < (y ?? heard.length); c++) mid.push(c);
    const odd = mid.filter((c) => num[c] >= 3); const n = to - from + 1;
    if (odd.length) { const c = odd.reduce((p, q) => (num[q] > num[p] ? q : p)); if (n >= num[c] * 0.5 && n <= num[c] * 2) { good[c] = true; lo[c] = from; hi[c] = to; } return; }   // the same words, heard differently
    let best = null;
    const tryIt = (cost, set) => { if (!best || cost < best.cost) best = { cost, set }; };
    for (let k = from; k <= to + 1; k++) {                                       // from..k-1 to x, k..to to y
      if ((x === undefined && k > from) || (y === undefined && k <= to)) continue;
      const edge = k > from && k <= to ? (wt[k].g !== wt[k - 1].g ? -0.4 : 0.4) : (k === from ? (from > 0 && wt[k].g === wt[k - 1].g ? 0.3 : 0) : (to + 1 < wt.length && wt[to + 1].g === wt[to].g ? 0.3 : 0));
      tryIt((x === undefined ? 0 : fit(x, lo[x], k - 1)) + (y === undefined ? 0 : fit(y, k, hi[y])) + edge, () => { if (x !== undefined) hi[x] = k - 1; if (y !== undefined) lo[y] = k; });
    }
    // a clip in between where nothing was heard
    for (const c of mid) if (secs[c] > 0.5) tryIt((x === undefined ? 0 : fit(x, lo[x], hi[x])) + (y === undefined ? 0 : fit(y, lo[y], hi[y])) + fit(c, from, to) + 2, () => { good[c] = true; num[c] = n; lo[c] = from; hi[c] = to; });
    best?.set();
  };
  if (full.length) { give(0, first[full[0]] - 1, undefined, full[0]); for (let q = 0; q + 1 < full.length; q++) give(last[full[q]] + 1, first[full[q + 1]] - 1, full[q], full[q + 1]); give(last[full[full.length - 1]] + 1, wt.length - 1, full[full.length - 1], undefined); }
  heard.forEach((h, c) => {
    if (!num[c]) return;
    if (!good[c]) { const near = lines[lines.length - 1]; lines.push({ clip: c, text: h.text.trim(), spk: near?.spk ?? (Number(whole[0]?.speaker) || 0), gender: h.gender || near?.gender, f0: 0, f1: 1 }); return; }
    // one line for each speaker's turn; a turn of one word is usually a mistake
    const runs = []; for (let i = lo[c]; i <= hi[c]; i++) { const r = runs[runs.length - 1]; if (r && r.g.speaker === wt[i].g.speaker) r.b = i; else runs.push({ a: i, b: i, g: wt[i].g }); }
    for (let i = 0; runs.length > 1 && i < runs.length;) { if (runs[i].b - runs[i].a < 1) { const j = i ? i - 1 : 1; if (j < i) runs[j].b = runs[i].b; else runs[j].a = runs[i].a; runs.splice(i, 1); } else i++; }
    const all = runs.reduce((n, q) => n + size(q.a, q.b), 0); let done = 0;
    for (const q of runs) { const f0 = done / all; done += size(q.a, q.b); lines.push({ clip: c, text: text.slice(wt[q.a].a, q.b + 1 < wt.length ? wt[q.b + 1].a : text.length).trim(), spk: Number(q.g.speaker) || 0, gender: q.g.gender, f0, f1: done / all }); }
  });
  return lines;
}
/* A small Gemini model sometimes returns one very long line. Cut it at a comma or full stop where the speaker really pauses. */
function splitLong(s, edges) {
  const dur = s.e - s.s; if (dur <= 11 || !edges) return [s];
  const gaps = edges.ends.map((a) => [a, edges.starts.find((b) => b > a)]).filter(([a, b]) => b && a > s.s + 3 && b < s.e - 3);
  let best = null;
  for (const m of s.text.matchAll(/[,;:.!?،؛۔؟।、。，]+(?=\s|$)|[、。，]/g)) {
    const at = m.index + m[0].length; if (at >= s.text.length - 1) continue;
    const t = s.s + dur * at / s.text.length;
    for (const [a, b] of gaps) {
      const off = Math.abs((a + b) / 2 - t); if (off > (dur > 15 ? 2.2 : 1.2)) continue;
      const score = off + Math.abs((a + b) / 2 - (s.s + s.e) / 2) / dur * 2;
      if (!best || score < best.score) best = { score, a, b, at };
    }
  }
  if (!best) return [s];
  const cut = (x) => Math.round(x * 100) / 100;
  return [...splitLong({ ...s, e: cut(best.a), text: s.text.slice(0, best.at).trim() }, edges), ...splitLong({ ...s, s: cut(best.b), text: s.text.slice(best.at).trim() }, edges)];
}
async function listen(total) {
  const have = readJ('sentences.json', null); if (have && have.length) { progress('transcribe', 100); progress('speakers', 100); return have; }
  progress('separate', 100, 'Gemini mode: the original sound stays under the new voice');
  let edges = { starts: [], ends: [] }; try { edges = await speechEdges(); } catch (e) { log('could not read the pauses: ' + clean(e.message)); }
  let soft = []; try { soft = await softPauses(); } catch { /* only the real pauses then */ }
  const clips = cutClips(total, edges, soft); const CLIPV = 5;
  const segs = []; let lang = S.source_lang || ''; const nSpk = Number(S.n_speakers || 0);
  fs.mkdirSync(P('clips'), { recursive: true });
  const groups = []; for (let i = 0, sec = 0; i < clips.length; i++) { const l = clips[i][1] - clips[i][0]; if (!groups.length || sec + l > 90) { groups.push([]); sec = 0; } groups[groups.length - 1].push(i); sec += l; }
  log(`the speaker's pauses give ${clips.length} short clips`);
  const sound = async (f, a, b) => { await ff(['-ss', String(Math.max(0, a - 0.08)), '-t', String(b - a + 0.16), '-i', P('src48.wav'), '-ac', '1', '-ar', '16000', '-b:a', '48k', f]); return { inlineData: { mimeType: 'audio/mp3', data: fs.readFileSync(f).toString('base64') } }; };
  let heardN = 0;
  for (let k = 0; k < groups.length; k++) {
    const ids = groups[k]; const name = `listen_${k}.json`;
    let res = readJ(name, null); if (!res || res.v !== CLIPV || String(res.ids) !== String(ids)) res = { v: CLIPV, ids, language: '', whole: null, clips: {} };
    if (!res.whole) {
      const known = []; for (const s of segs) if (!known.some((x) => x.spk === s.spk)) known.push(s);
      const hint = nSpk === 1 ? '' : known.length ? `\nSpeakers already heard earlier in this video (use the same numbers if it is the same voice): ${known.map((s) => `${s.spk} = ${s.gender}, said "${s.text.slice(0, 60)}"`).join('; ')}.` : '';
      log(`Gemini is listening to part ${k + 1} of ${groups.length}`);
      const r = await generateJson([await sound(P(`listen_${k}.mp3`), clips[ids[0]][0], clips[ids[ids.length - 1]][1]), { text: `Transcribe this audio exactly and completely, for dubbing. Return JSON {"language": ISO-639-1 code of the spoken language, "segments": [...]}.
Each segment = one spoken sentence, in order, every word from the first to the last:
- "speaker": 0-based number; the same person always gets the same number.${nSpk === 1 ? ' There is only ONE speaker: always 0.' : nSpk > 1 ? ` There are ${nSpk} speakers.` : ''}${hint}
- "gender": "male" or "female" (how the voice sounds).
- "text": the exact words in the original language, with punctuation.
Skip music and noise. Do not translate. Do not summarise.` }], SEG_SCHEMA, 0.1);
      res.whole = (r.segments || []).filter((x) => String(x.text || '').trim()); res.language = r.language || ''; writeJ(name, res);
    }
    const todo = ids.filter((i) => res.clips[i] === undefined);
    const hear = async (i, heat) => {
      const len = clips[i][1] - clips[i][0];
      const r = await generateJson([await sound(P(`clips/${String(i).padStart(4, '0')}.mp3`), ...clips[i]), { text: `Write down the exact words spoken in this short sound clip${res.language ? ` (language: ${res.language})` : ''}. It is cut out of a longer talk, so it may begin or end in the middle of a sentence: write only what is heard, never complete it. Two people may speak in it, one after the other: write the words of both. "gender" = "male" or "female" voice. "from" and "to" = the seconds in this clip where the first word starts and the last word ends (music before or after does not count). If nobody speaks (music, noise, silence) "text" is "". Do not translate.` }], CLIP_SCHEMA, heat, 0, 45000, 'small');
      let t = String(r.text || '').trim(); if (letters(t) > (len + 0.5) * 30) t = '';   // more words than anybody can say in that time: invented
      return { text: t, gender: r.gender === 'female' ? 'female' : r.gender === 'male' ? 'male' : '', from: Number(r.from) || 0, to: Number(r.to) || 0 };
    };
    const work = async () => { for (let i; (i = todo.shift()) !== undefined;) { res.clips[i] = await hear(i, 0); writeJ(name, res); progress('transcribe', 95 * ++heardN / clips.length); } };
    await Promise.all([work(), work()]);
    // words that the whole piece does not have: over music a model sometimes invents a sentence. Keep them only when a second listening hears the same
    const ht = ids.flatMap((i) => tokens(res.clips[i].text).map((k) => ({ ...k, i }))); const mt = matchWords(ht, tokens(res.whole.map((x) => x.text).join(' ')));
    for (const i of ids) {
      const c = res.clips[i]; if (!c.text || c.sure) continue;
      const mine = ht.map((k, q) => [k, q]).filter(([k]) => k.i === i); if (mine.filter(([, q]) => mt[q] >= 0).length >= mine.length * 0.5) continue;
      const again = await hear(i, 0.7); const same = matchWords(tokens(c.text), tokens(again.text)).filter((q) => q >= 0).length;
      if (same < mine.length * 0.7) { log(`clip ${i + 1}: no clear speech, left as it is`); c.text = ''; } else c.sure = true; writeJ(name, res);
    }
    if (!lang && res.language) lang = res.language;
    for (const x of placeWords(ids.map((i) => res.clips[i]), res.whole, ids.map((i) => clips[i][1] - clips[i][0]))) {
      const [a, b] = clips[ids[x.clip]]; const len = b - a; let s = a + len * x.f0, e = a + len * x.f1;
      // a change of speaker inside a clip: at the nearest real pause, when there is one
      if (x.f0 > 0) s = nearest(edges.starts, s, 1.2) ?? s; if (x.f1 < 1) e = nearest(edges.ends, e, 1.2) ?? e;
      // few words for a long clip: music before or after the voice. Take the voice's own start and end when they leave a normal speaking speed
      const c = res.clips[ids[x.clip]]; const fits = (d) => d > 0.5 && letters(x.text) / d < 17;
      if (len > 2 && letters(x.text) / (e - s) < 10.5 && c.to > c.from && c.to <= len + 0.5) {
        const s2 = a + Math.max(0, c.from), e2 = a + Math.min(len, c.to);
        if (x.f0 === 0 && s2 - s > 0.8 && fits(e - s2)) s = nearest(soft.map((g) => g[1]), s2, 0.5) ?? s2;
        if (x.f1 >= 0.999 && e - e2 > 0.8 && fits(e2 - s)) e = nearest(soft.map((g) => g[0]), e2, 0.5) ?? e2;
      }
      // two quick turns must not start together: the second waits until the first can be said
      const p = segs[segs.length - 1]; if (p && x.f0 > 0 && s < p.s + Math.max(0.4, letters(p.text) / 22)) { s = Math.min(p.s + Math.max(0.4, letters(p.text) / 22), b - 0.3); p.e = Math.min(p.e, Math.max(p.s + 0.3, s - 0.02)); }
      segs.push({ s, e: Math.min(Math.max(e, s + 0.3), total), text: x.text, spk: nSpk === 1 ? 0 : Math.max(0, x.spk), gender: x.gender === 'female' ? 'female' : 'male' });
    }
  }
  segs.sort((a, b) => a.s - b.s);
  // keep lines from overlapping
  for (let i = 0; i < segs.length; i++) {
    segs[i].s = Math.round(segs[i].s * 100) / 100; segs[i].e = Math.round(segs[i].e * 100) / 100;
    if (i && segs[i].s < segs[i - 1].e) segs[i - 1].e = Math.max(segs[i - 1].s + 0.3, segs[i].s - 0.02);
  }
  // a lone "So," or "And" belongs to the sentence that follows it: too short to dub on its own
  for (let i = segs.length - 2; i >= 0; i--) {
    const a = segs[i], b = segs[i + 1];
    if (a.e - a.s < 0.8 && a.spk === b.spk && b.s - a.e < 0.6 && b.e - a.s <= 11) segs.splice(i, 2, { ...b, s: a.s, text: a.text + ' ' + b.text });
  }
  const out = segs.filter((s) => s.e - s.s >= 0.25).flatMap((s) => splitLong(s, edges));
  if (!out.length) throw new Error('No speech was found in this file.');
  writeJ('sentences.json', out);
  state.source_language = lang; saveState();
  log(`heard ${out.length} sentences in '${lang || '?'}' (Gemini)`);
  log('speakers: ' + [...new Set(out.map((s) => s.spk))].map((k) => `${k + 1} = ${out.find((s) => s.spk === k).gender}`).join(', '));
  progress('transcribe', 100); progress('speakers', 100);
  return out;
}

/* ---------- 4. translate to fit the time ---------- */
async function translateAll(sents) {
  const [lname, note] = LANGS[S.target];
  const have = readJ('translated.json', []); const out = {}; for (const h of have) if (h.text) out[h.id] = h;
  const context = sents.map((s) => s.text).join(' ').slice(0, 12000);
  const todo = sents.map((s, i) => ({ id: i, seconds: Math.round((s.e - s.s) * 100) / 100, speaker: s.spk, text: s.text })).filter((x) => !out[x.id]);
  let done = sents.length - todo.length;
  for (const b of batches(todo, 45)) {
    const head = `You are dubbing a video into ${lname}. ${note}\n${RULES}\n\nWhole transcript for context:\n${context}\n\n`;
    for (let tryN = 0; tryN < 2; tryN++) {
      const miss = b.filter((x) => !out[x.id]); if (!miss.length) break;
      const res = await generateJson(head + 'Translate these lines. Return a JSON array with one item per id.\n' + miss.map((x) => `${x.id} | ${x.seconds} s | speaker ${x.speaker} | ${x.text}`).join('\n'), ITEM_SCHEMA);
      for (const r of res || []) if (r && r.id !== undefined && String(r.text || '').trim() && (tryN || !wrongScript(r.text))) out[Number(r.id)] = { id: Number(r.id), text: String(r.text).trim(), tone: r.tone || '' };
    }
    done += b.length; writeJ('translated.json', Object.values(out).sort((x, y) => x.id - y.id)); progress('translate', 100 * done / sents.length);
  }
  const res = sents.map((_, i) => { if (!out[i]) throw new Error(`Gemini did not translate line ${i + 1}. Press Resume to try again.`); return out[i]; });
  log(`translated ${res.length} lines to ${lname}`);
  return res;
}
const FIT_SCHEMA = { type: 'ARRAY', items: { type: 'OBJECT', properties: { id: { type: 'INTEGER' }, keep: { type: 'ARRAY', items: { type: 'STRING' } }, options: { type: 'ARRAY', items: { type: 'STRING' } } }, required: ['id', 'keep', 'options'] } };
const letters = (t) => Math.max(1, [...String(t)].filter((c) => /[\p{L}\p{N}\p{M}]/u.test(c)).length);
// a small model sometimes mixes in letters of another alphabet (a Hindi letter inside an Urdu word), which no voice can read
const SCRIPT = { ur: 'Arabic', ar: 'Arabic', pa: 'Arabic', fa: 'Arabic', hi: 'Devanagari', bn: 'Bengali', ta: 'Tamil', te: 'Telugu', th: 'Thai', ru: 'Cyrillic', uk: 'Cyrillic' };
const wrongScript = (t) => { const ok = SCRIPT[S.target] || 'Latin'; if (['zh', 'ja', 'ko'].includes(S.target)) return false; return [...String(t)].some((c) => /\p{L}/u.test(c) && !/\p{Script=Latin}|\p{Script=Common}|\p{Script=Inherited}/u.test(c) && !new RegExp(`\\p{Script=${ok}}`, 'u').test(c)); };
const plain = (t) => String(t).toLowerCase().normalize('NFKC').replace(/[\p{P}\p{S}\p{M}\s]/gu, '');
/* Does a new wording still say what its own line says? Compared word by word with the full translation, so it does not depend on a model:
 * 0 = the same words, higher = more words dropped or invented. null = not usable (a different text, or words of the line before or after). */
const wordsOf = (t) => String(t).toLowerCase().normalize('NFKC').replace(/[\p{P}\p{S}]/gu, ' ').split(/\s+/).filter(Boolean);
const root4 = (w) => [...w].slice(0, 4).join('');
function drift(text, full, near, common) {
  if (['zh', 'ja', 'th'].includes(S.target)) return 0;                        // written without spaces: only the model's check
  const own = new Set(wordsOf(full).map(root4)); const other = new Set(wordsOf(near).map(root4).filter((w) => !own.has(w)));
  const said = wordsOf(text).filter((w) => [...w].length > 2 && !common.has(root4(w))); if (!said.length) return 0;
  const added = said.filter((w) => !own.has(root4(w))); const taken = added.filter((w) => other.has(root4(w)));
  const key = [...new Set(wordsOf(full).filter((w) => [...w].length >= 5).map(root4))]; const has = new Set(wordsOf(text).map(root4));
  const kept = key.length ? Math.min(1, key.filter((k) => has.has(k)).length / key.length / Math.min(1, letters(text) / letters(full))) : 1;
  const novel = added.length / said.length;
  if ((added.length >= 3 && novel > 0.45) || (taken.length >= 2 && taken.length / said.length > 0.2) || (key.length >= 3 && kept < 0.5)) return null;
  return novel + (1 - kept);
}
/* Second look at the new wordings: translate each one back and compare. Returns the ones that say something else. */
const CHECK_SCHEMA = { type: 'ARRAY', items: { type: 'OBJECT', properties: { n: { type: 'INTEGER' }, back: { type: 'STRING' }, problem: { type: 'STRING' }, same: { type: 'BOOLEAN' } }, required: ['n', 'back', 'problem', 'same'], propertyOrdering: ['n', 'back', 'problem', 'same'] } };
async function wrongMeaning(items, res) {
  const bad = new Set(); const all = [];
  for (const r of res) { const x = items.find((y) => y.id === Number(r?.id)); if (x) for (const o of r.options || []) all.push({ key: r.id + '|' + String(o || '').trim(), x, text: String(o || '').trim() }); }
  for (const part of batches(all, 16)) try {
    const got = await generateJson(`You check a ${LANGS[S.target][0]} dub. Each line was shortened or lengthened to fit its time. For each n: "back" = what the new text says, translated literally into the language of the original; "problem" = what is wrong in a few words, or ""; "same" = false if the new text states something the original does not say, changes who does what to whom, turns an unfinished sentence into a finished claim, loses the main point, or is not correct natural ${LANGS[S.target][0]}. Missing filler, missing repetition and simpler words are fine: same = true.\n`
      + part.map((a, n) => `${n} | before: ${a.x.prev || '(none)'} | ORIGINAL: ${a.x.src} | after: ${a.x.next || '(none)'} | NEW TEXT: ${a.text}`).join('\n'), CHECK_SCHEMA, 0, 2, 45000, true);
    for (const g of got || []) if (g && g.same === false && part[g.n]) bad.add(part[g.n].key);
  } catch (e) { log(`meaning check skipped (${clean(e.message).slice(0, 60)})`); }
  for (const a of all) if (drift(a.text, a.x.full, a.x.near, a.x.common) === null) bad.add(a.key);
  if (bad.size) log(`${bad.size} of ${all.length} new wordings changed the meaning and were not used`);
  return bad;
}
/* Gemini writes several versions of each line; the one whose length fits best is used, so a small model that cannot judge time still works */
async function refit(items) {
  const [lname, note] = LANGS[S.target]; const out = {};
  // a spare wording from last time may already have the right length, now that this line's real speed is known
  items = items.filter((x) => {
    const want = letters(x.text) * x.seconds / Math.max(0.1, x.spoken);
    const ok = (x.ln.alts || []).filter((o) => !x.tried.includes(o)).map((o) => [letters(o) / want, o]).filter(([k]) => k > 0.95 && k < 1.12).sort((p, q) => Math.abs(p[0] - 1.03) - Math.abs(q[0] - 1.03));
    if (!ok.length) return true; out[x.id] = ok[0][1]; return false;
  });
  // only a polish: when Gemini is busy the dub goes on with the lines as they are
  for (const b of batches(items, 8)) {
    try {
      const lines = b.map((x) => {
        // a line may grow only a little: the rest of the time becomes pauses, not invented words
        x.want = Math.min(letters(x.text) * x.seconds / Math.max(0.1, x.spoken), Math.max(letters(x.full) * 1.2, letters(x.text)));
        const w = String(x.text).split(/\s+/).length * x.want / letters(x.text);
        const n = [1.08, 1, 0.9, 0.78].map((k) => Math.max(1, Math.round(w * k)));
        return `${x.id} | time ${x.seconds.toFixed(1)} s | ${x.seconds < x.spoken ? 'SHORTER' : 'LONGER'} | write 4 versions of about ${n.join(', ')} words | the line before: ${x.prev || '(none)'} | ORIGINAL LINE: ${x.src} | the line after: ${x.next || '(none)'} | full translation: ${x.full}`;
      });
      const res = await generateJson(`You are fixing a ${lname} dub. ${note}\n${RULES}\n\nEach line does not fit its time. For each id return {"id", "keep", "options"}:
- "keep": the 1-4 words of the full translation that carry the meaning (who, what, where, numbers, names, "not"), copied letter for letter.
- "options": the number of versions asked for, each with about the asked number of words (count them). Each is one complete, natural, correct sentence that says what the original says and contains every "keep" word. Shorten by dropping filler, repetition and polite extras; when there is very little time use one compact phrase, as subtitles do ("how X reacts to Y" becomes "the effect of Y on X"). Lengthen only with natural connecting words. If the original line is only a part of a sentence (the sentence goes on in the line after), leave it open in the same way: do not finish it and do not draw a conclusion. NEVER add a fact, a result or an opinion that is not in the original.
Return a JSON array with one item per id.\n` + lines.join('\n'), FIT_SCHEMA, 0.5, 4, 45000, true);
      const bad = await wrongMeaning(b, res || []);
      for (const r of res || []) {
        const x = b.find((y) => y.id === Number(r?.id)); if (!x) continue;
        const opts = (r.options || []).map((o) => String(o || '').trim()).filter((o) => o && !x.tried.includes(o) && !wrongScript(o) && !bad.has(r.id + '|' + o))
          .filter((o) => (x.seconds < x.spoken ? letters(o) < letters(x.text) * 1.03 && letters(o) > x.want * (x.ln.round >= MAX_ROUNDS - 1 ? 0.5 : 0.75) : letters(o) > letters(x.text) * 0.97));
        const keep = (r.keep || []).map(plain).filter((k) => k && plain(x.full).includes(k)).slice(0, 4);
        const lost = (o) => keep.filter((k) => !plain(o).includes(k)).length;
        const off = (o) => Math.abs(Math.log(letters(o) / x.want / 1.03)) + 0.6 * (drift(o, x.full, x.near, x.common) ?? 1);   // a touch long is better than a hole
        opts.sort((p, q) => (off(p) + 0.15 * lost(p)) - (off(q) + 0.15 * lost(q))); if (opts.length) { out[x.id] = opts[0]; x.ln.alts = opts.slice(1).filter((o) => !lost(o)); }
        else out[x.id] = '';
      }
    } catch (e) { log(`re-wording skipped (${clean(e.message).slice(0, 80)}), trying again later`); }
  }
  return out;
}

/* ---------- 5. Gemini voices ---------- */
const READY = { male_calm: 'Charon', male_bright: 'Puck', male_deep: 'Fenrir', female_warm: 'Aoede', female_bright: 'Kore', female_soft: 'Leda' };
function voicePlan(sents) {
  const picks = S.voices || {}; const pools = { male: ['male_deep', 'male_calm', 'male_bright'], female: ['female_warm', 'female_soft', 'female_bright'] };
  const used = { male: 0, female: 0 }; const plan = {};
  for (const spk of [...new Set(sents.map((s) => s.spk))].sort((a, b) => a - b)) {
    const g = (sents.find((s) => s.spk === spk) || {}).gender || 'male';
    const auto = pools[g][used[g]++ % 3]; const p = picks[String(spk)];
    plan[spk] = p && READY[p] ? p : auto;
  }
  return plan;
}
let liveModel = null;
async function speakLive(text, voice, tone, out, secs = 0) {
  if (!liveModel) liveModel = 'models/' + (await pick(LIVE_PREFS, 'bidiGenerateContent', /^gemini-[\d.]+-flash-native-audio-.*/))[0];
  const lname = LANGS[S.target][0];
  const system = `You are a professional ${lname} dubbing voice actor. When given a line, speak EXACTLY that line in ${lname}, word for word, nothing before or after it. Do not answer it or comment on it. Deliver it the way the original actor did: ${tone || 'natural, conversational'}.${secs ? ` The original line lasted only ${secs.toFixed(1)} seconds: speak briskly, without pauses, to finish in that time.` : ''}`;
  return new Promise((res, rej) => {
    const ws = new WebSocket('wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=' + KEY);
    const chunks = []; const said = []; let ready = false;
    const timer = setTimeout(() => { try { ws.close(); } catch { /* */ } rej(new Error('Gemini Live timed out')); }, 120000);
    ws.onopen = () => ws.send(JSON.stringify({ setup: { model: liveModel, generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } }, systemInstruction: { parts: [{ text: system }] }, outputAudioTranscription: {} } }));
    ws.onerror = (e) => { clearTimeout(timer); rej(new Error('Gemini Live connection failed ' + clean(e?.message || ''))); };
    ws.onclose = (e) => { if (!ready || !chunks.length) { clearTimeout(timer); rej(new Error(`Gemini Live closed (${e.code}) ${clean(e.reason || '')}`)); } };
    ws.onmessage = async (ev) => {
      const raw = typeof ev.data === 'string' ? ev.data : Buffer.from(await ev.data.arrayBuffer?.() ?? ev.data).toString('utf8');
      const m = JSON.parse(raw);
      if (m.setupComplete) { ready = true; ws.send(JSON.stringify({ clientContent: { turns: [{ role: 'user', parts: [{ text: 'Line: ' + text }] }], turnComplete: true } })); return; }
      const sc = m.serverContent || {};
      for (const p of sc.modelTurn?.parts || []) if (p.inlineData) chunks.push(Buffer.from(p.inlineData.data, 'base64'));
      if (sc.outputTranscription) said.push(sc.outputTranscription.text || '');
      if (sc.turnComplete) {
        clearTimeout(timer); ws.close();
        if (!chunks.length) return rej(new Error('Gemini Live sent no audio'));
        writeWav(out, Buffer.concat(chunks), 24000, true); res(said.join('').trim());
      }
    };
  });
}
let ttsModel = null;
async function speakTts(text, voice, tone, out) {
  if (!ttsModel) ttsModel = (await pick(TTS_PREFS))[0];
  const r = await fetch(`${API}/models/${ttsModel}:generateContent`, { method: 'POST', headers: { 'x-goog-api-key': KEY, 'content-type': 'application/json' }, signal: AbortSignal.timeout(120000),
    body: JSON.stringify({ contents: [{ parts: [{ text: `Say in ${LANGS[S.target][0]}, ${tone || 'natural conversational'}: ${text}` }] }], generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } } }) });
  if (r.status === 429) throw new QuotaError('The Gemini TTS free limit (about 10 lines a day) is used up. Switch the voice to Gemini Live, or press Resume tomorrow.');
  const t = await r.text(); if (!r.ok) throw new Error('Gemini TTS failed: ' + clean(t.slice(0, 200)));
  writeWav(out, Buffer.from(JSON.parse(t).candidates[0].content.parts[0].inlineData.data, 'base64'), 24000, true); return '';
}
async function speak(text, voice, tone, out, secs = 0) {
  let last = '';
  for (let a = 0; a < 4; a++) {
    try { return S.engine === 'gemini_tts' ? await speakTts(text, voice, tone, out) : await speakLive(text, voice, tone, out, secs); } catch (e) {
      if (e instanceof QuotaError) throw e;
      last = clean(e.message); await sleep((/quota|1011|exceeded|429/i.test(last) ? 15000 : 3000) * (a + 1));
    }
  }
  log('Gemini voice failed: ' + last.slice(0, 200));
  throw new Error('The Gemini voice did not answer. The job is saved - press Resume in a few minutes.');
}
/* rough check that the voice said the line (character error rate) */
function cer(a, b) {
  const n = (s) => String(s).toLowerCase().normalize('NFKC').replace(/[\p{P}\p{S}\s]/gu, '');
  const x = [...n(a)], y = [...n(b)]; if (!x.length) return y.length ? 1 : 0;
  let prev = Array.from({ length: y.length + 1 }, (_, i) => i);
  for (let i = 1; i <= x.length; i++) { const cur = [i]; for (let j = 1; j <= y.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1)); prev = cur; }
  return prev[y.length] / x.length;
}

/* ---------- 6. fit every line into its slot ---------- */
const TRIM = 'silenceremove=start_periods=1:start_threshold=-42dB:start_silence=0.03,areverse,silenceremove=start_periods=1:start_threshold=-42dB:start_silence=0.05,areverse,highpass=f=60';
const roomAfter = (sents, i, total) => Math.max(0, (i + 1 < sents.length ? sents[i + 1].s : total) - sents[i].e - 0.08);
function planTempo(nat, slot, room) {
  const t = nat / slot;
  if (t >= MIN_TEMPO && t <= MAX_TEMPO) return [t, true];
  if (t < MIN_TEMPO) { const gap = slot - nat / MIN_TEMPO; return [MIN_TEMPO, gap <= 0.30 || slot < 1.3]; }
  if (nat / MAX_TEMPO <= slot + Math.min(room, LATE)) return [MAX_TEMPO, true];
  return [MAX_TEMPO, false];
}
/* pauses inside a spoken line (at commas), [start, end] in samples */
function innerPauses(x, sr) {
  const h = Math.round(sr * 0.01); const e = []; for (let i = 0; i + h <= x.length; i += h) e.push(rms(x, i, i + h));
  const lim = Math.max(...e, 1e-6) * 0.035; const out = []; let a = -1;
  for (let i = 0; i <= e.length; i++) { if (i < e.length && e[i] < lim) { if (a < 0) a = i; } else if (a >= 0) { if (i - a >= 15 && a * h > 0.4 * sr && i * h < x.length - 0.4 * sr) out.push([a * h, i * h]); a = -1; } }
  return out;
}
/* The speaker was slow and the new line is shorter: breathe longer at its own pauses, do not add words. */
function stretchPauses(f, want) {
  const w = readWav(f); const ps = innerPauses(w.x, w.sr); const need = Math.round((want - w.x.length / w.sr) * w.sr); if (!ps.length || need <= 0) return 0;
  const sum = ps.reduce((n, p) => n + p[1] - p[0], 0); const cap = Math.round(PAUSE * w.sr);
  let add = ps.map((p) => Math.min(cap, Math.round(need * (p[1] - p[0]) / sum)));
  for (let k = 0; k < ps.length; k++) { const left = need - add.reduce((a, b) => a + b, 0); if (left > 0) add[k] = Math.min(cap, add[k] + left); }
  const total = add.reduce((a, b) => a + b, 0); const out = new Float32Array(w.x.length + total); let o = 0, i = 0;
  ps.forEach((p, k) => { const m = (p[0] + p[1]) >> 1; out.set(w.x.subarray(i, m), o); o += m - i + add[k]; i = m; }); out.set(w.x.subarray(i), o);
  writeWav(f, out, w.sr); return total / w.sr;
}
const wavDur = (f) => { const w = readWav(f); return w.x.length / w.sr; };

/* ---------- 7. place, mix, write files ---------- */
function rms(x, a = 0, b = x.length) { let s = 0; for (let i = a; i < b; i++) s += x[i] * x[i]; return Math.sqrt(s / Math.max(1, b - a)) + 1e-9; }

/* Louder, the same level as normal online video (-16 LUFS), never quieter than before and never clipping. */
async function louder(src, out) {
  const txt = await run(FF, ['-hide_banner', '-nostats', '-i', src, '-af', 'ebur128=framelog=quiet', '-f', 'null', '-']).catch(() => '');
  const lufs = Number((txt.match(/I:\s+(-?[\d.]+) LUFS/g) || []).pop()?.match(/-?[\d.]+/)?.[0]);
  const gain = Number.isFinite(lufs) && lufs > -60 ? Math.max(0, Math.min(14, -16 - lufs)) : 0;
  if (gain > 0.3) log(`sound made ${gain.toFixed(1)} dB louder`);
  await ff(['-i', src, '-af', `volume=${gain.toFixed(2)}dB,alimiter=limit=0.84:level=disabled`, '-ar', String(SR), '-c:a', 'pcm_s16le', out]);
}

/* MP4 that plays everywhere (phones, WhatsApp): H.264, 8-bit 4:2:0. A picture that already is that stays untouched. */
async function writeVideo(mk) {
  const j = JSON.parse(await run(FP, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,pix_fmt,width,height,avg_frame_rate', '-of', 'json', S.video])).streams[0];
  if (j.codec_name === 'h264' && /^yuvj?420p$/.test(j.pix_fmt)) { try { await ff(mk(['-c:v', 'copy'])); return; } catch { /* does not fit in MP4: encode it */ } }
  const [a, b] = String(j.avg_frame_rate).split('/').map(Number); const fps = Math.min(60, a / b || 30);
  // enough for the size, but not many times bigger than the original file
  const srcRate = fs.statSync(S.video).size * 8 / Math.max(1, await duration(S.video));
  const rate = Math.round(Math.min(60e6, Math.max(1.5e6, Math.min(Math.max(4e6, j.width * j.height * fps * 0.15), srcRate * 2.2))) / 1000) + 'k';
  log(`making the video an H.264 MP4 so it plays on phones (the picture was ${j.codec_name})`);
  // the graphics card or Windows does it when it can; OpenH264 runs on any PC
  for (const enc of [['h264_nvenc', '-preset', 'p5'], ['h264_qsv'], ['h264_amf'], ['h264_mf'], ['libopenh264']]) {
    try { await ff(mk(['-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p', '-c:v', ...enc, '-b:v', rate])); log(`video written with ${enc[0]}`); return; } catch { /* not on this PC: next one */ }
  }
  log('this PC could not make an H.264 video, keeping the original picture format');
  await ff(mk(['-c:v', 'copy']));
}

async function main() {
  const total = await duration(S.video);
  const isVideo = !/\.(mp3|wav|m4a|aac|flac|ogg|opus|wma)$/i.test(S.video) && /video/.test(await run(FP, ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', S.video]).catch(() => '') ? 'video' : '');
  Object.assign(state, { video: S.video, target: S.target, engine: S.engine, mode: 'gemini' }); saveState();
  log('Gemini mode: no download needed. For exact timing and clean background music, download Best quality in Settings.');
  emit({ event: 'hardware', tier: 'gemini', gpu: '', vram: 0 });

  await extract();
  const sents = await listen(total);
  const tr = await translateAll(sents);
  let lines = readJ('lines.json', null);
  if (!lines || lines.length !== sents.length || lines[0]?.target !== S.target) lines = tr.map((t, i) => ({ id: i, text: t.text, tone: t.tone || '', ver: 0, round: 0, redo: 0, target: S.target }));
  // words found in many lines (and, is, of ...) say nothing about the meaning of one line
  const count = {}; for (const t of tr) for (const w of new Set(wordsOf(t.text).map(root4))) count[w] = (count[w] || 0) + 1;
  const common = new Set(Object.keys(count).filter((w) => count[w] >= Math.max(3, tr.length * 0.25)));
  const plan = voicePlan(sents); state.voice_plan = plan; saveState();
  fs.mkdirSync(P('gen'), { recursive: true }); fs.mkdirSync(P('fit'), { recursive: true });

  for (let rnd = 0; rnd < CUT_ROUNDS + 8; rnd++) {
    const pending = lines.map((l, i) => (l.fitted && fs.existsSync(l.fitted) ? -1 : i)).filter((i) => i >= 0);
    if (!pending.length) break;
    log(`voice round ${rnd + 1}: ${pending.length} line(s)`);
    const reword = [];
    for (let n = 0; n < pending.length; n++) {
      const i = pending[n]; const ln = lines[i]; const s = sents[i];
      const gen = P(`gen/${String(i).padStart(4, '0')}_v${ln.ver}.wav`);
      ln.takes = ln.takes || []; const slot = s.e - s.s; const room = roomAfter(sents, i, total);
      // how long will it take? When other lines of this speaker show it cannot fit, shorten it before speaking it
      const pace = lines.filter((l, k) => l.takes?.length && sents[k].spk === s.spk).map((l) => l.takes[0].nat / letters(l.takes[0].text)).sort((x, y) => x - y);
      if (!ln.ver && !ln.round && !fs.existsSync(gen) && pace.length >= 3) {
        const guess = letters(ln.text) * pace[pace.length >> 1];
        if (guess / slot > 1.35) { reword.push({ id: i, ln, text: ln.text, seconds: slot, spoken: guess, src: s.text, prev: sents[i - 1]?.text, next: sents[i + 1]?.text, full: tr[i].text, near: `${tr[i - 1]?.text || ''} ${tr[i + 1]?.text || ''}`, common, tried: [ln.text] }); continue; }
      }
      if (!fs.existsSync(gen)) { ln.said = await speak(ln.text, READY[plan[s.spk]], ln.tone, gen, ln.brisk ? slot : 0); writeJ('lines.json', lines); }
      progress('voice', 100 * (n + 1) / pending.length, `line ${i + 1}/${lines.length}`);
      if (ln.said && cer(ln.text, ln.said) > 0.5 && ln.redo < 2) { ln.redo++; ln.ver++; continue; }   // said something else: speak again
      let tw = P(`fit/${String(i).padStart(4, '0')}_v${ln.ver}_trim.wav`);
      await ff(['-i', gen, '-af', TRIM, '-ar', String(SR), '-ac', '1', tw]);
      let nat = wavDur(tw);
      if (!ln.takes.some((t) => t.ver === ln.ver)) ln.takes.push({ ver: ln.ver, nat: Math.round(nat * 1000) / 1000, text: ln.text });
      let [tempo, ok] = planTempo(nat, slot, room);
      // too short, but with pauses that can grow enough: no need for more words
      const short = nat / slot < MIN_TEMPO; const grow = short ? innerPauses(readWav(tw).x, SR).length * PAUSE : 0;
      if (!ok && short && slot - nat / MIN_TEMPO - grow <= LATE) ok = true;
      const before = Math.max(0, s.s - (i ? Math.max(sents[i - 1].e, sents[i - 1].s + (lines[i - 1].fitted_len || 0)) : 0) - 0.1); const lead = Math.min(EARLY, before);
      if (!ok && !short && nat / MAX_TEMPO <= slot + Math.min(room, LATE) + lead) ok = true;
      const wouldCut = Math.min(...ln.takes.map((t) => t.nat)) / 1.30 > slot + room;
      if (!ok && ln.round < (wouldCut ? CUT_ROUNDS : MAX_ROUNDS)) { ln.brisk = ln.round > 0 && nat / slot > MAX_TEMPO; reword.push({ id: i, ln, text: ln.text, seconds: slot, spoken: nat, src: s.text, prev: sents[i - 1]?.text, next: sents[i + 1]?.text, full: tr[i].text, near: `${tr[i - 1]?.text || ''} ${tr[i + 1]?.text || ''}`, common, tried: ln.takes.map((t) => t.text) }); continue; }
      if (!ok) {   // nothing fitted: use the take that came closest, not simply the last one
        const bestT = [...ln.takes].sort((x, y) => Math.abs(Math.log(x.nat / slot)) - Math.abs(Math.log(y.nat / slot)))[0];
        if (bestT.ver !== ln.ver) { ln.ver = bestT.ver; ln.text = bestT.text; nat = bestT.nat; tw = P(`fit/${String(i).padStart(4, '0')}_v${ln.ver}_trim.wav`); [tempo, ok] = planTempo(nat, slot, room); }
      }
      if (!ok && tempo >= MAX_TEMPO) { tempo = Math.min(1.30, Math.max(MAX_TEMPO, nat / (slot + Math.min(room, LATE) + lead))); ln.forced = true; log(`line ${i + 1}: needed ${tempo.toFixed(2)}x to fit`); }
      else if (!ok) { tempo = Math.max(0.85, nat / slot); ln.forced = true; log(`line ${i + 1}: slowed to ${tempo.toFixed(2)}x to fill its time`); }
      const out = P(`fit/${String(i).padStart(4, '0')}_fit.wav`);
      await ff(['-i', tw, ...(Math.abs(tempo - 1) < 0.01 ? [] : ['-af', `atempo=${tempo.toFixed(4)}`]), '-ar', String(SR), '-ac', '1', out]);
      if (slot - wavDur(out) > 0.2) { const g = stretchPauses(out, slot); if (g > 0.05) log(`line ${i + 1}: pauses made ${g.toFixed(1)} s longer, the original speaker is slower`); }
      ln.lead = Math.round(Math.min(lead, Math.max(0, wavDur(out) - slot - Math.min(room, LATE))) * 1000) / 1000;
      Object.assign(ln, { natural: Math.round(nat * 1000) / 1000, tempo: Math.round(tempo * 1000) / 1000, fitted: out, fitted_len: Math.round(wavDur(out) * 1000) / 1000, slot: Math.round(slot * 1000) / 1000 });
      writeJ('lines.json', lines); progress('fit', 100 * (n + 1) / pending.length);
    }
    if (reword.length) {
      log(`asking Gemini to re-word ${reword.length} line(s) to fit their time`);
      const nw = await refit(reword);
      let busy = 0;
      for (const x of reword) { const ln = lines[x.id]; if (nw[x.id] === undefined && (ln.busy = (ln.busy || 0) + 1) <= 4) { busy = Math.max(busy, ln.busy); continue; }   // Google was busy: this does not use up a try
        ln.round++; if (nw[x.id]) { ln.text = nw[x.id]; ln.ver = Math.max(ln.ver, ...(ln.takes || []).map((t) => t.ver)) + 1; delete ln.said; } }
      if (busy) { log(`Gemini is busy, waiting ${busy * 10} s before re-wording again`); await sleep(busy * 10000); }
    }
    writeJ('lines.json', lines);
  }
  const missing = lines.filter((l) => !l.fitted).length;
  if (missing) throw new Error(`${missing} line(s) could not be voiced. Press Resume to try again.`);

  // place every line at its original start; same loudness as the original line
  const src = readWav(P('src48.wav')).x; const n = Math.floor(total * SR) + SR; const track = new Float32Array(n); const rows = [];
  for (let i = 0; i < sents.length; i++) {
    const s = sents[i]; let a = readWav(lines[i].fitted).x;
    const o0 = Math.floor(s.s * SR), o1 = Math.min(src.length, Math.floor(s.e * SR));
    const g = o1 - o0 > SR * 0.2 ? Math.min(4, Math.max(0.25, rms(src, o0, o1) / rms(a))) : 1;
    const st = Math.round((s.s - (lines[i].lead || 0)) * SR); const nxt = i + 1 < sents.length ? Math.round((sents[i + 1].s - (lines[i + 1].lead || 0)) * SR) : n;
    const len = Math.max(0, Math.min(a.length, nxt - st, n - st)); const fade = Math.min(Math.floor(len / 4), Math.floor(0.012 * SR));
    for (let k = 0; k < len; k++) { let v = a[k] * g; if (k < fade) v *= k / fade; if (k > len - fade) v *= (len - k) / fade; track[st + k] += v; }
    const end = (st + len) / SR;
    rows.push({ id: i, orig_start: s.s, orig_end: s.e, found: true, dub_start: Math.round(st / SR * 100) / 100, dub_end: Math.round(end * 100) / 100, start_diff_ms: Math.round((st / SR - s.s) * 1000), end_diff_ms: Math.round((end - s.e) * 1000), heard: '', ok: Math.abs(end - s.e) <= 0.3 && a.length - len < 0.03 * SR });
    progress('mix', 70 * (i + 1) / sents.length);
  }
  let peak = 0; for (const v of track) peak = Math.max(peak, Math.abs(v)); if (peak > 0.98) for (let k = 0; k < n; k++) track[k] *= 0.98 / peak;
  writeWav(P('voice_track.wav'), track.subarray(0, Math.floor(total * SR)), SR);

  const outDir = S.out_dir || path.dirname(S.video); fs.mkdirSync(outDir, { recursive: true });
  const stem = path.basename(S.video, path.extname(S.video)) + `_dub_${S.target}`; const results = {};
  if (!S.voice_only) {
    // the original sound ducks (gets quiet) whenever the new voice speaks; the music and effects stay
    await ff(['-i', P('src_stereo.wav'), '-i', P('voice_track.wav'), '-filter_complex',
      '[1:a]aformat=channel_layouts=stereo,asplit=2[v][sc];[0:a]volume=0.9[o];[o][sc]sidechaincompress=threshold=0.015:ratio=14:attack=15:release=450:makeup=1[d];[d][v]amix=inputs=2:normalize=0:duration=first[m]',
      '-map', '[m]', '-ar', String(SR), '-c:a', 'pcm_f32le', P('dub_mix_raw.wav')]);
    await louder(P('dub_mix_raw.wav'), P('dub_mix.wav'));
    progress('mix', 85);
    if (isVideo) {
      const out = path.join(outDir, stem + '.mp4');
      const mk = (vc) => ['-i', S.video, '-i', P('dub_mix.wav'), '-map', '0:v:0', '-map', '1:a:0', ...(S.keep_original ? ['-map', '0:a:0'] : []), ...vc, '-c:a', 'aac', '-b:a', '192k', '-t', total.toFixed(3),
        ...(S.keep_original ? ['-metadata:s:a:0', 'title=Dub', '-metadata:s:a:1', 'title=Original', '-disposition:a:1', '0'] : []), '-movflags', '+faststart', out];
      await writeVideo(mk);
      results.video = out;
    } else { const out = path.join(outDir, stem + '.m4a'); await ff(['-i', P('dub_mix.wav'), '-c:a', 'aac', '-b:a', '192k', out]); results.audio = out; }
  }
  await louder(P('voice_track.wav'), path.join(outDir, stem + '_voice.wav')); results.voice = path.join(outDir, stem + '_voice.wav');
  const ts = (t) => { const h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), s = t % 60; return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(Math.floor(s)).padStart(2, '0')},${String(Math.round((s - Math.floor(s)) * 1000) % 1000).padStart(3, '0')}`; };
  fs.writeFileSync(path.join(outDir, stem + '.srt'), sents.map((s, i) => `${i + 1}\n${ts(s.s)} --> ${ts(s.e)}\n${lines[i].text}\n`).join('\n'), 'utf8'); results.subtitles = path.join(outDir, stem + '.srt');

  // timing report from the placement (Gemini mode has no Whisper check)
  const ends = rows.map((r) => Math.abs(r.end_diff_ms)).sort((x, y) => x - y); const q = (p) => ends[Math.min(ends.length - 1, Math.floor(p * ends.length))] || 0;
  const sd = rows.map((r) => Math.abs(r.start_diff_ms)).sort((x, y) => x - y); const sq = (p) => sd[Math.min(sd.length - 1, Math.floor(p * sd.length))] || 0;
  const summary = { lines: rows.length, heard: rows.length, on_time: rows.filter((r) => r.ok).length, start_median_ms: sq(0.5), start_p95_ms: sq(0.95), end_median_ms: q(0.5), end_p95_ms: q(0.95), drift_ms_per_min: 0, start_tolerance_ms: 200, end_tolerance_ms: 300, checked: false };
  writeJ('timing_report.json', { summary, lines: rows }); fs.copyFileSync(P('timing_report.json'), path.join(outDir, stem + '_timing.json')); results.report = path.join(outDir, stem + '_timing.json');
  writeJ('sentences.json', sents); progress('verify', 100, 'timing report written');
  const tempos = lines.map((l) => l.tempo);
  const stats = { lines: lines.length, reworded: lines.filter((l) => l.round).length, respoken: lines.filter((l) => l.redo).length, speakers: new Set(sents.map((s) => s.spk)).size, max_tempo: Math.max(...tempos), min_tempo: Math.min(...tempos), mode: 'gemini' };
  Object.assign(state, { done: true, results, summary, stats }); saveState();
  emit({ event: 'done', results, summary, stats });
}

// Leave at once when finished: open connection timers kept this process alive for 2 minutes, and the app refused a new dub, Resume or an update.
const leave = (code) => process.stdout.write('\n', () => process.exit(code));
main().then(() => leave(0), (e) => { emit({ event: 'error', msg: clean(e.message || e), resumable: true }); leave(e instanceof QuotaError ? 3 : 1); });
