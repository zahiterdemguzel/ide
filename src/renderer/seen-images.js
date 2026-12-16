// "Seen by AI" panel: a column to the right of the session terminal listing every
// image a tool call showed the model (a Read of an image file, an MCP screenshot),
// in the order the model saw them (oldest at the top, newest at the bottom). Main extracts them from PostToolUse hooks (seen-images-lib.js) and
// pushes `session-image`; sessions.js calls showSeenImagesFor() whenever the
// active session changes. The terminal host's ResizeObserver (panes.js) refits the
// terminal when the panel opens or closes.

// Each entry holds a full data URL, so bound the per-session history.
const MAX_IMAGES_PER_SESSION = 60;
// Whether the user wants the panel open; it only shows when the session has images.
const PANEL_OPEN_STORE = 'ide.seenPanelOpen';

const centerBody = document.getElementById('center-body');
const panel = document.getElementById('seen-panel');
const list = document.getElementById('seen-list');
const toggleBtn = document.getElementById('session-seen');
const countEl = document.getElementById('session-seen-count');

const imagesBySession = new Map();
let shownSessionId = null;
let panelOpen = localStorage.getItem(PANEL_OPEN_STORE) !== 'false';

const timeOf = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

function entryElement(image) {
  const item = document.createElement('figure');
  item.className = 'seen-item';
  const img = document.createElement('img');
  img.src = image.src;
  img.alt = image.label;
  img.loading = 'lazy';
  img.addEventListener('click', () => openLightbox(image));
  const caption = document.createElement('figcaption');
  caption.textContent = `${image.label} · ${timeOf(image.at)}`;
  caption.title = `${image.tool} — ${image.label}`;
  item.append(img, caption);
  return item;
}

function render() {
  const images = imagesBySession.get(shownSessionId) || [];
  toggleBtn.hidden = !images.length;
  countEl.textContent = images.length ? String(images.length) : '';
  toggleBtn.setAttribute('aria-pressed', String(panelOpen));
  const visible = panelOpen && images.length > 0;
  panel.hidden = !visible;
  centerBody.classList.toggle('seen-open', visible);
  list.replaceChildren(...images.map(entryElement));
}

export function showSeenImagesFor(sessionId) {
  shownSessionId = sessionId;
  render();
}

export function clearSeenImages(id) {
  imagesBySession.delete(id);
  if (shownSessionId === id) {
    closeLightbox();
    render();
  }
}

function setPanelOpen(open) {
  panelOpen = open;
  localStorage.setItem(PANEL_OPEN_STORE, String(open));
  render();
}

// Full-size view of one image over the whole window; any click or Escape closes it.
// Scrolling the wheel/trackpad down steps to the next (newer) image, up to the previous.
let lightbox = null;
let lightboxImage = null;
let lightboxCaption = null;
let lightboxIndex = 0;

// A trackpad fires dozens of wheel events per swipe (plus inertia), so accumulate
// delta and ignore further input briefly after each step: one swipe = one image.
const WHEEL_STEP_THRESHOLD = 40;
const WHEEL_COOLDOWN_MS = 220;
let wheelDelta = 0;
let wheelLockedUntil = 0;

function showLightboxAt(index) {
  const images = imagesBySession.get(shownSessionId) || [];
  if (!images.length) { closeLightbox(); return; }
  lightboxIndex = Math.max(0, Math.min(images.length - 1, index));
  const image = images[lightboxIndex];
  lightboxImage.src = image.src;
  lightboxImage.alt = image.label;
  lightboxCaption.textContent = `${image.tool} — ${image.label} · ${timeOf(image.at)} (${lightboxIndex + 1}/${images.length})`;
}

function openLightbox(image) {
  closeLightbox();
  lightbox = document.createElement('div');
  lightbox.className = 'seen-lightbox';
  lightboxImage = document.createElement('img');
  lightboxCaption = document.createElement('div');
  lightboxCaption.className = 'seen-lightbox-caption';
  lightbox.append(lightboxImage, lightboxCaption);
  lightbox.addEventListener('click', closeLightbox);
  lightbox.addEventListener('wheel', onLightboxWheel, { passive: false });
  document.body.appendChild(lightbox);
  const images = imagesBySession.get(shownSessionId) || [];
  showLightboxAt(Math.max(0, images.indexOf(image)));
}
function closeLightbox() {
  if (lightbox) { lightbox.remove(); lightbox = null; }
  lightboxImage = null;
  lightboxCaption = null;
  wheelDelta = 0;
}

function onLightboxWheel(e) {
  e.preventDefault();
  const now = performance.now();
  if (now < wheelLockedUntil) return;
  wheelDelta += e.deltaY;
  if (Math.abs(wheelDelta) < WHEEL_STEP_THRESHOLD) return;
  showLightboxAt(lightboxIndex + Math.sign(wheelDelta));
  wheelDelta = 0;
  wheelLockedUntil = now + WHEEL_COOLDOWN_MS;
}

document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && lightbox) closeLightbox(); });

toggleBtn.addEventListener('click', () => setPanelOpen(!panelOpen));
document.getElementById('seen-close').addEventListener('click', () => setPanelOpen(false));

window.api.onSessionImage(({ id, src, tool, label, at }) => {
  const images = imagesBySession.get(id) || [];
  const entry = { src, tool, label, at };
  images.push(entry);
  const trimmed = images.length > MAX_IMAGES_PER_SESSION;
  if (trimmed) images.shift();
  imagesBySession.set(id, images);
  if (id === shownSessionId) {
    toggleBtn.hidden = false;
    countEl.textContent = String(images.length);
    toggleBtn.setAttribute('aria-pressed', String(panelOpen));
    const visible = panelOpen;
    panel.hidden = !visible;
    centerBody.classList.toggle('seen-open', visible);
    if (trimmed && list.firstElementChild) list.firstElementChild.remove();
    list.appendChild(entryElement(entry));
    // Oldest first, so the image that just arrived is at the bottom: keep it in view.
    list.scrollTop = list.scrollHeight;
  }
});
window.api.onSessionEvicted(({ ids }) => { for (const id of ids) imagesBySession.delete(id); });
