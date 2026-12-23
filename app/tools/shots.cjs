/* Private UI test + screenshot helper (not shipped). From the app folder:
 *   set VDUB_TEST_PICK=<video or audio file> & npx electron tools/shots.cjs [outDir]
 * Loads the real app with a fresh profile, clicks through the screens in English, Hindi and Urdu, saves PNGs and
 * fails on any console error. */
const path = require('path');
const fs = require('fs');
const { app } = require('electron');
const out = process.argv.find((a) => a.startsWith('--out='))?.slice(6) || path.join(__dirname, '..', '..', 'test_out', 'shots');
fs.mkdirSync(out, { recursive: true });
app.setPath('userData', process.env.VDUB_TEST_PROFILE || path.join(app.getPath('temp'), 'vy-shot-dub'));
require(path.join(__dirname, '..', 'electron', 'main.cjs'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const nav = (k) => `document.querySelector('.nv[data-v=${k}]').click()`;
const lang = (l) => nav('settings') + `;setTimeout(()=>document.querySelector('[data-ui=${l}]').click(),500)`;
const steps = [
  { js: '1', shot: '01-new-dub-empty' },
  { js: "document.querySelector('#pick').click()", wait: 1800, shot: '02-new-dub-file' },
  { js: "document.querySelector('[data-eng=gemini_live]').click()", shot: '03-gemini-live' },
  { js: "document.querySelector('[data-eng=voxcpm]').click();document.querySelector('#clone')?.click()", shot: '04-clone' },
  { js: nav('settings'), shot: '05-settings' },
  { js: nav('jobs'), shot: '06-jobs' },
  { js: nav('licence'), shot: '07-licence' },
  { js: lang('hi'), wait: 1500 }, { js: nav('dub'), shot: '08-hindi-dub' },
  { js: lang('ur'), wait: 1500 }, { js: nav('dub'), shot: '09-urdu-dub' }, { js: nav('settings'), shot: '10-urdu-settings' },
  { js: lang('en'), wait: 1500 },
];
let errors = 0;
app.on('browser-window-created', (_e, win) => {
  win.webContents.on('console-message', (e) => { if (e.level === 'error' || e.level === 3) { errors++; console.log('CONSOLE ERROR', e.message); } });
  win.webContents.once('did-finish-load', async () => {
    await wait(1800);
    for (const s of steps) {
      try { await win.webContents.executeJavaScript(s.js); } catch (e) { errors++; console.log('STEP FAILED', s.shot || s.js, e.message); }
      await wait(s.wait ?? 900);
      if (s.shot) { const img = await win.webContents.capturePage(); fs.writeFileSync(path.join(out, `${s.shot}.png`), img.toPNG()); console.log('saved', s.shot); }
    }
    console.log(errors ? `DONE WITH ${errors} ERROR(S)` : 'DONE OK');
    app.exit(errors ? 1 : 0);
  });
});
