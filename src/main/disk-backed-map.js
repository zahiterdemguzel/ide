// A Map whose keys stay in memory but whose values live on disk until something
// reads them. An archived session's text-edit ops (`s.edits`) are the bulk of its
// record — whole file contents for every Write — and nothing reads them until the
// session is committed, reverted or resumed. Keeping only the paths in memory lets
// hundreds of archived sessions cost almost nothing while staying committable.
//
// Key-only operations (has/keys/size/delete/clear) never touch the disk, so the
// tracked-file list and "does another session own this path" checks stay free.
// Anything that needs a value (get/set/values/entries/iteration) loads the stored
// ops once via `loadValues()` (a Map of key -> value), after which this behaves
// exactly like a plain Map. A key deleted before the load stays deleted.
class DiskBackedMap extends Map {
  constructor(keys, loadValues, missingValue = () => [], { idleUnloadMs = 0 } = {}) {
    super();
    for (const key of keys) super.set(key, undefined);
    this.loadValues = loadValues;
    this.missingValue = missingValue;
    this.idleUnloadMs = idleUnloadMs;
    this.loaded = false;
    this._dirty = false;
    this._unloadTimer = null;
  }

  _clearUnloadTimer() {
    if (this._unloadTimer) {
      clearTimeout(this._unloadTimer);
      this._unloadTimer = null;
    }
  }

  _scheduleUnload() {
    if (!this.idleUnloadMs || this._dirty || !this.loadValues) return;
    this._clearUnloadTimer();
    this._unloadTimer = setTimeout(() => {
      this._unloadTimer = null;
      this.unload();
    }, this.idleUnloadMs);
    if (this._unloadTimer.unref) this._unloadTimer.unref();
  }

  ensureLoaded() {
    if (this.loaded) {
      this._scheduleUnload();
      return;
    }
    this.loaded = true;
    let stored = null;
    try { stored = this.loadValues(); } catch { stored = null; }
    for (const key of super.keys()) {
      const value = stored ? stored.get(key) : undefined;
      super.set(key, value === undefined ? this.missingValue() : value);
    }
    // Keep the loader only when idle re-offloading is enabled and unmodified.
    if (!this.idleUnloadMs || this._dirty) this.loadValues = null;
    else this._scheduleUnload();
  }

  // Drop loaded values back to disk when no mutations occurred since load.
  unload() {
    this._clearUnloadTimer();
    if (!this.loaded || this._dirty || !this.loadValues) return false;
    for (const key of super.keys()) super.set(key, undefined);
    this.loaded = false;
    return true;
  }

  // Prevent future idle unloading (e.g. when a session is resumed and becomes live).
  pin() {
    this._dirty = true;
    this._clearUnloadTimer();
    if (this.loaded) this.loadValues = null;
  }

  get(key) { this.ensureLoaded(); return super.get(key); }
  set(key, value) { this.pin(); this.ensureLoaded(); return super.set(key, value); }
  delete(key) {
    if (this.loaded) this.pin();
    return super.delete(key);
  }
  clear() {
    this.pin();
    return super.clear();
  }
  // Iteration reads each value through get(): a caller awaiting between steps can
  // outlast the idle unload, and a native iterator would then yield undefined.
  * entries() { for (const key of super.keys()) yield [key, this.get(key)]; }
  * values() { for (const key of super.keys()) yield this.get(key); }
  forEach(fn, thisArg) { this.ensureLoaded(); return super.forEach(fn, thisArg); }
  [Symbol.iterator]() { return this.entries(); }
}

// True when `map` is a DiskBackedMap whose values haven't been read back yet.
function isUnloaded(map) {
  return map instanceof DiskBackedMap && !map.loaded;
}

module.exports = { DiskBackedMap, isUnloaded };
