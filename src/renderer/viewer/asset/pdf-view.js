import { assetBtn } from './ui.js';
import { openPdf, renderPageCanvas } from './pdf-doc.js';

// Read-only PDF preview: every page rendered by pdf.js as a canvas in a
// vertical scroll, with −/+/reset zoom and a page-count readout. Pages render
// sequentially so the first page appears immediately even in a long document.
// An Edit button hands off to the page-level editor (pdf-editor.js).
export async function renderPdfView(base64, body, tools, registerSub, onEdit) {
  let destroyed = false;
  let doc = null;
  let observer = null;
  let renderToken = 0;
  let slots = [];

  const evictSlot = (slot) => {
    if (slot.canvas) {
      slot.canvas.width = 0;
      slot.canvas.height = 0;
      slot.canvas.remove();
      slot.canvas = null;
    }
    slot.rendering = false;
    slot.rendered = false;
  };

  registerSub(() => {
    destroyed = true;
    renderToken++;
    if (observer) { observer.disconnect(); observer = null; }
    for (const s of slots) evictSlot(s);
    slots = [];
    if (doc) { doc.destroy(); doc = null; }
  });

  const loaded = await openPdf(base64);
  if (destroyed) { loaded.destroy(); return; }
  doc = loaded;

  // Estimate page aspect from page 1 so placeholder slots keep scroll height accurate.
  let defaultAspect = 1.414;
  try {
    const firstPage = await doc.getPage(1);
    if (destroyed) { firstPage.cleanup(); return; }
    const vp = firstPage.getViewport({ scale: 1 });
    if (vp.width > 0 && vp.height > 0) defaultAspect = vp.height / vp.width;
    firstPage.cleanup();
  } catch { /* fallback to A4 aspect */ }
  if (destroyed) return;

  const container = document.createElement('div');
  container.className = 'pdf-pages';
  body.appendChild(container);

  let zoom = 1;

  const label = document.createElement('span');
  label.className = 'asset-note';
  label.textContent = doc.numPages === 1 ? '1 page' : `${doc.numPages} pages`;

  // Fit the page width to the pane at zoom 1, with a sane floor/ceiling.
  const baseWidth = () => Math.min(Math.max(body.clientWidth - 48, 320), 1200);

  async function renderSlot(slot, token, width) {
    if (destroyed || token !== renderToken || slot.rendered || slot.rendering || !doc) return;
    slot.rendering = true;
    try {
      const page = await doc.getPage(slot.pageNum);
      if (destroyed || token !== renderToken || !slot.visible) {
        page.cleanup();
        return;
      }
      const canvas = await renderPageCanvas(page, width);
      if (destroyed || token !== renderToken || !slot.visible) {
        canvas.width = 0;
        canvas.height = 0;
        return;
      }
      canvas.className = 'pdf-page';
      const dpr = window.devicePixelRatio || 1;
      slot.el.style.width = `${Math.ceil(canvas.width / dpr)}px`;
      slot.el.style.height = `${Math.ceil(canvas.height / dpr)}px`;
      slot.el.replaceChildren(canvas);
      slot.canvas = canvas;
      slot.rendered = true;
    } catch (e) {
      if (destroyed || token !== renderToken) return;
      const err = document.createElement('div');
      err.textContent = `Could not render page ${slot.pageNum}: ` + (e && e.message ? e.message : e);
      slot.el.replaceChildren(err);
    } finally {
      slot.rendering = false;
    }
  }

  function renderAll() {
    const token = ++renderToken;
    if (observer) { observer.disconnect(); observer = null; }
    for (const s of slots) evictSlot(s);
    slots = [];
    container.innerHTML = '';

    const width = baseWidth() * zoom;
    const estHeight = Math.round(width * defaultAspect);
    const slotByEl = new Map();
    const frag = document.createDocumentFragment();

    for (let n = 1; n <= doc.numPages; n++) {
      const el = document.createElement('div');
      el.className = 'pdf-page-slot';
      el.style.width = `${Math.ceil(width)}px`;
      el.style.height = `${estHeight}px`;
      const slot = { pageNum: n, el, canvas: null, visible: false, rendered: false, rendering: false };
      slots.push(slot);
      slotByEl.set(el, slot);
      frag.appendChild(el);
    }
    container.appendChild(frag);

    observer = new IntersectionObserver((entries) => {
      if (destroyed || token !== renderToken) return;
      for (const entry of entries) {
        const slot = slotByEl.get(entry.target);
        if (!slot) continue;
        slot.visible = entry.isIntersecting;
        if (entry.isIntersecting) {
          renderSlot(slot, token, width);
        } else if (slot.rendered || slot.canvas) {
          evictSlot(slot);
        }
      }
    }, { root: body, rootMargin: '200% 0px' });

    for (const slot of slots) observer.observe(slot.el);
  }

  const setZoom = (z) => { zoom = Math.min(Math.max(z, 0.25), 4); renderAll(); };
  tools.append(
    label,
    assetBtn('−', () => setZoom(zoom / 1.25)),
    assetBtn('+', () => setZoom(zoom * 1.25)),
    assetBtn('Reset', () => setZoom(1)),
  );
  if (onEdit) {
    const edit = assetBtn('Edit', onEdit);
    edit.title = 'Edit pages — rotate, delete, reorder';
    tools.append(edit);
  }

  renderAll();
}
