const { ipcRenderer } = require('electron');
const { on } = require('./on');

// Desktop voice input and session gestures (see server/protocol.js for phone clips).
module.exports = {
  onSessionForceClick: (cb) => on('session-force-click', cb),
  sttStatus: () => ipcRenderer.invoke('stt-status'),
  sttWarm: (opts) => ipcRenderer.invoke('stt-warm', opts),
  sttStart: (opts) => ipcRenderer.invoke('stt-start', opts),
  sttAudio: (samples) => ipcRenderer.send('stt-audio', samples),
  sttStop: () => ipcRenderer.send('stt-stop'),
  sttFinish: () => ipcRenderer.invoke('stt-finish'),
  sttRelease: () => ipcRenderer.send('stt-release'),
  onRowPreview: (cb) => on('stt-row-preview', cb),
  onRowSilence: (cb) => on('stt-row-silence', cb),
  onSttText: (cb) => on('stt-text', cb),
  onSttBusy: (cb) => on('stt-busy', cb),
  onSttError: (cb) => on('stt-error', cb),
};
