/* The local AI engine: Python + GPU models in the user's profile (installed once, on first use), and the
 * Python code that ships with the app (resources/engine). Every engine run is one child process that prints
 * one JSON event per line. */
const { app } = require('electron');
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PY_VER = '3.12.10';
const PY_ZIP = `https://www.python.org/ftp/python/${PY_VER}/python-${PY_VER}-embed-amd64.zip`;
const GET_PIP = 'https://bootstrap.pypa.io/get-pip.py';
const FF_ZIP = 'https://github.com/GyanD/codexffmpeg/releases/download/9.0.2/ffmpeg-9.0.2-full_build.zip';
const TORCH_INDEX = (v) => `https://download.pytorch.org/whl/${v}`;

const codeDir = () => (app.isPackaged ? path.join(process.resourcesPath, 'engine') : path.join(__dirname, '..', '..', 'engine'));
// ffmpeg shipped inside the installer (LGPL build) so Gemini mode works with no download at all
const vendorFF = () => { const d = app.isPackaged ? path.join(process.resourcesPath, 'ffmpeg') : path.join(__dirname, '..', 'vendor', 'ffmpeg');
  const f = path.join(d, 'ffmpeg.exe'); return fs.existsSync(f) ? { ffmpeg: f, ffprobe: path.join(d, 'ffprobe.exe') } : { ffmpeg: which('ffmpeg.exe'), ffprobe: which('ffprobe.exe') }; };
const defaultHome = () => path.join(process.env.LOCALAPPDATA || os.homedir(), 'Vynoriq Dub', 'engine');

// Windows' own tar (bsdtar). A Git/MSYS tar earlier in PATH reads "D:\..." as a remote host and fails.
const TAR = (() => { const t = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'); return fs.existsSync(t) ? t : 'tar'; })();

function which(exe) {
  for (const d of String(process.env.PATH || '').split(path.delimiter)) { const p = path.join(d, exe); if (d && fs.existsSync(p)) return p; }
  return '';
}

/** Find python + ffmpeg. Order: setting → installed home → (developer PC only) the project's .venv. */
function locate(customHome) {
  const homes = [customHome, defaultHome()].filter(Boolean);
  for (const home of homes) {
    const py = path.join(home, 'python', 'python.exe');
    const ff = path.join(home, 'bin', 'ffmpeg.exe');
    if (fs.existsSync(py) && fs.existsSync(ff) && fs.existsSync(path.join(home, 'ready.json'))) {
      return { ok: true, home, python: py, ffmpeg: ff, ffprobe: path.join(home, 'bin', 'ffprobe.exe'), models: path.join(home, 'models'), code: codeDir() };
    }
  }
  if (!app.isPackaged) {
    const py = path.join(codeDir(), '.venv', 'Scripts', 'python.exe'); const ff = which('ffmpeg.exe');
    if (fs.existsSync(py) && ff) return { ok: true, home: path.join(codeDir(), '.venv'), python: py, ffmpeg: ff, ffprobe: which('ffprobe.exe'), models: '', code: codeDir(), dev: true };
  }
  return { ok: false, home: homes[0] || defaultHome(), code: codeDir() };
}

/** NVIDIA card (if any) from nvidia-smi: name, VRAM GB, compute capability, driver major. Cached. */
let gpuCache = null;
function gpuInfo() {
  if (gpuCache) return gpuCache;
  gpuCache = { nvidia: false, name: '', vram: 0, cc: 0, driver: 0 };
  try {
    const out = require('child_process').execFileSync('nvidia-smi', ['--query-gpu=name,memory.total,compute_cap,driver_version', '--format=csv,noheader,nounits'], { windowsHide: true, timeout: 8000 }).toString().trim().split(/\r?\n/)[0];
    const [name, mem, cc, drv] = out.split(',').map((x) => x.trim());
    gpuCache = { nvidia: true, name, vram: Math.round(Number(mem) / 1024 * 10) / 10, cc: Number(cc) || 0, driver: parseFloat(drv) || 0 };
  } catch { /* no NVIDIA card or no driver: AMD, Intel, old laptop -> CPU */ }
  return gpuCache;
}
/** What this PC can run: PyTorch build to install, whether the local voice is worth it, download size. */
function plan() {
  const g = process.env.VDUB_FORCE_CPU === '1' ? { nvidia: false, name: '', vram: 0, cc: 0, driver: 0 } : gpuInfo();   // test: act like a PC with no NVIDIA card
  let torch = 'cpu';
  if (g.nvidia && g.cc >= 7.5 && g.driver >= 570) torch = 'cu128';           // RTX 20xx and newer, new driver
  else if (g.nvidia && g.cc >= 5.0 && g.driver >= 528) torch = 'cu126';      // older cards / older drivers
  const gpu = torch !== 'cpu';
  const tier = !gpu ? 'cpu' : g.vram >= 10 ? 'gpu_big' : g.vram >= 6 ? 'gpu_mid' : g.vram >= 3.5 ? 'gpu_small' : 'cpu';
  // First install = small (Gemini voices); the Local voice (VoxCPM2) is a separate, later download,
  // offered only on a 6 GB+ NVIDIA card. Below 8 GB it is allowed with a "may be slow" note.
  const localVoiceOk = tier === 'gpu_big' || tier === 'gpu_mid';
  const gb = (gpu ? 3.2 : 0.3) + 0.9 + 0.3 + (tier === 'cpu' ? 1.8 : 4.6);
  return { torch: tier === 'cpu' ? 'cpu' : torch, tier, localVoiceOk, smallCard: localVoiceOk && g.vram < 8, voiceGb: 5, downloadGb: Math.round(gb), gpu: g };
}

function status(customHome) {
  const e = locate(customHome);
  const ready = e.ok && !e.dev ? (() => { try { return JSON.parse(fs.readFileSync(path.join(e.home, 'ready.json'), 'utf8')); } catch { return {}; } })() : {};
  const p = plan();
  return { installed: e.ok, dev: !!e.dev, home: e.home, gpu: ready.gpu || p.gpu.name, vram: ready.vram || p.gpu.vram, tier: ready.tier || p.tier,
    localVoice: e.dev ? true : ready.localVoice === true, localVoiceOk: p.localVoiceOk, smallCard: p.smallCard, voiceGb: p.voiceGb,
    downloadGb: p.downloadGb, installing: !!installing };
}

function envFor(e, key) {
  const env = { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', VDUB_FFMPEG: e.ffmpeg || '', VDUB_FFPROBE: e.ffprobe || '' };
  if (e.models) { env.HF_HOME = path.join(e.models, 'hf'); env.TORCH_HOME = path.join(e.models, 'torch'); env.VDUB_MODELS = e.models; }
  if (key) env.VDUB_GEMINI_KEY = key; else delete env.VDUB_GEMINI_KEY;
  return env;
}

function probe(e, file) {
  return new Promise((res) => {
    const fp = e?.ffprobe || vendorFF().ffprobe;
    if (!fp) return res({ ok: false, error: 'A part of Vynoriq Dub is missing. Please install the app again.' });
    execFile(fp, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { windowsHide: true, maxBuffer: 8 << 20 }, (err, out) => {
      if (err) return res({ ok: false, error: 'This file could not be read as a video or audio file.' });
      try {
        const j = JSON.parse(out);
        const v = j.streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic); // cover art of an MP3 is not a video
        const a = j.streams.find((s) => s.codec_type === 'audio');
        res({ ok: !!(v || a), error: v || a ? '' : 'No sound or picture found in this file.', duration: Number(j.format.duration) || 0, width: v?.width || 0, height: v?.height || 0, audio: !!a, isAudio: !v, vcodec: v?.codec_name || '' });
      } catch { res({ ok: false, error: 'This file could not be read as a video or audio file.' }); }
    });
  });
}

/** Gemini mode (no engine): the same job, run by gemini_mode.cjs inside Electron's own Node. */
function runGemini(settingsPath, key, onEvent, onExit) {
  const v = vendorFF();
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', VDUB_GEMINI_KEY: key, VDUB_FFMPEG: v.ffmpeg, VDUB_FFPROBE: v.ffprobe };
  return attach(spawn(process.execPath, [path.join(__dirname, 'gemini_mode.cjs').replace('app.asar' + path.sep, 'app.asar.unpacked' + path.sep), settingsPath], { env, windowsHide: true, cwd: path.dirname(settingsPath) }), onEvent, onExit);
}

/** Runs one dub job. onEvent gets parsed JSON lines; onExit(code, stderrTail). */
function run(e, settingsPath, key, onEvent, onExit) {
  return attach(spawn(e.python, ['-I', '-u', path.join(e.code, 'dub.py'), settingsPath], { env: envFor(e, key), windowsHide: true, cwd: path.dirname(settingsPath) }), onEvent, onExit);
}

function attach(proc, onEvent, onExit) {
  let buf = ''; let tail = '';
  proc.stdout.setEncoding('utf8'); proc.stderr.setEncoding('utf8');
  proc.stdout.on('data', (d) => {
    buf += d; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      try { onEvent(JSON.parse(line)); } catch { onEvent({ event: 'log', msg: line.slice(0, 300) }); }
    }
  });
  proc.stderr.on('data', (d) => { tail = (tail + d).slice(-6000); });
  proc.on('close', (code) => onExit(code, tail));
  proc.on('error', (err) => onExit(-1, String(err)));
  return proc;
}

function kill(proc) {
  if (!proc || proc.exitCode !== null) return;
  try { execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }); } catch { proc.kill(); }
}

/* ---------- first-run install ---------- */
let installing = null;

async function download(url, dest, onPct) {
  const r = await fetch(url, { redirect: 'follow', signal: installing?.abort.signal });
  if (!r.ok || !r.body) throw new Error(`Download failed (${r.status}) for ${path.basename(dest)}`);
  const total = Number(r.headers.get('content-length')) || 0; let got = 0;
  const tmp = dest + '.part'; const f = fs.createWriteStream(tmp);
  for await (const chunk of r.body) { got += chunk.length; if (!f.write(chunk)) await new Promise((ok) => f.once('drain', ok)); if (total) onPct(got / total); }
  await new Promise((ok, bad) => f.end((err) => (err ? bad(err) : ok())));
  fs.renameSync(tmp, dest);
}

function sh(cmd, args, opts, onLine) {
  return new Promise((res, rej) => {
    const p = spawn(cmd, args, { windowsHide: true, ...opts });
    installing.proc = p; let tail = '';
    const take = (d) => { const s = String(d); tail = (tail + s).slice(-4000); for (const l of s.split(/\r?\n/)) if (l.trim()) onLine?.(l.trim()); };
    p.stdout?.on('data', take); p.stderr?.on('data', take);
    p.on('close', (c) => (c === 0 ? res() : rej(new Error(`${path.basename(cmd)} failed: ${tail.slice(-500)}`))));
    p.on('error', rej);
  });
}

async function install(send, customHome) {
  if (installing) return { ok: false, error: 'Already installing.' };
  installing = { abort: new AbortController(), proc: null };
  const home = customHome || defaultHome(); const py = path.join(home, 'python'); const bin = path.join(home, 'bin'); const dl = path.join(home, 'downloads');
  const step = (n, label, pct = 0, msg = '') => send({ step: n, label, pct: Math.round(pct * 1000) / 10, msg });
  try {
    for (const d of [home, py, bin, dl]) fs.mkdirSync(d, { recursive: true });
    const hadVoice = (() => { try { return JSON.parse(fs.readFileSync(path.join(home, 'ready.json'), 'utf8')).localVoice === true; } catch { return false; } })();
    fs.rmSync(path.join(home, 'ready.json'), { force: true });
    // 1. Python
    if (!fs.existsSync(path.join(py, 'python.exe'))) {
      const z = path.join(dl, 'python.zip');
      if (!fs.existsSync(z)) await download(PY_ZIP, z, (p) => step(1, 'Python', p));
      await sh(TAR, ['-xf', z, '-C', py], {});
    }
    const pth = fs.readdirSync(py).find((f) => /\._pth$/.test(f));
    if (pth) fs.writeFileSync(path.join(py, pth), `python312.zip\n.\nLib\\site-packages\nimport site\n`);
    step(1, 'Python', 1);
    // 2. pip
    if (!fs.existsSync(path.join(py, 'Scripts', 'pip.exe'))) {
      const gp = path.join(dl, 'get-pip.py');
      if (!fs.existsSync(gp)) await download(GET_PIP, gp, () => {});
      await sh(path.join(py, 'python.exe'), [gp, '--no-warn-script-location'], {}, (l) => step(2, 'Installer tools', 0.5, l));
    }
    step(2, 'Installer tools', 1);
    // 3. PyTorch with GPU support (the biggest download, ~3 GB)
    const pip = (args, n, label) => sh(path.join(py, 'python.exe'), ['-m', 'pip', 'install', '--no-warn-script-location', '--progress-bar', 'off', ...args], { env: { ...process.env, PIP_DISABLE_PIP_VERSION_CHECK: '1' } }, (l) => step(n, label, 0.5, l.slice(0, 160)));
    const P = plan();
    await pip(['torch==2.11.0', 'torchaudio==2.11.0', '--index-url', TORCH_INDEX(P.torch)], 3, P.torch === 'cpu' ? 'AI engine (PyTorch for the processor)' : 'GPU engine (PyTorch, about 3 GB)');
    step(3, 'AI engine', 1);
    // 4. the rest of the Python packages
    await pip(['-r', path.join(codeDir(), 'requirements.txt')], 4, 'Speech and voice packages');
    if (hadVoice) await pip(['-r', path.join(codeDir(), 'requirements_voice.txt')], 4, 'Local voice packages');   // repair keeps it
    step(4, 'Speech and voice packages', 1);
    // 5. ffmpeg
    if (!fs.existsSync(path.join(bin, 'ffmpeg.exe'))) {
      const z = path.join(dl, 'ffmpeg.zip');
      if (!fs.existsSync(z)) await download(FF_ZIP, z, (p) => step(5, 'Video tools (ffmpeg)', p));
      const x = path.join(dl, 'ffx'); fs.rmSync(x, { recursive: true, force: true }); fs.mkdirSync(x);
      await sh(TAR, ['-xf', z, '-C', x], {});
      const inner = fs.readdirSync(x).map((d) => path.join(x, d, 'bin')).find((d) => fs.existsSync(path.join(d, 'ffmpeg.exe')));
      if (!inner) throw new Error('ffmpeg download was not complete.');
      for (const f of ['ffmpeg.exe', 'ffprobe.exe']) fs.copyFileSync(path.join(inner, f), path.join(bin, f));
      fs.rmSync(x, { recursive: true, force: true });
    }
    step(5, 'Video tools (ffmpeg)', 1);
    // 6. AI models (Whisper, voice separation, speaker prints, VoxCPM2) + a GPU check
    const models = path.join(home, 'models');
    await sh(path.join(py, 'python.exe'), ['-I', '-u', path.join(codeDir(), 'setup_engine.py'), home, hadVoice ? 'with-voice' : 'no-voice'], { env: envFor({ models, ffmpeg: path.join(bin, 'ffmpeg.exe'), ffprobe: path.join(bin, 'ffprobe.exe') }) }, (l) => {
      try { const j = JSON.parse(l); if (j.event === 'progress') step(6, 'AI models', j.pct / 100, j.msg); } catch { /* pip noise */ }
    });
    step(6, 'AI models', 1);
    fs.rmSync(dl, { recursive: true, force: true });
    installing = null;
    return { ok: true, ...status(customHome || '') };
  } catch (e) {
    const cancelled = installing?.abort.signal.aborted; installing = null;
    return { ok: false, error: cancelled ? 'Install stopped. Press Install again to continue where it stopped.' : String(e.message || e) };
  }
}

/** Later, on the user's request: download the Local voice (VoxCPM2, ~5 GB) into the installed engine. */
async function installVoice(send, customHome) {
  if (installing) return { ok: false, error: 'Already installing.' };
  const e = locate(customHome || '');
  if (!e.ok || e.dev) return { ok: false, error: 'Install the AI engine first.' };
  installing = { abort: new AbortController(), proc: null };
  try {
    send({ step: 1, label: 'Local voice', pct: 2, msg: 'Local voice packages', voice: true });
    await sh(e.python, ['-m', 'pip', 'install', '--no-warn-script-location', '--progress-bar', 'off', '-r', path.join(codeDir(), 'requirements_voice.txt')], { env: { ...process.env, PIP_DISABLE_PIP_VERSION_CHECK: '1' } }, (l) => send({ step: 1, label: 'Local voice', pct: 5, msg: l.slice(0, 160), voice: true }));
    await sh(e.python, ['-I', '-u', path.join(codeDir(), 'setup_engine.py'), e.home, 'voice-only'], { env: envFor(e) }, (l) => {
      try { const j = JSON.parse(l); if (j.event === 'progress') send({ step: 1, label: 'Local voice', pct: Math.round(j.pct * 10) / 10, msg: j.msg, voice: true }); } catch { /* noise */ }
    });
    installing = null;
    return { ok: true, ...status('') };
  } catch (err) {
    const cancelled = installing?.abort.signal.aborted; installing = null;
    return { ok: false, error: cancelled ? 'Download stopped. Press it again to continue.' : String(err.message || err) };
  }
}

function cancelInstall() { if (!installing) return false; installing.abort.abort(); kill(installing.proc); return true; }

module.exports = { locate, status, plan, gpuInfo, probe, run, runGemini, vendorFF, kill, install, installVoice, installBusy: () => !!installing, cancelInstall, defaultHome };
