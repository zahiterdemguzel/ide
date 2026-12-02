// The phone's window onto the "Seen by AI" history: hook-server.js records every
// image a tool call handed the model, and these channels let a remote client list
// them and fetch one's bytes (listing never carries bytes — a screenshot is MBs).
const bridge = require('./remote-bridge');
const { createSeenStore } = require('./seen-images-store');

const store = createSeenStore();

bridge.handle('session-seen-images', async (_e, id) => ({ ok: true, images: store.list(String(id || '')) }));

bridge.handle('session-seen-image', async (_e, { id, index } = {}) => {
  const image = store.get(String(id || ''), Number(index));
  if (!image) return { ok: false, error: 'That image is no longer available.' };
  return { ok: true, mimeType: image.mimeType, base64: image.base64, label: image.label };
});

module.exports = { recordSeenImage: store.add, forgetSeenImages: store.drop };
