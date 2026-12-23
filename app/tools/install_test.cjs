// Clean-install test without the window: runs the same engine.install() the app's "Install AI engine" button runs.
//   set VDUB_FORCE_CPU=1 & npx electron tools/install_test.cjs <engine_home>
const { app } = require('electron');
const path = require('path');
const fs = require('fs');
app.whenReady().then(async () => {
  const engine = require(path.join(__dirname, '..', 'electron', 'engine.cjs'));
  const home = process.argv[process.argv.length - 1];
  console.log('plan', JSON.stringify(engine.plan()));
  const t0 = Date.now(); let last = '';
  const r = await engine.install((ev) => { const k = `${ev.step} ${ev.label}`; if (k !== last) { last = k; console.log(`[${Math.round((Date.now() - t0) / 1000)}s] step ${k}`); } }, home);
  console.log('result', JSON.stringify(r), 'minutes', ((Date.now() - t0) / 60000).toFixed(1));
  console.log('ready.json', fs.existsSync(path.join(home, 'ready.json')) ? fs.readFileSync(path.join(home, 'ready.json'), 'utf8') : 'MISSING');
  app.quit();
});
