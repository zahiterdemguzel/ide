// Pure (Electron-free) per-session history of the images an agent was shown, so a
// phone that connects later — or opens the chat late — can still look at them. The
// desktop's own "Seen by AI" panel keeps its copy in the renderer; this one lives in
// main because the phone has no renderer to ask. Bytes are base64, newest last.

const DEFAULT_MAX_IMAGES = 30;
// Base64 screenshots run to megabytes; the byte cap keeps a screenshot-heavy session
// from holding tens of MB in memory forever.
const DEFAULT_MAX_BYTES = 48 * 1024 * 1024;
// Global byte cap across all sessions so many open sessions cannot collectively
// retain hundreds of megabytes of base64 screenshots in RAM.
const DEFAULT_GLOBAL_MAX_BYTES = 96 * 1024 * 1024;

function createSeenStore({
  maxImages = DEFAULT_MAX_IMAGES,
  maxBytes = DEFAULT_MAX_BYTES,
  globalMaxBytes = DEFAULT_GLOBAL_MAX_BYTES,
} = {}) {
  const bySession = new Map(); // id -> { nextIndex, bytes, images: [{ index, tool, label, at, mimeType, base64 }] }
  let totalBytes = 0;

  function historyFor(id) {
    let history = bySession.get(id);
    if (!history) {
      history = { nextIndex: 1, bytes: 0, images: [] };
      bySession.set(id, history);
    } else {
      // Touch for LRU ordering: oldest-used sessions sit at the front of the Map.
      bySession.delete(id);
      bySession.set(id, history);
    }
    return history;
  }

  function shiftOldest(history) {
    const removed = history.images.shift();
    if (!removed) return;
    history.bytes -= removed.base64.length;
    totalBytes -= removed.base64.length;
  }

  function trim(history) {
    while (history.images.length > 1 && (history.images.length > maxImages || history.bytes > maxBytes)) {
      shiftOldest(history);
    }
  }

  function trimGlobal(currentId) {
    while (totalBytes > globalMaxBytes) {
      let evicted = false;
      for (const [sid, history] of bySession) {
        if (sid === currentId) continue;
        if (history.images.length > 0) {
          shiftOldest(history);
          if (history.images.length === 0) bySession.delete(sid);
          evicted = true;
          break;
        }
      }
      if (evicted) continue;
      const cur = bySession.get(currentId);
      if (cur && cur.images.length > 1) {
        shiftOldest(cur);
        continue;
      }
      break;
    }
  }

  return {
    add(id, { tool, label, at, mimeType, base64 }) {
      const history = historyFor(id);
      const index = history.nextIndex++;
      history.images.push({ index, tool, label, at, mimeType, base64 });
      history.bytes += base64.length;
      totalBytes += base64.length;
      trim(history);
      trimGlobal(id);
      return index;
    },
    // What the phone lists: everything except the bytes.
    list(id) {
      const history = bySession.get(id);
      return history ? history.images.map(({ base64, ...info }) => ({ ...info, bytes: base64.length })) : [];
    },
    get(id, index) {
      const history = bySession.get(id);
      return history ? history.images.find((image) => image.index === index) || null : null;
    },
    drop(id) {
      const history = bySession.get(id);
      if (history) {
        totalBytes -= history.bytes;
        bySession.delete(id);
      }
    },
  };
}

module.exports = { createSeenStore, DEFAULT_GLOBAL_MAX_BYTES };
