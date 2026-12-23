import '@fontsource-variable/inter';
import '../../../desktop/shared/ui.css';
import './dub.css';
import { icon, E, sidebar, pageHead, toast, type NavSection } from '../../../desktop/shared/ui';
import { LANGS, VOICES, ENGINES, STAGES, langOk, fmtTime, fmtSize } from './data';
import { t, setUiLang, uiLang, type UiLang } from './i18n';

/* ---------- bridge ---------- */
interface Media { ok: boolean; error?: string; path: string; name: string; size: number; duration: number; width: number; height: number; audio: boolean; isAudio?: boolean }
interface Settings { target: string; engine: string; voice: string; outDir: string; keepOriginal: boolean; enginePath: string; uiLang: UiLang; hasKey: boolean; encryption: boolean }
interface EngineStatus { installed: boolean; dev: boolean; home: string; gpu: string; vram: number; tier: string; localVoice: boolean; localVoiceOk: boolean; smallCard: boolean; voiceGb: number; downloadGb: number; installing: boolean }
interface Summary { lines: number; heard: number; on_time: number; start_median_ms: number; start_p95_ms: number; end_median_ms: number; end_p95_ms: number; drift_ms_per_min: number; start_tolerance_ms: number; end_tolerance_ms: number }
interface Stats { lines: number; reworded: number; respoken: number; speakers: number; max_tempo: number; min_tempo: number }
interface JobItem { id: string; name: string; created: string; target: string; engine: string; duration: number; done: boolean; running: boolean; results: Record<string, string> | null; summary: Summary | null; stats: Stats | null; video: string; isAudio?: boolean }
interface Row { id: number; s: number; e: number; spk: number; src: string; dub: string; tempo: number | null; forced: boolean; reworded: number }
interface RepLine { id: number; found: boolean; start_diff_ms?: number; end_diff_ms?: number; ok?: boolean }
interface Detail { id: string; meta: JobItem; state: { done?: boolean; results?: Record<string, string>; summary?: Summary; stats?: Stats }; report: { summary: Summary; lines: RepLine[] } | null; rows: Row[] }
interface Upd { phase: 'idle' | 'checking' | 'latest' | 'available' | 'downloading' | 'installing' | 'closing'; current: string; version: string; notes: string; size: number; progress: number; error: string; checked: number; auto: boolean; busy: '' | 'dub' | 'engine' }
interface Bridge {
  update(): Promise<Upd>; updateCheck(): Promise<Upd>; updateInstall(): Promise<Upd>; updateAuto(v: boolean): Promise<Upd>; updateSaved(id: string, ok: boolean): void;
  pickVideo(): Promise<Media | null>; videoInfo(p: string): Promise<Media>; pickFolder(): Promise<string | null>;
  settings(): Promise<Settings>; saveSettings(p: Partial<Settings>): Promise<Settings>; setKey(k: string): Promise<{ ok: boolean; error?: string }>; testKey(k?: string): Promise<{ ok: boolean; error?: string }>;
  engineStatus(): Promise<EngineStatus>; engineInstall(): Promise<{ ok: boolean; error?: string }>; engineInstallVoice(): Promise<{ ok: boolean; error?: string }>; engineCancel(): Promise<boolean>;
  jobs(): Promise<JobItem[]>; job(id: string): Promise<Detail | null>; start(o: object): Promise<{ ok: boolean; id?: string; error?: string }>; resume(id: string): Promise<{ ok: boolean; id?: string; error?: string }>;
  stop(): Promise<boolean>; remove(id: string): Promise<boolean>; running(): Promise<string | null>;
  openPath(p: string): Promise<boolean>; showPath(p: string): Promise<boolean>; appInfo(): Promise<{ version: string }>; openLicences(): Promise<boolean>; openSite(u: string): void;
  filePath(f: File): string; on(ch: string, fn: (d: any) => void): void;
}
const vy = (window as unknown as { vy: Bridge }).vy;

/* ---------- state ---------- */
const S = {
  view: 'dub', version: '', techOpen: false, settings: null as Settings | null, eng: null as EngineStatus | null,
  media: null as Media | null, form: { target: 'ur', engine: 'voxcpm', voice: 'auto', clone: false, rights: false, nSpeakers: 'auto', voiceOnly: false, keepOriginal: false, outDir: '' },
  run: { id: '', stages: {} as Record<string, number>, msg: '', log: [] as string[], error: '', started: 0, gem: true },
  upd: null as Upd | null, updLater: '', updAsked: false, updMine: false,   // updMine: the user started the last check, so its error may be shown
  jobs: [] as JobItem[], detail: null as Detail | null, install: { step: 0, label: '', pct: 0, msg: '', error: '' }, vinst: { on: false, pct: 0, msg: '', error: '' },
};
const root = document.getElementById('root')!;
const engLabel = (k: string) => t(ENGINES.find((e) => e.key === k)?.label || k);
/* language names in the app's own language (Windows knows them all) */
const langName = (c: string) => { try { const n = uiLang() === 'en' ? '' : new Intl.DisplayNames([uiLang()], { type: 'language' }).of(c); if (n && n !== c) return n; } catch { /* English name below */ } return LANGS.find((l) => l.code === c)?.name || c; };
/* messages from the engine come in English: show them in the app's language when we have them */
const tm2 = (m: string) => { const x = m.match(/^(\d+) line\(s\) could not be voiced/); return x ? t('{0} line(s) could not be voiced. Press Resume to try again.', x[1]!) : /^Gemini did not translate line/.test(m) ? t('Gemini left out a line. Press Resume to try again.') : t(m); };
const ltr = (s: string | number) => `<bdi dir="ltr">${s}</bdi>`;

/* our own confirm dialog (translated buttons) */
function ask(title: string, message: string, ok: string, danger = false): Promise<boolean> {
  return new Promise((res) => {
    const bg = document.createElement('div'); bg.className = 'modal-bg';
    bg.innerHTML = `<div class="modal" role="dialog" aria-modal="true"><h4>${icon(danger ? 'alert' : 'info', 20)}${E(title)}</h4><p>${E(message)}</p><div class="row"><button class="btn ghost" data-a="0">${t('Cancel')}</button><button class="btn ${danger ? 'danger' : ''}" data-a="1">${E(ok)}</button></div></div>`;
    const done = (v: boolean) => { bg.remove(); document.removeEventListener('keydown', key); res(v); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') done(false); if (e.key === 'Enter') done(true); };
    bg.onclick = (e) => { const a = (e.target as HTMLElement).closest('[data-a]') as HTMLElement | null; if (a) done(a.dataset.a === '1'); else if (e.target === bg) done(false); };
    document.addEventListener('keydown', key); document.body.append(bg); (bg.querySelector('[data-a="1"]') as HTMLButtonElement).focus();
  });
}

/* ---------- frame ---------- */
function frame(body: string) {
  const sections: NavSection[] = [
    { title: t('Dub'), items: [{ key: 'dub', label: t('New dub'), icon: 'plus' }, { key: 'progress', label: t('Now dubbing'), icon: 'clock', disabled: !S.run.id }, { key: 'jobs', label: t('My dubs'), icon: 'layers' }] },
    { title: t('App'), items: [{ key: 'settings', label: t('Settings'), icon: 'settings' }, { key: 'about', label: t('About'), icon: 'info' }] },
  ];
  const hw = S.eng ? `<div class="hwchip"><bdi>${E((S.eng.gpu || 'CPU').replace('NVIDIA ', ''))}${S.eng.vram ? ` · ${Math.round(S.eng.vram)} GB` : ''}</bdi></div>` : '';
  root.innerHTML = `<header class="tbar"><div class="appmark"><img src="./logo.png" alt="">Vynoriq Dub</div>
    </header>
    ${sidebar(sections, S.view, `<div class="sidefoot">${hw}</div>`)}<main class="main"><div class="view"><div id="updbar"></div>${body}</div></main>`;
  drawUpd();
  root.querySelectorAll<HTMLButtonElement>('.nv').forEach((b) => (b.onclick = () => go(b.dataset.v!)));
  root.querySelectorAll<HTMLElement>('[data-go]').forEach((a) => (a.onclick = () => go(a.dataset.go!)));
}

async function go(v: string) { S.view = v; if (v === 'jobs') S.jobs = await vy.jobs(); if (v === 'settings' || v === 'dub') { S.eng = await vy.engineStatus(); S.settings = await vy.settings(); } render(); }
function render() {
  const views: Record<string, () => string> = { dub: dubView, progress: progressView, jobs: jobsView, result: resultView, settings: settingsView, about: aboutView };
  frame((views[S.view] || dubView)());
  bind[S.view]?.();
}

/* ---------- updates ---------- */
const updError = (u: Upd) => { if (!u.error || !S.updMine || /^You can update when/.test(u.error)) return ''; const d = u.error.match(/^The update needs about ([\d.]+ GB) of free space on drive (.+)\.$/); return d ? t('The update needs about {0} of free space on drive {1}.', d[1]!, d[2]!) : t(u.error); };
const updBusy = (u: Upd) => (u.busy === 'dub' ? t('You can update when the dub is finished.') : u.busy === 'engine' ? t('You can update when the engine download is finished.') : '');
function updBar(u: Upd): string {
  const going = u.phase === 'downloading' || u.phase === 'installing' || u.phase === 'closing';
  if (!u.version || !(going || u.phase === 'available') || (!going && S.updLater === u.version)) return '';
  const head = u.phase === 'downloading' ? t('Downloading version {0}', u.version) : u.phase === 'installing' ? t('Preparing version {0}', u.version) : u.phase === 'closing' ? t('Closing to install version {0}', u.version) : t('Version {0} is available', u.version);
  const note = updError(u) || (u.phase === 'available' && updBusy(u)) || '';
  return `<div class="updbar" role="status">${icon('download', 20)}<div class="updtx"><b>${head}</b>${!going && u.notes ? `<p dir="auto">${E(u.notes)}</p>` : ''}${note ? `<p class="updnote">${E(note)}</p>` : ''}${u.phase === 'available' && !u.busy ? `<p class="updwait">${t('The app closes for a minute or two and opens again by itself.')}</p>` : ''}${going ? `<div class="pb"><i style="width:${u.progress}%"></i></div>` : ''}</div>
    ${going ? `<span class="pc">${ltr(u.progress + '%')}</span>` : `<button class="btn ghost sm" data-upd="later">${t('Later')}</button><button class="btn sm" data-upd="install" ${u.busy ? 'disabled' : ''}>${t('Update now')} ${ltr(`(${fmtSize(u.size)})`)}</button>`}</div>`;
}
function updPanel(u: Upd): string {
  const err = updError(u);
  const line = u.phase === 'checking' ? t('Checking…') : err ? err : u.version ? t('Version {0} is available', u.version) : u.phase === 'latest' ? t('You have the latest version.') : '';
  const going = u.phase === 'checking' || u.phase === 'downloading' || u.phase === 'installing' || u.phase === 'closing';
  return `<h3>${icon('download')} ${t('Updates')}</h3><div class="updrow"><span><b>${t('Version {0}', ltr(E(u.current)))}</b><small role="status">${E(line)}</small></span><button class="btn ghost sm push" data-upd="check" ${going ? 'disabled' : ''}>${t('Check for updates')}</button></div>
    <label class="chk blk"><input type="checkbox" data-updauto ${u.auto ? 'checked' : ''}> ${t('Check for updates automatically')}</label>
    <p class="muted sm">${t('The app only asks vynoriq.com for the latest version number. Nothing about you or your files is sent.')}</p>`;
}
/* Only these two boxes are redrawn, so a key being typed in Settings is never lost. */
function drawUpd() {
  const u = S.upd; if (!u) return;
  let shut = document.getElementById('updclose');   // covers the whole window, so nothing can be changed after it was saved
  if (u.phase !== 'closing') shut?.remove();
  else if (!shut) {
    shut = document.createElement('div'); shut.id = 'updclose'; shut.className = 'modal-bg';
    shut.innerHTML = `<div class="modal" role="alertdialog" aria-modal="true" tabindex="-1"><h4>${icon('download', 20)}${t('Closing to install version {0}', u.version)}</h4><p>${t('The app opens again by itself in a minute or two. Please do not open it yourself.')}</p></div>`;
    document.querySelectorAll('.modal-bg').forEach((m) => m.remove()); document.body.append(shut); (shut.firstElementChild as HTMLElement).focus(); root.inert = true;
  }
  if (u.phase !== 'closing') root.inert = false;
  const bar = document.getElementById('updbar'); if (bar) bar.innerHTML = updBar(u);
  const pan = document.getElementById('updpanel'); if (pan) pan.innerHTML = updPanel(u);
  document.querySelectorAll<HTMLElement>('[data-upd]').forEach((b) => (b.onclick = async () => {
    const a = b.dataset.upd;
    if (a === 'later') { S.updLater = S.upd!.version; drawUpd(); return; }
    if (a === 'check') { S.updAsked = true; S.updLater = ''; S.upd = await vy.updateCheck(); }
    else { S.updMine = true; S.upd = await vy.updateInstall(); }
    drawUpd();
  }));
  const au = document.querySelector<HTMLInputElement>('[data-updauto]'); if (au) au.onchange = async () => { S.upd = await vy.updateAuto(au.checked); drawUpd(); };
}
vy.on('update-status', (u: Upd) => {
  if (u.phase === 'checking' && S.upd?.phase !== 'checking') { S.updMine = S.updAsked; S.updAsked = false; }
  S.upd = u; drawUpd();
});
/* Before the app closes for an update: keep the chosen file and options. A typed but unsaved key stops the update. */
vy.on('update-save', (id: string) => {
  let ok = false;
  try {
    const typed = (document.getElementById('key') as HTMLInputElement | null)?.value;
    if (!typed) { localStorage.setItem('vdub-draft', JSON.stringify({ path: S.media?.path || '', form: { ...S.form, rights: false } })); ok = true; }
  } catch { /* not saved */ }
  vy.updateSaved(id, ok);
});
async function restoreDraft() {
  try {
    const d = JSON.parse(localStorage.getItem('vdub-draft') || 'null'); localStorage.removeItem('vdub-draft'); if (!d) return;
    for (const k of Object.keys(S.form) as (keyof typeof S.form)[]) if (typeof d.form?.[k] === typeof S.form[k]) (S.form as Record<string, unknown>)[k] = d.form[k];
    if (d.path) { const m = await vy.videoInfo(d.path); if (m.ok) S.media = m; }
  } catch { /* start with an empty form */ }
}

/* ---------- New dub ---------- */
function estimate(sec: number, eng: string) {
  const slow = S.eng?.tier === 'cpu' ? 4 : S.eng?.tier === 'gpu_small' ? 2 : 1;
  if (eng !== 'voxcpm') {   // Gemini: a 3-minute video took 19 minutes on 8 Dec; a quiet hour is about half
    const a = Math.max(3, Math.round(sec / 60 * 3)), b = Math.max(10, Math.ceil(sec / 60 * 6.5));
    return b < 100 ? t('{0} minutes', `${a}–${b}`) : t('{0} hours', `${Math.round(a / 6) / 10}–${Math.round(b / 6) / 10}`);
  }
  const per = S.eng?.localVoiceOk ? 3.2 : 25;
  const m = Math.max(2, Math.round((sec / 60) * per + 2 * slow));
  return m < 90 ? t('{0} minutes', m) : t('{0} hours', Math.round(m / 6) / 10);
}

function dubView(): string {
  const f = S.form; const v = S.media; const eng = S.eng;
  const engReady = eng?.installed; const hasKey = S.settings?.hasKey;
  const blockers = [!hasKey ? `<div>${icon('key')} <span><b>${t('One step before your first dub: add a free Gemini key')}</b><p>${t('Vynoriq Dub uses Google Gemini to translate and speak. The key is free and takes about a minute to make.')}</p></span><button class="btn sm" data-go="settings">${t('Show me how')}</button></div>` : ''].filter(Boolean).join('');
  const L = LANGS.find((l) => l.code === f.target)!;
  const engOk = langOk(f.target, f.engine);
  const kind = v?.isAudio ? `${icon('sparkle', 22)}` : `${icon('play', 22)}`;
  const pick = v ? `<div class="vidcard">${kind}<div><b>${E(v.name)}</b><small dir="ltr">${fmtTime(v.duration, true)} · ${v.isAudio ? t('audio') : `${v.width}×${v.height}`} · ${fmtSize(v.size)}${v.audio ? '' : ` · <span class="bad">${t('no sound')}</span>`}</small></div><button class="btn ghost sm push" id="pick">${t('Change')}</button></div>`
    : `<div class="drop" id="drop">${icon('upload', 34)}<b>${t('Drop a video or audio file here')}</b><span class="muted">${t('or')}</span><button class="btn" id="pick">${icon('folder')} ${t('Choose a file')}</button><small class="muted">${t('Video: MP4, MOV, MKV, WEBM, AVI… · Audio: MP3, WAV, M4A, FLAC…')}</small></div>`;
  const engines = ENGINES.map((e) => `<button class="${f.engine === e.key ? 'on' : ''}" data-eng="${e.key}">${t(e.label)}<small>${t(e.note)}</small></button>`).join('');
  const cloneOk = f.engine === 'voxcpm';
  const voices = VOICES.map((x) => `<button class="chip ${!f.clone && f.voice === x.key ? 'on' : ''}" data-voice="${x.key}">${t(x.label)}<small>${t(x.note)}</small></button>`).join('');
  const weak = f.engine === 'voxcpm' && eng && !eng.localVoiceOk && !eng.dev;
  const noVoice = f.engine === 'voxcpm' && ((eng?.installed && !eng.localVoice && !weak) || (!engReady && !weak));
  const gemMode = !engReady && f.engine !== 'voxcpm';   // dub with no download at all
  const audioOnly = !!v?.isAudio;
  const outs = [audioOnly ? t('Dubbed audio (.m4a)') : t('Dubbed video (.mp4)'), t('Voice track (.wav)'), t('Subtitles in {0} (.srt)', langName(L.code)), t('Timing report, line by line')];
  return `${pageHead(t('New dub'), t('Give your video a new voice in another language, timed line by line to the original speaker.'))}
  ${blockers ? `<div class="alert">${blockers}</div>` : ''}
  ${gemMode ? `<p class="muted sm">${icon('sparkle', 14)} ${t('Nothing to download. The sound of your file goes to Google Gemini; the picture stays on this PC.')} <a class="link" data-go="settings">${t('Privacy and options')}</a></p>` : ''}
  <div class="dubgrid"><div>
    <div class="panel"><h3>${icon('file')} ${t('1 · Video or audio')}</h3>${pick}</div>
    <div class="panel"><h3>${icon('globe')} ${t('2 · Dub into')}</h3>
      <div class="fields"><label class="fld"><span>${t('Language')}</span><select id="target">${LANGS.map((l) => `<option value="${l.code}" ${l.code === f.target ? 'selected' : ''}>${E(langName(l.code))}${langName(l.code) === l.native ? '' : ` · ${E(l.native)}`}</option>`).join('')}</select></label>
      <label class="fld"><span>${t('Speakers')}</span><select id="nspk">${['auto', '1', '2', '3', '4', '5'].map((n) => `<option value="${n}" ${f.nSpeakers === n ? 'selected' : ''}>${n === 'auto' ? t('Find out automatically') : n === '1' ? t('One speaker') : t('{0} speakers', n)}</option>`).join('')}</select><small>${t('Each speaker gets their own voice.')}</small></label></div>
    </div>
    <div class="panel"><h3>${icon('sparkle')} ${t('3 · Voice')}</h3>
      <div class="seg wide">${engines}</div>
      ${!engOk ? `<div class="alert sm-top"><div>${icon('alert')} ${t('{0} cannot speak {1}. Choose Gemini Live for this language.', engLabel(f.engine), langName(L.code))}</div></div>` : ''}
      ${weak ? `<div class="alert sm-top"><div>${icon('alert')} ${t('This PC has no big enough NVIDIA graphics card, so the Local voice would be very slow here. Gemini Live is recommended.')}</div></div>` : ''}
      ${noVoice ? `<div class="alert sm-top"><div>${icon('download')} ${engReady ? t('The Local voice is not downloaded yet (about {0}).', eng!.voiceGb + ' GB') : t('The Local voice needs the optional Best quality download first.')} <a class="link" data-go="settings">${t('Download it in Settings')}</a></div></div>` : ''}
      ${f.engine === 'voxcpm' && eng?.smallCard && eng.localVoice ? `<p class="muted sm">${t('Your graphics card has {0} GB. The Local voice works, but can sometimes be slow.', eng.vram)}</p>` : ''}
      ${f.engine === 'gemini_tts' ? `<p class="muted sm">${t('Gemini TTS free limit is about 10 lines a day — fine for a short test, not for a full video. Gemini Live has a much higher limit.')}</p>` : ''}
      <h4 class="lbl">${t('Who speaks')}</h4>
      <label class="clonebox ${cloneOk ? '' : 'off'}"><input type="checkbox" id="clone" ${f.clone ? 'checked' : ''} ${cloneOk ? '' : 'disabled'}><span><b>${t("Keep each speaker's own voice (voice clone)")}</b><small>${cloneOk ? t('The dub sounds like the people in the video. Local voice only.') : t('Only the Local voice engine can clone. Gemini uses the ready voices below.')}</small></span></label>
      ${f.clone ? `<label class="rights"><input type="checkbox" id="rights" ${f.rights ? 'checked' : ''}><span>${t('I own this file or have permission from the people in it to copy their voices.')}</span></label>` : `<div class="chips left">${voices}</div><p class="muted sm">${t("Auto gives every speaker its own voice: a man's voice for a man, a woman's voice for a woman. Each voice stays the same for the whole video.")}</p>`}
    </div>
  </div><div>
    <div class="panel sticky"><h3>${icon('download')} ${t('4 · Output')}</h3>
      <label class="chk blk"><input type="checkbox" id="voiceOnly" ${f.voiceOnly ? 'checked' : ''}> ${t('Only the new voice track')}</label>
      ${audioOnly ? '' : `<label class="chk blk"><input type="checkbox" id="keepOrig" ${f.keepOriginal ? 'checked' : ''} ${f.voiceOnly ? 'disabled' : ''}> ${t('Keep the original sound as a second audio track')}</label>`}
      <div class="fld mt"><span>${t('Save to')}</span><div class="row tight"><input id="outdir" readonly value="${E(f.outDir)}" placeholder="${t('Same folder as the file')}"><button class="btn ghost sm" id="outpick">${icon('folder')}</button></div></div>
      <ul class="ticks sm">${outs.map((o, i) => `<li class="${i === 0 && f.voiceOnly ? 'off' : ''}">${icon('check', 14)} ${E(o)}</li>`).join('')}</ul>
      <button class="btn big full" id="go" ${!v || !hasKey || !engOk || noVoice || (f.clone && !f.rights) || !v.audio ? 'disabled' : ''}>${icon('play')} ${t('Start dubbing')}</button>
      ${v ? `<p class="muted sm center">${f.engine === 'voxcpm' ? t('About {0} on this PC.', estimate(v.duration, f.engine)) : t('Usually {0}, depending on how busy Gemini is.', estimate(v.duration, f.engine))}</p>` : ''}
    </div>
  </div></div>`;
}

async function setMedia(v: Media | null) { if (!v) return; if (!v.ok && v.error) { toast(tm2(v.error), true); return; } S.media = v; if (v.isAudio) S.form.keepOriginal = false; render(); }

const bind: Record<string, () => void> = {
  dub() {
    const $ = (id: string) => document.getElementById(id) as HTMLInputElement | null;
    $('pick')!.onclick = async () => setMedia(await vy.pickVideo());
    const drop = $('drop');
    if (drop) {
      drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); }; drop.ondragleave = () => drop.classList.remove('over');
      drop.ondrop = async (e) => { e.preventDefault(); drop.classList.remove('over'); const f = e.dataTransfer?.files[0]; if (f) setMedia(await vy.videoInfo(vy.filePath(f))); };
    }
    $('target')!.onchange = (e) => { S.form.target = (e.target as HTMLSelectElement).value; remember(); render(); };
    $('nspk')!.onchange = (e) => { S.form.nSpeakers = (e.target as HTMLSelectElement).value; };
    document.querySelectorAll<HTMLElement>('[data-eng]').forEach((b) => (b.onclick = () => { S.form.engine = b.dataset.eng!; if (S.form.engine !== 'voxcpm') S.form.clone = false; remember(); render(); }));
    document.querySelectorAll<HTMLElement>('[data-voice]').forEach((b) => (b.onclick = () => { S.form.voice = b.dataset.voice!; remember(); render(); }));
    const c = $('clone'); if (c) c.onchange = () => { S.form.clone = c.checked; S.form.rights = false; render(); };
    const r = $('rights'); if (r) r.onchange = () => { S.form.rights = r.checked; render(); };
    $('voiceOnly')!.onchange = (e) => { S.form.voiceOnly = (e.target as HTMLInputElement).checked; render(); };
    const k = $('keepOrig'); if (k) k.onchange = () => { S.form.keepOriginal = k.checked; };
    $('outpick')!.onclick = async () => { const d = await vy.pickFolder(); if (d) { S.form.outDir = d; vy.saveSettings({ outDir: d }); render(); } };
    $('go')!.onclick = startDub;
  },
  progress() {
    const s = document.getElementById('stop'); if (s) s.onclick = async () => { if (await ask(t('Stop dubbing?'), t('Everything done so far is kept. You can resume this dub later from My dubs.'), t('Stop'), true)) vy.stop(); };
    const o = document.getElementById('openres'); if (o) o.onclick = () => openResult(S.run.id);
    const td = document.querySelector<HTMLDetailsElement>('.tech'); if (td) td.ontoggle = () => { S.techOpen = td.open; };
    const rs = document.getElementById('resume'); if (rs) rs.onclick = () => resume(S.run.id);
  },
  jobs() {
    document.querySelectorAll<HTMLElement>('[data-open]').forEach((b) => (b.onclick = () => openResult(b.dataset.open!)));
    document.querySelectorAll<HTMLElement>('[data-resume]').forEach((b) => (b.onclick = () => resume(b.dataset.resume!)));
    document.querySelectorAll<HTMLElement>('[data-del]').forEach((b) => (b.onclick = async () => { if (await ask(t('Remove this dub from the list?'), t('Its working files are deleted. The dubbed files you saved are kept.'), t('Remove'), true)) { await vy.remove(b.dataset.del!); go('jobs'); } }));
  },
  result() {
    document.querySelectorAll<HTMLElement>('[data-file]').forEach((b) => (b.onclick = () => vy.openPath(b.dataset.file!)));
    document.querySelectorAll<HTMLElement>('[data-show]').forEach((b) => (b.onclick = () => vy.showPath(b.dataset.show!)));
    const f = document.getElementById('flt') as HTMLSelectElement | null; if (f) f.onchange = () => { (document.querySelector('.tbl.rep') as HTMLElement).dataset.f = f.value; };
  },
  settings() {
    const k = document.getElementById('key') as HTMLInputElement;
    document.getElementById('savekey')!.onclick = async () => { const r = await vy.setKey(k.value); if (!r.ok) return toast(r.error || t('Could not save the key'), true); const tk = await vy.testKey(); toast(tk.ok ? t('Key saved and working.') : t('Key saved, but Gemini said: {0}', tm2(tk.error || '')), !tk.ok); k.value = ''; go('settings'); };
    document.getElementById('testkey')!.onclick = async () => { const tk = await vy.testKey(k.value || undefined); toast(tk.ok ? t('The key works.') : tk.error ? tm2(tk.error) : t('Not working'), !tk.ok); };
    const del = document.getElementById('delkey'); if (del) del.onclick = async () => { if (await ask(t('Remove the Gemini key?'), t('Dubbing needs a key to translate.'), t('Remove'), true)) { await vy.setKey(''); go('settings'); } };
    document.getElementById('getkey')!.onclick = () => vy.openSite('https://aistudio.google.com/apikey');
    const ins = document.getElementById('install'); if (ins) ins.onclick = installEngine;
    const iv = document.getElementById('instvoice'); if (iv) iv.onclick = installVoice;
    const ca = document.getElementById('cancelinst'); if (ca) ca.onclick = () => vy.engineCancel();
    document.querySelectorAll<HTMLElement>('[data-ui]').forEach((b) => (b.onclick = async () => { const l = b.dataset.ui as UiLang; setUiLang(l); S.settings!.uiLang = l; await vy.saveSettings({ uiLang: l }); render(); }));
  },
  about() {
    document.getElementById('support')!.onclick = () => vy.openSite('https://vynoriq.com/contact-us');
    document.getElementById('lics')!.onclick = () => vy.openLicences();
  },
};

function remember() { vy.saveSettings({ target: S.form.target, engine: S.form.engine, voice: S.form.voice }); }

async function startDub() {
  const f = S.form; const v = S.media!;
  const what = `${v.name} → ${langName(f.target)}, ${engLabel(f.engine)}${f.clone ? ', ' + t('speakers keep their own voices') : ''}. ${f.engine === 'voxcpm' ? t('About {0} on this PC.', estimate(v.duration, f.engine)) : t('Usually {0}, depending on how busy Gemini is.', estimate(v.duration, f.engine))} ${t('You can keep using the PC; it will be busy.')}`;
  if (!(await ask(t('Start dubbing?'), what, t('Start')))) return;
  const r = await vy.start({ video: v.path, target: f.target, engine: f.engine, voice: f.voice, clone: f.clone && f.rights, nSpeakers: f.nSpeakers, voiceOnly: f.voiceOnly, keepOriginal: f.keepOriginal && !v.isAudio, outDir: f.outDir });
  if (!r.ok) { toast(r.error ? tm2(r.error) : t('Could not start'), true); return; }
  S.run = { id: r.id!, stages: {}, msg: '', log: [], error: '', started: Date.now(), gem: !S.eng?.installed }; go('progress');
}
async function resume(id: string) {
  const r = await vy.resume(id); if (!r.ok) return toast(r.error ? tm2(r.error) : t('Could not resume'), true);
  S.run = { id, stages: {}, msg: t('Resuming — finished steps are skipped'), log: [], error: '', started: Date.now(), gem: !S.eng?.installed }; go('progress');
}

/* ---------- progress ---------- */
function progressView(): string {
  if (!S.run.id) return `<div class="hero"><span class="badgeic">${icon('clock', 26)}</span><h2>${t('Nothing is dubbing right now')}</h2><div class="row"><button class="btn" data-go="dub">${t('New dub')}</button></div></div>`;
  const st = S.run.stages; const doneAll = st.done === 100;
  const steps = STAGES.filter((s) => !(S.run.gem && (s.key === 'separate' || s.key === 'verify')));   // Gemini mode has no such step
  const note = (s: typeof STAGES[number]) => t(S.run.gem && s.key === 'mix' ? 'the original sound gets quieter while the new voice speaks' : S.run.gem && s.key === 'transcribe' ? 'Gemini finds every sentence and its time' : s.note);
  const cur = steps.find((s) => (st[s.key] ?? -1) >= 0 && st[s.key]! < 100) || (doneAll || S.run.error ? undefined : steps.find((s) => st[s.key] !== 100));
  const rows = steps.map((s) => { const p = st[s.key]; const state = p === 100 ? 'done' : p !== undefined || s === cur ? 'now' : 'wait'; return `<div class="stage ${state}"><span class="sic">${state === 'done' ? icon('check', 15) : state === 'now' && !S.run.error ? '<i class="spin"></i>' : ''}</span><div><b>${t(s.label)}</b><small>${note(s)}</small></div><div class="pb"><i style="width:${p ?? 0}%"></i></div><span class="pc">${p !== undefined ? Math.round(p) + '%' : ''}</span></div>`; }).join('');
  const mins = Math.round((Date.now() - S.run.started) / 60000);
  const title = doneAll ? t('Dub finished') : S.run.error ? t('Dub stopped') : t('Dubbing…');
  const sub = doneAll ? t('Your files are ready.') : `${cur ? t(cur.label) : t('Working')} · ${t('{0} min so far', mins)}`;
  const act = doneAll ? `<button class="btn" id="openres">${icon('chart')} ${t('See result')}</button>` : S.run.error ? `<button class="btn" id="resume">${icon('play')} ${t('Resume')}</button>` : `<button class="btn ghost" id="stop">${icon('x')} ${t('Stop')}</button>`;
  return `${pageHead(title, sub, act)}
  ${S.run.error ? `<div class="alert"><div>${icon('alert')} ${E(tm2(S.run.error))}</div><span class="muted sm">${t('Finished steps are saved. Resume continues from here.')}</span></div>` : ''}
  <div class="panel stages">${rows}</div>
  <details class="panel tech" ${S.techOpen ? 'open' : ''}><summary>${t('Technical details')}</summary><div class="logbox" dir="ltr">${S.run.log.slice(-14).map((l) => `<div>${E(l)}</div>`).join('') || `<div class="muted">${t('Starting…')}</div>`}</div></details>`;
}

vy.on('job-event', (ev: { id: string; event: string; stage?: string; pct?: number; msg?: string }) => {
  if (ev.id !== S.run.id) return;
  if (ev.event === 'progress' && ev.stage) {
    const order = STAGES.map((s) => s.key); const i = order.indexOf(ev.stage);
    for (let k = 0; k < i; k++) S.run.stages[order[k]!] = 100;            // earlier steps are done (or skipped on resume)
    if (ev.stage === 'voice' && S.run.stages.fit === 100) S.run.stages.fit = 0;   // a re-word round started
    S.run.stages[ev.stage] = ev.stage === 'voice' || ev.stage === 'fit' ? ev.pct ?? 0 : Math.max(S.run.stages[ev.stage] ?? 0, ev.pct ?? 0);
    if (ev.msg) S.run.msg = ev.msg;
  } else if (ev.event === 'log' && ev.msg) S.run.log.push(ev.msg);
  else if (ev.event === 'error') S.run.error = ev.msg || t('Something went wrong.');
  else if (ev.event === 'done') { for (const s of STAGES) S.run.stages[s.key] = 100; S.run.stages.done = 100; toast(t('Dub finished.')); }
  if (S.view === 'progress') throttle();
});
vy.on('job-exit', (ev: { id: string; code: number; tail: string }) => {
  if (ev.id !== S.run.id) return;
  if (ev.code !== 0 && !S.run.error) S.run.error = ev.code === 1 && ev.tail ? (S.run.log.push(ev.tail.split('\n').filter(Boolean).slice(-1)[0] || ''), t('Something went wrong.')) : t('Dubbing was stopped.');
  if (S.view === 'progress') render();
});
let tm = 0; function throttle() { if (tm) return; tm = window.setTimeout(() => { tm = 0; if (S.view === 'progress') render(); }, 300); }

/* ---------- jobs + result ---------- */
function jobsView(): string {
  if (!S.jobs.length) return `${pageHead(t('My dubs'), t('Every dub you start is listed here.'))}<div class="empty">${icon('layers', 28)}<b>${t('No dubs yet')}</b><button class="btn" data-go="dub">${t('New dub')}</button></div>`;
  return `${pageHead(t('My dubs'), t('Open a finished dub to see its timing report, or resume one that stopped.'))}
  <div class="panel"><table class="tbl"><thead><tr><th>${t('File')}</th><th>${t('Into')}</th><th>${t('Voice')}</th><th>${t('Length')}</th><th>${t('Started')}</th><th>${t('Timing')}</th><th></th></tr></thead><tbody>
  ${S.jobs.map((j) => { const sm = j.summary; const pct = sm ? Math.round((sm.on_time / Math.max(1, sm.lines)) * 100) : 0;
    return `<tr><td><b>${E(j.name)}</b></td><td>${E(langName(j.target))}</td><td>${E(engLabel(j.engine))}</td><td class="num">${ltr(fmtTime(j.duration, true))}</td><td class="muted"><bdi>${new Date(j.created).toLocaleString({ en: 'en-GB', hi: 'hi-IN-u-nu-latn', ur: 'ur-PK-u-nu-latn' }[uiLang()], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</bdi></td>
    <td>${j.done && sm ? `<span class="st ${pct >= 95 ? 'approved' : 'rev'}">${t('{0}% on time', pct)}</span>` : j.running ? `<span class="st rev">${t('dubbing')}</span>` : `<span class="st draft">${t('not finished')}</span>`}</td>
    <td class="num">${j.done ? `<button class="btn sm" data-open="${j.id}">${t('Open')}</button>` : j.running ? `<button class="btn ghost sm" data-go="progress">${t('Watch')}</button>` : `<button class="btn sm" data-resume="${j.id}">${t('Resume')}</button>`} <button class="x" title="${t('Remove')}" data-del="${j.id}">${icon('trash', 15)}</button></td></tr>`; }).join('')}
  </tbody></table></div>`;
}

async function openResult(id: string) { S.detail = await vy.job(id); if (!S.detail) return toast(t('This dub was not found.'), true); S.view = 'result'; render(); }

function resultView(): string {
  const d = S.detail!; const res = d.state.results || {}; const sm = d.report?.summary || d.state.summary; const stt = d.state.stats;
  const L = langName(d.meta.target);
  const rep = new Map((d.report?.lines || []).map((r) => [r.id, r]));
  const pct = sm ? Math.round((sm.on_time / Math.max(1, sm.lines)) * 100) : 0;
  const files = ([['video', t('Dubbed video'), 'play'], ['audio', t('Dubbed audio'), 'play'], ['voice', t('Voice track'), 'sparkle'], ['subtitles', t('Subtitles'), 'file'], ['report', t('Timing report'), 'chart']] as const).filter(([k]) => res[k]);
  const main = res.video || res.audio;
  const gem = (sm as { checked?: boolean } | undefined)?.checked === false;
  const ms = (v?: number) => (v === undefined ? '—' : `${v > 0 ? '+' : ''}${v} ms`);
  return `${pageHead(E(d.meta.name), `<bdi>${t('{0} dub', L)}</bdi> · ${ltr(fmtTime(d.meta.duration, true))} · <bdi>${(stt?.speakers ?? 1) === 1 ? t('One speaker') : t('{0} speakers', stt!.speakers)}</bdi>`, main ? `<button class="btn" data-file="${E(main)}">${icon('play')} ${t('Play dubbed file')}</button>` : '')}
  ${sm ? `<div class="cards ${gem ? 'three' : ''}">
    <div class="card ${pct >= 95 ? 'good' : 'warn'}"><small>${icon('checkCircle')} ${t('Lines on time')}</small><b>${ltr(pct + '%')}</b><span>${t('{0} of {1} within ±{2} ms start, ±{3} ms end', sm.on_time, sm.lines, sm.start_tolerance_ms, sm.end_tolerance_ms)}</span></div>
    ${gem ? '' : `<div class="card"><small>${icon('clock')} ${t('Start difference')}</small><b>${ltr(sm.start_median_ms + ' ms')}</b><span>${t('typical · 95% of lines under {0} ms', sm.start_p95_ms)}</span></div>`}
    <div class="card"><small>${icon('clock')} ${t('End difference')}</small><b>${ltr(sm.end_median_ms + ' ms')}</b><span>${t('typical · 95% of lines under {0} ms', sm.end_p95_ms)}</span></div>
    ${gem ? `<div class="card"><small>${icon('trend')} ${t('Voice speed')}</small><b>${ltr(stt ? `${stt.min_tempo.toFixed(2)}–${stt.max_tempo.toFixed(2)}×` : '—')}</b><span>${t('1.00 = normal speed')}</span></div>` : `<div class="card ${Math.abs(sm.drift_ms_per_min) < 20 ? 'good' : 'warn'}"><small>${icon('trend')} ${t('Drift')}</small><b dir="ltr">${sm.drift_ms_per_min} ms/min</b><span>${t('0 = never runs ahead or behind')}</span></div>`}</div>` : ''}
  ${gem ? `<p class="muted sm">${icon('info', 14)} ${t('These numbers come from where each line was placed. Gemini found the original times, so watch the video once before you publish it.')}</p>` : ''}
  <div class="grid2"><div class="panel"><h3>${icon('download')} ${t('Files')}</h3>${files.map(([k, label, ic]) => `<div class="filerow">${icon(ic)}<span><b>${label}</b><small dir="ltr">${E(res[k]!.split(/[\\/]/).pop())}</small></span><button class="btn ghost sm" data-file="${E(res[k]!)}">${t('Open')}</button><button class="btn ghost sm" data-show="${E(res[k]!)}">${icon('folder', 14)}</button></div>`).join('')}</div>
  <div class="panel"><h3>${icon('info')} ${t('How it was fitted')}</h3><table class="kv"><tr><td>${t('Lines')}</td><td>${stt?.lines ?? '—'}</td></tr><tr><td>${t('Re-worded by Gemini to fit their time')}</td><td>${stt?.reworded ?? 0}</td></tr><tr><td>${t('Spoken again (wrong words heard)')}</td><td>${stt?.respoken ?? 0}</td></tr>${gem ? '' : `<tr><td>${t('Speed range used')}</td><td dir="ltr">${stt ? `${stt.min_tempo.toFixed(2)}× – ${stt.max_tempo.toFixed(2)}×` : '—'}</td></tr>`}${gem ? '' : `<tr><td>${t('Lines heard in the timing check')}</td><td>${ltr(sm ? `${sm.heard} / ${sm.lines}` : '—')}</td></tr>`}</table></div></div>
  <div class="panel"><h3>${icon('chart')} ${t('Line by line')} <select id="flt" class="push"><option value="all">${t('All lines')}</option><option value="bad">${t('Only lines off time')}</option></select></h3>
  <div class="scroll tall"><table class="tbl rep" data-f="all"><thead><tr><th>#</th><th>${t('Time')}</th><th></th><th>${t('Original')}</th><th>${E(L)}</th><th class="num">${t('Start')}</th><th class="num">${t('End')}</th><th class="num">${t('Speed')}</th></tr></thead><tbody>
  ${d.rows.map((r) => { const x = rep.get(r.id); const off = x && (!x.found || !x.ok); return `<tr class="${off ? 'off' : ''}"><td class="muted">${r.id + 1}</td><td class="num muted" dir="ltr">${fmtTime(r.s, true)}</td><td><span class="spk s${r.spk % 6}">${r.spk + 1}</span></td><td class="src" dir="auto">${E(r.src)}</td><td class="dubt" dir="auto">${E(r.dub)}${r.reworded ? ` <span class="kind">${t('re-worded')}</span>` : ''}</td>
    <td class="num ${x && Math.abs(x.start_diff_ms ?? 0) > (sm?.start_tolerance_ms ?? 200) ? 'bad' : ''}" dir="ltr">${x?.found ? ms(x.start_diff_ms) : `<span class="muted">${t('not heard')}</span>`}</td><td class="num ${x && Math.abs(x.end_diff_ms ?? 0) > (sm?.end_tolerance_ms ?? 300) ? 'bad' : ''}" dir="ltr">${x?.found ? ms(x.end_diff_ms) : ''}</td><td class="num ${r.forced ? 'bad' : ''}" dir="ltr">${r.tempo ? r.tempo.toFixed(2) + '×' : ''}</td></tr>`; }).join('')}
  </tbody></table></div></div>`;
}

/* ---------- settings ---------- */
function settingsView(): string {
  const s = S.settings!; const e = S.eng!; const ins = S.install;
  const hwLine = e.gpu ? `${E(e.gpu)} (${e.vram} GB)` : t('no NVIDIA graphics card — runs on the processor (slower)');
  const engine = e.installed ? `<div class="okrow">${icon('checkCircle', 18)}<span><b>${t('Best quality installed')}</b><small>${e.dev ? E(e.home) : E(e.home)} · ${hwLine}</small></span></div>`
    : e.installing || ins.step ? `<div class="stage now"><span class="sic"><i class="spin"></i></span><div><b>${t('Step {0} of 6 · {1}', ins.step, ins.label)}</b><small dir="ltr">${E(ins.msg)}</small></div><div class="pb"><i style="width:${ins.pct}%"></i></div><span class="pc">${ins.pct ? Math.round(ins.pct) + '%' : ''}</span></div><div class="row"><button class="btn ghost sm" id="cancelinst">${t('Stop install')}</button></div>`
    : `<p class="muted">${t('Optional. The app already works without it. This download listens on your own PC: closer timing, cleaner background music, and your sound is not sent to Google. One-time download of about {0}.', ltr(e.downloadGb + ' GB'))}</p>
       <p class="sm">${icon('chart', 14)} ${t('This PC: {0}', hwLine)}</p>
       ${ins.error ? `<div class="alert"><div>${icon('alert')} ${E(ins.error)}</div></div>` : ''}<div class="row"><button class="btn" id="install">${icon('download')} ${t('Download Best quality')} ${ltr(`(${e.downloadGb} GB)`)}</button></div>`;
  const vi = S.vinst;
  const voiceBlock = !e.installed || e.dev ? '' : e.localVoice
    ? `<div class="okrow">${icon('checkCircle', 18)}<span><b>${t('Local voice downloaded')}</b><small>${t('Free, unlimited, and can clone voices.')}${e.smallCard ? ' ' + t('Your graphics card has {0} GB. The Local voice works, but can sometimes be slow.', e.vram) : ''}</small></span></div>`
    : vi.on ? `<div class="stage now"><span class="sic"><i class="spin"></i></span><div><b>${t('Downloading the Local voice')}</b><small dir="ltr">${E(vi.msg)}</small></div><div class="pb"><i style="width:${vi.pct}%"></i></div><span class="pc">${vi.pct ? Math.round(vi.pct) + '%' : ''}</span></div>`
    : e.localVoiceOk ? `<h4 class="lbl">${t('Local voice (optional)')}</h4><p class="muted sm">${t('Your graphics card can run the Local voice: free, unlimited, and it can clone voices. One-time download of about {0}. Gemini voices work without it.', e.voiceGb + ' GB')}</p>
       ${e.smallCard ? `<p class="muted sm">${icon('alert', 14)} ${t('Your graphics card has {0} GB. The Local voice works, but can sometimes be slow.', e.vram)}</p>` : ''}
       ${vi.error ? `<div class="alert"><div>${icon('alert')} ${E(vi.error)}</div></div>` : ''}<div class="row"><button class="btn ghost" id="instvoice">${icon('download')} ${t('Download Local voice')} ${ltr(`(${e.voiceGb} GB)`)}</button></div>`
    : `<p class="muted sm">${t('Local voice needs an NVIDIA graphics card with 6 GB or more. This PC uses the Gemini voices — they sound great and run on any PC.')}</p>`;
  const langs: [UiLang, string][] = [['en', 'English'], ['hi', 'हिन्दी'], ['ur', 'اردو']];
  return `${pageHead(t('Settings'), t('Your Gemini key, the local AI engine and the app language.'))}
  <div class="panel"><h3>${icon('globe')} ${t('App language')}</h3><div class="seg">${langs.map(([k, n]) => `<button data-ui="${k}" class="${s.uiLang === k ? 'on' : ''}">${n}</button>`).join('')}</div></div>
  <div class="grid2"><div class="panel"><h3>${icon('key')} ${t('Gemini API key')} ${s.hasKey ? `<span class="st approved push">${t('saved')}</span>` : `<span class="st rev push">${t('missing')}</span>`}</h3>
    <ol class="steps"><li>${t('Press “Get a free key” and sign in with your Google account.')}</li><li>${t('On that page, create an API key and copy it.')}</li><li>${t('Paste it here and press Save.')}</li></ol>
    <p class="muted sm">${t('Free key from Google AI Studio. It is used to listen, translate and speak. Windows keeps it encrypted on this PC, and it is sent only to Google.')}</p>
    <div class="row tight"><input id="key" type="password" dir="ltr" placeholder="${s.hasKey ? '••••••••••' : 'AIza…'}" autocomplete="off" spellcheck="false"><button class="btn" id="savekey">${t('Save')}</button><button class="btn ghost" id="testkey">${t('Test')}</button></div>
    <div class="row tight"><a class="link" id="getkey">${icon('arrowRight', 14)} ${t('Get a free key')}</a>${s.hasKey ? `<button class="btn ghost sm push" id="delkey">${icon('trash', 14)} ${t('Remove key')}</button>` : ''}</div>
    ${s.encryption ? '' : `<div class="alert"><div>${icon('alert')} ${t('Windows encryption is not available, so the key cannot be saved.')}</div></div>`}</div>
  <div class="panel"><h3>${icon('layers')} ${t('Best quality (optional download)')}</h3>${engine}${voiceBlock}</div></div>
  <div class="panel"><h3>${icon('shield')} ${t('What leaves this PC')}</h3><ul class="ticks"><li>${icon('check', 14)} ${e.installed ? t('Your video or audio file stays on this PC.') : t('The sound of your file (not the picture) goes to Google Gemini so it can listen.')}</li><li>${icon('check', 14)} ${t('The spoken text (transcript) goes to Google Gemini with your key, to translate it.')}</li><li>${icon('check', 14)} ${t('With Gemini voices, the translated lines go to Gemini to be spoken. With the Local voice nothing else is sent.')}</li><li>${icon('check', 14)} ${t('With a free key, Google may use what you send to improve its products. Do not dub private recordings with it.')}</li><li>${icon('check', 14)} ${t('Your files, text and key are never sent to Vynoriq. The app only asks vynoriq.com for the latest version number; you can switch that off under Updates.')}</li></ul></div>
  <div class="panel" id="updpanel"></div>`;
}

async function installEngine() {
  if (!(await ask(t('Download Best quality?'), t('About {0} will be downloaded once. It can take 20–60 minutes. You can keep dubbing in Gemini mode meanwhile.', (S.eng?.downloadGb ?? 12) + ' GB'), t('Install')))) return;
  S.install = { step: 1, label: 'Python', pct: 0, msg: '', error: '' }; render();
  const r = await vy.engineInstall();
  S.install = { step: 0, label: '', pct: 0, msg: '', error: r.ok ? '' : r.error || t('Install failed') };
  if (r.ok) toast(t('Best quality installed.'));
  go('settings');
}
async function installVoice() {
  if (!(await ask(t('Download the Local voice?'), t('About {0} will be downloaded once. You can keep using the app with Gemini voices meanwhile.', (S.eng?.voiceGb ?? 5) + ' GB'), t('Download')))) return;
  S.vinst = { on: true, pct: 0, msg: '', error: '' }; render();
  const r = await vy.engineInstallVoice();
  S.vinst = { on: false, pct: 0, msg: '', error: r.ok ? '' : r.error || t('Download failed') };
  S.eng = await vy.engineStatus();
  if (r.ok) toast(t('Local voice ready.'));
  go('settings');
}
vy.on('engine-event', (ev: { step: number; label: string; pct: number; msg: string; voice?: boolean }) => {
  if (ev.voice) S.vinst = { ...S.vinst, on: true, pct: ev.pct, msg: ev.msg }; else S.install = { ...S.install, ...ev };
  if (S.view === 'settings') throttleS();
});
let ts = 0; function throttleS() { if (ts) return; ts = window.setTimeout(() => { ts = 0; if (S.view === 'settings') render(); }, 400); }

/* ---------- about ---------- */
function aboutView(): string {
  const li = (x: string) => `<li>${icon('check', 14)} ${t(x)}</li>`;
  return `${pageHead(t('About'), t('Free software by Vynoriq'))}
  <div class="grid2"><div class="panel"><div class="aboutid"><img src="./logo.png" alt=""><div><b>Vynoriq Dub</b><small>${t('Version {0}', `<bdi>${E(S.version)}</bdi>`)}</small><small>© 2026 Vynoriq · <bdi>vynoriq.com</bdi></small></div></div>
    <ul class="ticks">${li('Free to use, with no time limit on your files')}${li('No account and no watermark')}${li('You use your own Gemini key; Google sets its daily limits')}</ul>
    <div class="row"><button class="btn ghost" id="support">${t('Contact support')}</button><button class="btn ghost" id="lics">${t('Open-source licences')}</button></div></div>
  <div class="panel"><h3>${icon('info')} ${t('Please use it fairly')}</h3><ul class="ticks">${li('Dub only files you own or have permission to use.')}${li('Copy a person\'s voice only with their permission.')}${li('AI can mistranslate. Check the dub before you publish it.')}</ul></div></div>`;
}

/* ---------- start ---------- */
vy.on('menu-open', async () => { S.view = 'dub'; await setMedia(await vy.pickVideo()); });
vy.on('menu-about', () => go('about'));
(async () => {
  [S.settings, S.eng] = await Promise.all([vy.settings(), vy.engineStatus()]); S.version = (await vy.appInfo()).version;
  setUiLang(S.settings.uiLang || 'en');
  // first run: Gemini Live is the default voice (decision 3); the Local voice once the user has downloaded it
  const engine = S.settings.engine || (S.eng.localVoice && !S.eng.dev ? 'voxcpm' : 'gemini_live');
  Object.assign(S.form, { target: S.settings.target, engine, voice: S.settings.voice, outDir: S.settings.outDir, keepOriginal: S.settings.keepOriginal });
  S.upd = await vy.update(); await restoreDraft();
  const r = await vy.running(); if (r) { S.run = { id: r, stages: {}, msg: '', log: [], error: '', started: Date.now(), gem: !S.eng.installed }; S.view = 'progress'; }
  render();
})();
