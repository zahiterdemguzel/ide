const { ipcMain } = require('electron');
const path = require('path');
const { Worker } = require('worker_threads');
const { getRepoPath, onRepoChange } = require('./repo');

// --- database viewer/editor (main side) ---
// Thin proxy: every call is forwarded to a worker thread (db-worker.js) that
// owns the sql.js state, so loading a multi-megabyte database or running a slow
// user query never blocks the main process — PTY output, git status, and every
// other IPC stay live while a query runs. The worker is spawned lazily on the
// first database call (startup never pays for it) and holds each open database
// (with unsaved edits) in its own memory across calls.

const IDLE_TERMINATE_MS = 2 * 60 * 1000;

let worker = null;
let idleTimer = null;
let nextId = 1;
const pending = new Map(); // id -> resolve

function clearIdleTimer() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function scheduleIdleTerminate() {
  clearIdleTimer();
  if (!worker || pending.size > 0) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (pending.size === 0) stopDbWorker();
  }, IDLE_TERMINATE_MS);
  if (idleTimer.unref) idleTimer.unref();
}

function stopDbWorker() {
  clearIdleTimer();
  const w = worker;
  worker = null;
  for (const resolve of pending.values()) resolve({ ok: false, error: 'Database worker stopped' });
  pending.clear();
  if (w) {
    try { w.terminate(); } catch { /* already exited */ }
  }
}

function ensureWorker() {
  if (worker) return worker;
  const w = new Worker(path.join(__dirname, 'db-worker.js'));
  worker = w;
  w.on('message', ({ id, result, openCount }) => {
    const resolve = pending.get(id);
    if (resolve) { pending.delete(id); resolve(result); }
    if (openCount === 0 && pending.size === 0) scheduleIdleTerminate();
  });
  // A dead worker (OOM on a huge database, a sql.js crash) must not strand the
  // renderer's awaits or kill the app — fail the in-flight calls and start a
  // fresh worker (with no open databases) on the next call.
  const fail = (why) => {
    if (worker !== w) return;
    clearIdleTimer();
    for (const resolve of pending.values()) resolve({ ok: false, error: `Database worker ${why}` });
    pending.clear();
    worker = null;
  };
  w.on('error', (err) => { console.error('[db worker]', err); fail('crashed'); });
  w.on('exit', (code) => { if (code !== 0) fail(`exited (${code})`); });
  return w;
}

function call(method, args) {
  clearIdleTimer();
  return new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    ensureWorker().postMessage({ id, method, repo: getRepoPath(), args });
  });
}

ipcMain.handle('db-open', (_e, file) => call('db-open', { file }));
ipcMain.handle('db-close', (_e, rel) => {
  if (!worker) return { ok: true };
  const file = typeof rel === 'string' ? rel : rel && rel.file;
  return call('db-close', { file });
});
ipcMain.handle('db-table', (_e, { file, table, page }) => call('db-table', { file, table, page }));
ipcMain.handle('db-update-cell', (_e, { file, table, rowid, originalRow, column, value }) =>
  call('db-update-cell', { file, table, rowid, originalRow, column, value }));
ipcMain.handle('db-insert-row', (_e, { file, table, values }) => call('db-insert-row', { file, table, values }));
ipcMain.handle('db-delete-row', (_e, { file, table, rowid, originalRow }) =>
  call('db-delete-row', { file, table, rowid, originalRow }));
ipcMain.handle('db-query', (_e, { file, sql }) => call('db-query', { file, sql }));
ipcMain.handle('db-save', (_e, { file, force }) => call('db-save', { file, force }));

// Switching projects or worktrees frees every cached database (and its in-memory copy
// of the file) except those with unsaved edits, which are there when the user returns.
// Only bother if a worker exists — no databases were ever opened otherwise.
onRepoChange(() => { if (worker) call('close-clean', {}); });

module.exports = { stopDbWorker };
