const { ipcRenderer } = require('electron');

// Diagram panel. `build` re-indexes the open project (`force` skips the per-file
// mtime cache); `map` returns one level of the project map from that index;
// `explain` asks the user's AI account to name and describe the project's parts.
module.exports = {
  diagramBuild: (opts) => ipcRenderer.invoke('diagram-build', opts || {}),
  diagramMap: (opts) => ipcRenderer.invoke('diagram-map', opts || {}),
  diagramExplain: (opts) => ipcRenderer.invoke('diagram-explain', opts || {}),
};
