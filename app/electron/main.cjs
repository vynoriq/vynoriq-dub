/* Vynoriq Dub: Electron main process. Free app, no licence. Gemini mode sends the sound of the file and the text to
 * Google with the user's own key; the Best quality engine listens on this PC and sends only the text. The picture is never sent.
 * The updater asks vynoriq.com for the latest version number and sends nothing about the user or their files. */
const { app, BrowserWindow, dialog, ipcMain, Menu, session, shell, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');
const engine = require('./engine.cjs');
const { createUpdater } = require('./updater.cjs');

let win;
const VIDEO_EXT = ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', 'wmv', 'flv', 'mpg', 'mpeg', 'ts'];
const AUDIO_EXT = ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'wma'];

/* ---------- small stores in the user's profile ---------- */
const ud = () => app.getPath('userData');
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJson = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f + '.tmp', JSON.stringify(o, null, 1)); fs.renameSync(f + '.tmp', f); };
const settingsFile = () => path.join(ud(), 'settings.json');
const keyFile = () => path.join(ud(), 'gemini-key.bin');
const DEFAULTS = { target: 'ur', engine: '', voice: 'auto', outDir: '', keepOriginal: false, enginePath: '', uiLang: 'en' };
const getSettings = () => ({ ...DEFAULTS, ...readJson(settingsFile(), {}) });
function getKey() { try { return safeStorage.decryptString(fs.readFileSync(keyFile())); } catch { return ''; } }
function setKey(k) {
  k = String(k || '').trim();
  if (!k) { try { fs.unlinkSync(keyFile()); } catch { /* none */ } return false; }
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows encryption is not available, so the key cannot be stored safely.');
  fs.mkdirSync(ud(), { recursive: true }); fs.writeFileSync(keyFile(), safeStorage.encryptString(k)); return true;
}
const clean = (s, key) => (key ? String(s).split(key).join('***') : String(s));

async function testKey(key) {
  key = String(key || getKey()).trim(); if (!key) return { ok: false, error: 'No key saved yet.' };
  try {
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=5', { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(20000) });
    if (r.ok) return { ok: true };
    const j = await r.json().catch(() => ({}));
    return { ok: false, error: clean(j.error?.message || `HTTP ${r.status}`, key).slice(0, 200) };
  } catch (e) { return { ok: false, error: 'No internet connection to Google.' }; }
}

/* ---------- jobs ---------- */
const jobsDir = () => path.join(ud(), 'jobs');
let running = null; // { id, proc }
let starting = false; // a start is being prepared (the file is being read)

/* ---------- one-click update (shared file updater.cjs) ---------- */
let updater = null;
const longJob = () => (running || starting ? 'dub' : engine.installBusy() ? 'engine' : '');   // never update during these
const updStatus = () => ({ ...(updater ? updater.status() : { phase: 'idle', current: app.getVersion(), version: '', notes: '', size: 0, progress: 0, error: '', checked: 0, auto: true }), busy: longJob() });
const sendUpd = () => { if (win && !win.isDestroyed()) win.webContents.send('update-status', updStatus()); };
const updating = () => ['installing', 'closing'].includes(updater?.status().phase);
/* The window stores its choices and answers; no answer in 5 seconds means not saved. */
function askWindowToSave() {
  return new Promise((res) => {
    if (!win || win.isDestroyed()) return res(false);
    const id = Math.random().toString(36).slice(2);
    const end = (v) => { clearTimeout(tm); ipcMain.off('update-saved', on); session.defaultSession.flushStorageData(); res(v); };   // true, false (no answer) or 'key' (typed but not saved)
    const on = (e, rid, ok) => { if (e.sender === win.webContents && rid === id) end(ok === true || 'key'); };
    const tm = setTimeout(() => end(false), 5000);
    ipcMain.on('update-saved', on); win.webContents.send('update-save', id);
  });
}
function setupUpdater() {
  updater = createUpdater({
    product: 'dub', current: app.getVersion(), dir: ud(), publicKey: fs.readFileSync(path.join(__dirname, 'update-public.pem'), 'utf8'),
    onChange: sendUpd,
    beforeInstall: async () => {
      const wait = { dub: 'You can update when the dub is finished.', engine: 'You can update when the engine download is finished.' };
      if (longJob()) return wait[longJob()];
      const saved = await askWindowToSave();
      if (longJob()) return wait[longJob()];   // no dub is running from here on, so no engine process is left either
      return saved === 'key' ? 'You typed a Gemini key but have not saved it. Save it or clear the box, then click Update now again.' : saved;
    },
    quit: () => { app.isQuitting = true; app.quit(); },
  });
  if (app.isPackaged) updater.start();
}

function listJobs() {
  if (!fs.existsSync(jobsDir())) return [];
  return fs.readdirSync(jobsDir()).map((id) => {
    const meta = readJson(path.join(jobsDir(), id, 'meta.json'), null); if (!meta) return null;
    const st = readJson(path.join(jobsDir(), id, 'job.json'), {});
    return { id, ...meta, done: !!st.done, results: st.results || null, summary: st.summary || null, stats: st.stats || null, running: running?.id === id };
  }).filter(Boolean).sort((a, b) => String(b.created).localeCompare(String(a.created)));
}

function jobDetail(id) {
  const d = path.join(jobsDir(), id); if (!/^[\w-]+$/.test(id) || !fs.existsSync(d)) return null;
  const sents = readJson(path.join(d, 'sentences.json'), []); const lines = readJson(path.join(d, 'lines.json'), []);
  const rep = readJson(path.join(d, 'timing_report.json'), null); const meta = readJson(path.join(d, 'meta.json'), {}); const st = readJson(path.join(d, 'job.json'), {});
  return { id, meta, state: st, report: rep, rows: sents.map((s, i) => ({ id: i, s: s.s, e: s.e, spk: s.spk ?? 0, src: s.text, dub: lines[i]?.text || '', tempo: lines[i]?.tempo ?? null, forced: !!lines[i]?.forced, reworded: lines[i]?.round || 0 })) };
}

async function startJob(opts, resumeId) {
  if (updating()) return { ok: false, error: 'An update is being installed. Start the dub when the app opens again.' };
  if (starting) return { ok: false, error: 'A dub is already running. Wait for it or stop it first.' };
  starting = true;
  try { return await beginJob(opts, resumeId); } finally { starting = false; sendUpd(); }
}
async function beginJob(opts, resumeId) {
  if (running) return { ok: false, error: 'A dub is already running. Wait for it or stop it first.' };
  const eng = engine.locate(getSettings().enginePath);
  // no engine downloaded: Gemini voices still work (Gemini mode); the Local voice needs its download
  const engineName = resumeId ? readJson(path.join(jobsDir(), resumeId, 'meta.json'), {}).engine : opts.engine;
  const geminiMode = !eng.ok;
  if (geminiMode && !/^gemini/.test(engineName || '')) return { ok: false, error: 'The Local voice needs the Best quality download. Open Settings, or choose Gemini Live.' };
  let id = resumeId; let meta;
  if (resumeId) {
    meta = readJson(path.join(jobsDir(), id, 'meta.json'), null); if (!meta) return { ok: false, error: 'This job was not found.' };
  } else {
    const info = await engine.probe(eng.ok ? eng : null, opts.video);
    if (!info.ok) return { ok: false, error: info.error };
    if (!info.audio) return { ok: false, error: 'This file has no sound to dub.' };
    id = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) + '-' + Math.random().toString(36).slice(2, 6);
    meta = { created: new Date().toISOString(), video: opts.video, name: path.basename(opts.video), duration: info.duration, width: info.width, height: info.height, isAudio: !!info.isAudio, ...opts };
    writeJson(path.join(jobsDir(), id, 'meta.json'), meta);
  }
  const key = getKey();
  if (!key) return { ok: false, error: 'Add your free Gemini API key in Settings first (it translates the lines).' };
  const S = getSettings();
  const outDir = meta.outDir || S.outDir || path.dirname(meta.video);
  const voices = {}; // per speaker: clone or a ready voice
  const nSpk = Math.max(1, Number(meta.nSpeakers) || 1);
  // 'auto' (default): the engine gives each speaker a man's or woman's voice like the original. A picked voice is
  // used for the first (main) speaker; the others stay automatic.
  if (!meta.clone && meta.voice && meta.voice !== 'auto') voices['0'] = meta.voice;
  const settings = { video: meta.video, out_dir: outDir, job_dir: path.join(jobsDir(), id), target: meta.target, engine: meta.engine, clone: !!meta.clone, voices: meta.clone ? {} : voices, n_speakers: meta.nSpeakers === 'auto' ? 0 : nSpk, source_lang: meta.sourceLang || null, keep_original: !!meta.keepOriginal, voice_only: !!meta.voiceOnly };
  const sp = path.join(jobsDir(), id, 'settings.json'); writeJson(sp, settings);
  let ended = '';
  const proc = (geminiMode ? engine.runGemini.bind(null) : engine.run.bind(null, eng))(sp, key, (ev) => {
    if ((ev.event === 'done' || ev.event === 'error') && !ended) { ended = ev.event; setTimeout(() => { if (running?.proc === proc) engine.kill(proc); }, 8000); }   // a finished engine that does not close by itself is ended
    if (win) win.webContents.send('job-event', { id, ...ev });
  }, (code, tail) => {
    if (ended === 'done') code = 0;
    running = null; sendUpd();
    if (win) win.webContents.send('job-exit', { id, code, tail: clean(tail, key).slice(-1500) });
  });
  running = { id, proc };
  return { ok: true, id };
}

/* ---------- window ---------- */
function createWindow() {
  win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 1000, minHeight: 640, backgroundColor: '#07080d', show: false, titleBarStyle: 'hidden', titleBarOverlay: { color: '#08090e', symbolColor: '#c2c7d4', height: 42 }, title: 'Vynoriq Dub',
    icon: path.join(__dirname, '..', 'build', 'icon.ico'),
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false },
  });
  win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  win.once('ready-to-show', () => win.show());
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\/(vynoriq\.com|aistudio\.google\.com)\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('close', (e) => {
    if (running && !app.isQuitting) {
      const c = dialog.showMessageBoxSync(win, { type: 'question', buttons: ['Keep dubbing', 'Stop and close'], defaultId: 0, cancelId: 0, message: 'A dub is still running.', detail: 'If you close now it stops. You can resume it later from My dubs.' });
      if (c === 0) { e.preventDefault(); return; }
      engine.kill(running.proc);
    }
  });
}

function menu() {
  const send = (ch) => () => win && win.webContents.send(ch);
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'File', submenu: [{ label: 'Choose a video or audio file…', accelerator: 'CmdOrCtrl+O', click: send('menu-open') }, { type: 'separator' }, { role: 'quit', label: 'Exit' }] },
    { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: 'View', submenu: [{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }] },
    { label: 'Help', submenu: [{ label: 'About Vynoriq Dub', click: send('menu-about') }, { label: 'Contact support', click: () => shell.openExternal('https://vynoriq.com/contact-us') }] },
  ]));
}

const firstCopy = app.requestSingleInstanceLock(); if (!firstCopy) app.exit(0);   // a second copy must never open a window or an updater
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.on('before-quit', () => { app.isQuitting = true; if (running) engine.kill(running.proc); });
// Windows sometimes kept the closed app alive for 20 seconds, which holds up an update or a quick restart. Settings and jobs are already on disk here.
const endNow = () => process.kill(process.pid, 'SIGKILL');
app.on('will-quit', () => { session.defaultSession.flushStorageData(); setTimeout(endNow, 1500); });
app.on('quit', endNow);

app.whenReady().then(() => {
  if (!firstCopy) return;
  // the window itself never talks to the internet; only this process does (Gemini key test, engine download)
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (_d, cb) => cb({ cancel: true }));
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));

  ipcMain.handle('pick-video', async () => {
    if (process.env.VDUB_TEST_PICK) return videoInfo(process.env.VDUB_TEST_PICK);   // automated screenshot/UI tests only
    const r = await dialog.showOpenDialog(win, { title: 'Choose a video or audio file to dub', properties: ['openFile'], filters: [{ name: 'Video or audio', extensions: [...VIDEO_EXT, ...AUDIO_EXT] }, { name: 'Videos', extensions: VIDEO_EXT }, { name: 'Audio', extensions: AUDIO_EXT }] });
    if (r.canceled || !r.filePaths[0]) return null;
    return videoInfo(r.filePaths[0]);
  });
  ipcMain.handle('video-info', (_e, p) => videoInfo(String(p || '')));
  ipcMain.handle('pick-folder', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Where should the dubbed files go?', properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('settings-get', () => ({ ...getSettings(), hasKey: !!getKey(), encryption: safeStorage.isEncryptionAvailable() }));
  ipcMain.handle('settings-set', (_e, patch) => { const allowed = Object.keys(DEFAULTS); const s = getSettings(); for (const k of allowed) if (patch && k in patch) s[k] = patch[k]; writeJson(settingsFile(), s); return s; });
  ipcMain.handle('key-set', (_e, k) => { try { return { ok: true, has: setKey(k) }; } catch (e) { return { ok: false, error: e.message }; } });
  ipcMain.handle('key-test', (_e, k) => testKey(k));
  ipcMain.handle('engine-status', () => engine.status(getSettings().enginePath));
  ipcMain.handle('engine-install', () => engineJob(() => engine.install((ev) => win && win.webContents.send('engine-event', ev))));
  ipcMain.handle('engine-install-voice', () => engineJob(() => engine.installVoice((ev) => win && win.webContents.send('engine-event', ev), getSettings().enginePath)));
  ipcMain.handle('engine-cancel', () => engine.cancelInstall());
  ipcMain.handle('jobs-list', () => listJobs());
  ipcMain.handle('job-detail', (_e, id) => jobDetail(String(id)));
  ipcMain.handle('job-start', (_e, opts) => startJob(opts || {}, null));
  ipcMain.handle('job-resume', (_e, id) => startJob({}, String(id)));
  ipcMain.handle('job-stop', () => { if (running) { engine.kill(running.proc); return true; } return false; });
  ipcMain.handle('job-delete', (_e, id) => { id = String(id); if (!/^[\w-]+$/.test(id) || running?.id === id) return false; fs.rmSync(path.join(jobsDir(), id), { recursive: true, force: true }); return true; });
  ipcMain.handle('running', () => running?.id || null);
  ipcMain.handle('open-path', async (_e, p) => { p = String(p || ''); if (!fs.existsSync(p)) return false; if (/\.(exe|bat|cmd|ps1|vbs|js|msi|lnk)$/i.test(p)) { shell.showItemInFolder(p); return true; } return !(await shell.openPath(p)); });
  ipcMain.handle('show-path', (_e, p) => { p = String(p || ''); if (fs.existsSync(p)) shell.showItemInFolder(p); return true; });
  ipcMain.handle('open-site', (_e, url) => { if (/^https:\/\/(vynoriq\.com|aistudio\.google\.com)\//.test(url)) shell.openExternal(url); });
  ipcMain.handle('update-get', () => updStatus());
  ipcMain.handle('update-check', async () => { await updater?.check(); return updStatus(); });
  ipcMain.handle('update-install', async () => { if (!longJob()) await updater?.install(); return updStatus(); });
  ipcMain.handle('update-auto', (_e, v) => { updater?.setAuto(v === true); return updStatus(); });
  ipcMain.handle('app-info', () => ({ version: app.getVersion() }));
  ipcMain.handle('open-licences', async () => !(await shell.openPath(app.isPackaged ? path.join(process.resourcesPath, 'licences') : path.join(__dirname, '..', 'licences'))));
  menu(); createWindow(); setupUpdater();
});
app.on('window-all-closed', () => app.quit());

async function engineJob(fn) {
  if (updating()) return { ok: false, error: 'An update is being installed. Please try again when the app opens again.' };
  const p = fn(); sendUpd();
  try { return await p; } finally { sendUpd(); }
}

async function videoInfo(p) {
  if (!p || !fs.existsSync(p)) return { ok: false, error: 'File not found.' };
  const eng = engine.locate(getSettings().enginePath);
  const info = await engine.probe(eng.ok ? eng : null, p);
  return { path: p, name: path.basename(p), size: fs.statSync(p).size, ...info };
}
