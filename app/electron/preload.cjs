const { contextBridge, ipcRenderer } = require('electron');

const inv = (ch) => (...a) => ipcRenderer.invoke(ch, ...a);
contextBridge.exposeInMainWorld('vy', {
  pickVideo: inv('pick-video'), videoInfo: inv('video-info'), pickFolder: inv('pick-folder'),
  settings: inv('settings-get'), saveSettings: inv('settings-set'), setKey: inv('key-set'), testKey: inv('key-test'),
  engineStatus: inv('engine-status'), engineInstall: inv('engine-install'), engineInstallVoice: inv('engine-install-voice'), engineCancel: inv('engine-cancel'),
  jobs: inv('jobs-list'), job: inv('job-detail'), start: inv('job-start'), resume: inv('job-resume'), stop: inv('job-stop'), remove: inv('job-delete'), running: inv('running'),
  openPath: inv('open-path'), showPath: inv('show-path'),
  appInfo: inv('app-info'), openLicences: inv('open-licences'), openSite: inv('open-site'),
  update: inv('update-get'), updateCheck: inv('update-check'), updateInstall: inv('update-install'), updateAuto: inv('update-auto'),
  updateSaved: (id, ok) => ipcRenderer.send('update-saved', String(id), ok === true),
  filePath: (f) => { try { return require('electron').webUtils.getPathForFile(f); } catch { return ''; } },
  on: (ch, fn) => { if (['job-event', 'job-exit', 'engine-event', 'menu-open', 'menu-about', 'update-status', 'update-save'].includes(ch)) ipcRenderer.on(ch, (_e, d) => fn(d)); },
});
