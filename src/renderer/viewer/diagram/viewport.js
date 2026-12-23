import { fitTransform, zoomAt, centerOn, transformCss } from '../../shared/diagram-view.js';

// --- diagram viewport ---
// Pan and zoom over the painted map. One transform on the element that holds all
// of it, so moving around costs a single style write rather than a re-render.
//
// Every listener is on the host element, not the document, so hiding the
// overlay is enough to make them unreachable — the panel is created once and
// lives for the session, exactly like the browser view.

const DRAG_THRESHOLD = 4; // px before a press on the map counts as a pan, not a click

export function createViewport(stage, host) {
  let t = { scale: 1, x: 0, y: 0 };
  let size = { width: 0, height: 0 };
  let dragging = null;
  let panned = false;
  let raf = 0;

  const view = () => ({ w: host.clientWidth, h: host.clientHeight });

  function applyNow() {
    stage.style.transform = transformCss(t);
  }

  function scheduleApply() {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      applyNow();
    });
  }

  function set(next, defer = false) {
    t = next;
    if (defer) scheduleApply();
    else {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      applyNow();
    }
  }

  function fit() {
    const { w, h } = view();
    set(fitTransform(size, w, h));
  }

  function onWheel(e) {
    e.preventDefault();
    const rect = host.getBoundingClientRect();
    // Ctrl+wheel is the pinch gesture a trackpad sends; both mean zoom here.
    const factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015));
    set(zoomAt(t, factor, e.clientX - rect.left, e.clientY - rect.top), true);
  }

  // Dragging pans from anywhere, cards included; a press that doesn't move stays
  // a click for whatever is under it.
  function onPointerDown(e) {
    if (e.button !== 0 && e.button !== 1) return;
    dragging = { x: e.clientX, y: e.clientY, ox: t.x, oy: t.y, moved: false };
  }

  function onPointerMove(e) {
    if (!dragging) return;
    const dx = e.clientX - dragging.x;
    const dy = e.clientY - dragging.y;
    if (!dragging.moved) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      dragging.moved = true;
      host.setPointerCapture(e.pointerId);
      host.classList.add('is-panning');
    }
    set({ scale: t.scale, x: dragging.ox + dx, y: dragging.oy + dy }, true);
  }

  function onPointerUp() {
    if (!dragging) return;
    panned = dragging.moved;
    dragging = null;
    host.classList.remove('is-panning');
  }

  // The click that ends a pan is not a click on the card it ended over.
  function onClickCapture(e) {
    if (panned) e.stopPropagation();
    panned = false;
  }

  host.addEventListener('wheel', onWheel, { passive: false });
  host.addEventListener('pointerdown', onPointerDown);
  host.addEventListener('pointermove', onPointerMove);
  host.addEventListener('pointerup', onPointerUp);
  host.addEventListener('pointercancel', onPointerUp);
  host.addEventListener('click', onClickCapture, true);

  return {
    // A newly opened level starts fitted; `keep` preserves the current framing,
    // for a redraw of the level the user is already looking at.
    load(diagram, keep = false) {
      size = { width: diagram.width, height: diagram.height };
      if (keep && t.scale) applyNow();
      else fit();
    },
    fit,
    zoomBy(factor) {
      const { w, h } = view();
      set(zoomAt(t, factor, w / 2, h / 2));
    },
    // Bring a card into view; one that is already fully visible stays put.
    reveal(rect) {
      const { w, h } = view();
      const left = t.x + rect.x * t.scale;
      const top = t.y + rect.y * t.scale;
      if (left >= 0 && top >= 0 && left + rect.width * t.scale <= w && top + rect.height * t.scale <= h) return;
      set(centerOn({ scale: Math.max(t.scale, 0.6) }, rect, w, h));
    },
  };
}
