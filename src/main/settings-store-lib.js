// Pure logic behind settings-store.js: the renderer's localStorage mirrored into
// a JSON file in the shared data dir, as a flat { key: stringValue } map.

// A hand-edited or truncated file must degrade to "no settings", never throw, and
// anything that isn't a string value is dropped (localStorage only holds strings).
function normalizeStore(raw) {
  const store = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return store;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') store[key] = value;
  }
  return store;
}

// Apply one batch of renderer writes ({ set: {key: value}, removed: [key] }) on top
// of the store. Applied per key onto whatever is on disk, so two windows changing
// different settings both keep their change instead of the last writer's whole
// snapshot winning.
function applyChanges(store, changes) {
  const next = { ...normalizeStore(store) };
  const { set, removed } = changes || {};
  if (Array.isArray(removed)) {
    for (const key of removed) if (typeof key === 'string') delete next[key];
  }
  Object.assign(next, normalizeStore(set));
  return next;
}

// Read the settings file, telling apart the ways it can fail, because each calls
// for a different reaction: `missing` (first run: seed it), `corrupt` (keep the bad
// file aside, then start over) and `unreadable` (it exists but this read failed, e.g.
// Windows EBUSY/EPERM under antivirus: never write over it). `readText` throws like
// fs.readFileSync; a transient failure is retried, calling `pause` in between.
function readStoreFile(readText, { attempts = 4, pause = () => {} } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    let text;
    try { text = readText(); } catch (err) {
      if (err.code === 'ENOENT') return { state: 'missing', store: null };
      if (attempt >= attempts) return { state: 'unreadable', store: null, error: err };
      pause();
      continue;
    }
    try {
      const raw = JSON.parse(text.replace(/^\uFEFF/, ''));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) return { state: 'ok', store: normalizeStore(raw) };
    } catch { /* corrupt */ }
    return { state: 'corrupt', store: null };
  }
}

// Fold a later batch into an earlier one that couldn't be written yet.
function mergeChanges(earlier, later) {
  const set = { ...normalizeStore(earlier && earlier.set) };
  const removed = new Set((earlier && earlier.removed) || []);
  for (const key of (later && Array.isArray(later.removed) ? later.removed : [])) { delete set[key]; removed.add(key); }
  for (const [key, value] of Object.entries(normalizeStore(later && later.set))) { set[key] = value; removed.delete(key); }
  return { set, removed: [...removed] };
}

module.exports = { normalizeStore, applyChanges, readStoreFile, mergeChanges };
