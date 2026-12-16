const { ipcRenderer } = require('electron');

// Subscribe to a main->renderer IPC channel and return an unsubscribe function
// so callers can remove their listener instead of leaking ipcRenderer listeners.
function on(channel, cb) {
  const fn = (_e, ...args) => cb(...args);
  ipcRenderer.on(channel, fn);
  return () => ipcRenderer.removeListener(channel, fn);
}

module.exports = { on };
