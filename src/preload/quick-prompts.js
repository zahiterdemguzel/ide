const { ipcRenderer } = require('electron');

// The open project's quick prompts (.vscode/quick-prompts.json).
module.exports = {
  getQuickPrompts: () => ipcRenderer.invoke('quick-prompts-get'),
  saveQuickPrompts: (args) => ipcRenderer.invoke('quick-prompts-save', args),
};
