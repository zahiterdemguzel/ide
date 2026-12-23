const { ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const { sharedDataDir } = require('./instance');
const { writeFileAtomic } = require('./atomic-write');
const { normalizeStore, applyChanges, readStoreFile, mergeChanges } = require('./settings-store-lib');

// The renderer's app settings are plain localStorage, whose LevelDB lives in the
// disposable per-instance profile and is only copied back to the shared dir on a
// clean quit (instance.js) — a crash, force-kill or killed dev run lost every
// change made that run. So localStorage is mirrored into this JSON file instead:
// the renderer sends each write as it happens (shared/storage-sync.js) and the
// preload restores the file into localStorage before any page script reads it.
const file = path.join(sharedDataDir, 'settings.json');

const READ_RETRY_PAUSE_MS = 25;
const WRITE_RETRY_MS = 1000;

// Reads are synchronous (see the snapshot handler), so the pause is too.
const pauseBriefly = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, READ_RETRY_PAUSE_MS);

let lastGood = null; // what a failed read falls back to for main's own lookups

function readFile() {
  const result = readStoreFile(() => fs.readFileSync(file, 'utf8'), { pause: pauseBriefly });
  if (result.state === 'ok') lastGood = result.store;
  else if (result.state !== 'missing') console.error('[settings store read]', result.state, result.error || '');
  return result;
}

// The saved settings for main's own lookups; null when there are none to read.
function readStore() {
  const { state, store } = readFile();
  return state === 'unreadable' ? lastGood : store;
}

// A corrupt file is about to be replaced; keep it so its contents can be recovered.
function setCorruptFileAside() {
  try { fs.copyFileSync(file, file + '.bak'); } catch (err) { console.error('[settings store backup]', err); }
}

function writeStore(store) {
  try {
    fs.mkdirSync(sharedDataDir, { recursive: true });
    writeFileAtomic(file, JSON.stringify(store));
  } catch (err) {
    console.error('[settings store save]', err);
  }
}

// Synchronous on purpose: the preload must restore settings before the page's
// modules evaluate, and several read localStorage at import time.
// null (no file, or none that can be read right now) makes the preload leave
// localStorage as the legacy LevelDB copy restored it.
ipcMain.on('settings-store-snapshot', (event) => { event.returnValue = readFile().store; });

// Re-read from disk on every batch so changes made by sibling instances since our
// last write are kept, not overwritten.
// While the file can't be read the batches are held and retried: writing then would
// replace every setting with just this batch.
let heldChanges = null;
let retryTimer = null;

function saveChanges() {
  clearTimeout(retryTimer);
  const { state, store } = readFile();
  if (state === 'unreadable') {
    retryTimer = setTimeout(saveChanges, WRITE_RETRY_MS);
    retryTimer.unref();
    return;
  }
  if (state === 'corrupt') setCorruptFileAside();
  writeStore(applyChanges(store || {}, heldChanges));
  heldChanges = null;
}

ipcMain.on('settings-store-changes', (_event, changes) => {
  heldChanges = mergeChanges(heldChanges, changes);
  saveChanges();
});

// First run after upgrading, or a corrupt file: adopt the existing localStorage as
// the starting file.
ipcMain.on('settings-store-seed', (_event, all) => {
  const { state } = readFile();
  if (state === 'corrupt') setCorruptFileAside();
  if (state === 'missing' || state === 'corrupt') writeStore(normalizeStore(all));
});

module.exports = { readStore };
