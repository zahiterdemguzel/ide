// Pure (Electron-free) per-session history of the images an agent was shown, so a
// phone that connects later — or opens the chat late — can still look at them. The
// desktop's own "Seen by AI" panel keeps its copy in the renderer; this one lives in
// main because the phone has no renderer to ask. Bytes are base64, newest last.

const DEFAULT_MAX_IMAGES = 30;
// Base64 screenshots run to megabytes; the byte cap keeps a screenshot-heavy session
// from holding tens of MB in memory forever.
const DEFAULT_MAX_BYTES = 48 * 1024 * 1024;

function createSeenStore({ maxImages = DEFAULT_MAX_IMAGES, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  const bySession = new Map(); // id -> { nextIndex, images: [{ index, tool, label, at, mimeType, base64 }] }

  function historyFor(id) {
    let history = bySession.get(id);
    if (!history) bySession.set(id, (history = { nextIndex: 1, images: [] }));
    return history;
  }

  function trim(history) {
    let bytes = history.images.reduce((sum, image) => sum + image.base64.length, 0);
    while (history.images.length > 1 && (history.images.length > maxImages || bytes > maxBytes)) {
      bytes -= history.images.shift().base64.length;
    }
  }

  return {
    add(id, { tool, label, at, mimeType, base64 }) {
      const history = historyFor(id);
      const index = history.nextIndex++;
      history.images.push({ index, tool, label, at, mimeType, base64 });
      trim(history);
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
    drop(id) { bySession.delete(id); },
  };
}

module.exports = { createSeenStore };
