const { ipcRenderer } = require('electron');
const { on } = require('./on');

// Editor AI assist (src/main/ai-assist.js): ghost-text completions and inline edits.
module.exports = {
  aiComplete: (req) => ipcRenderer.invoke('ai-complete', req),
  aiEdit: (req) => ipcRenderer.invoke('ai-edit', req),
  aiCancel: (id) => ipcRenderer.invoke('ai-cancel', { id }),
  aiStatus: () => ipcRenderer.invoke('ai-status'),
  // Raw text deltas of a streaming ai-edit, as { id, text }. Returns an unsubscribe.
  onAiEditChunk: (cb) => on('ai-edit-chunk', cb),
};
