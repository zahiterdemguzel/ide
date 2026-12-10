import { DEFAULT_EFFORT } from './effort-levels.js';

export const MAX_QUICK_MODELS = 6;

// Out of the box: GPT on the left, Claude on the right. GPT ids are moved onto the route
// Settings picks (gptModelId) when a button is used.
export const DEFAULT_QUICK_MODELS = ['codex:sol', 'codex:astra', 'haiku', 'sonnet', 'opus', 'fable'];

// Keeps the first MAX_QUICK_MODELS distinct non-empty string ids, in order.
export function normalizeQuickModels(raw) {
  if (!Array.isArray(raw)) return [...DEFAULT_QUICK_MODELS];
  const ids = raw.filter((id) => typeof id === 'string' && id);
  return [...new Set(ids)].slice(0, MAX_QUICK_MODELS);
}

export function parseQuickModels(json) {
  try { return normalizeQuickModels(JSON.parse(json)); }
  catch { return [...DEFAULT_QUICK_MODELS]; }
}

// Moves the item at `from` to `to` without mutating; out-of-range moves return the list as is.
export function moveItem(list, from, to) {
  if (from < 0 || from >= list.length || to < 0 || to >= list.length) return list;
  const next = [...list];
  next.splice(to, 0, next.splice(from, 1)[0]);
  return next;
}

// "Sol (latest, Codex)" -> "Sol": the button is narrow, the qualifier lives in its tooltip.
export function quickModelButtonLabel(fullName) {
  return fullName.replace(/\s*\(.*\)\s*$/, '') || fullName;
}

// Allow small pointer movements during a click without changing gears.
const EFFORT_DRAG_DISTANCE = 12;

export function quickModelDragEffort(deltaY) {
  if (deltaY <= -EFFORT_DRAG_DISTANCE) return 'high';
  if (deltaY >= EFFORT_DRAG_DISTANCE) return 'low';
  return DEFAULT_EFFORT;
}

export function initQuickModelGestures(container, { launch, preview }) {
  let press = null;
  const modelButton = (event) => event.target.closest('.quick-model-btn');

  function clearPress() {
    if (!press) return;
    const { button, pointerId } = press;
    press = null;
    if (button.hasPointerCapture(pointerId)) button.releasePointerCapture(pointerId);
    preview(button, null);
  }

  container.addEventListener('pointerdown', (event) => {
    const button = modelButton(event);
    if (!button || button.disabled || press || !event.isPrimary || event.button !== 0 || event.ctrlKey) return;
    press = { button, pointerId: event.pointerId, startY: event.clientY, effort: DEFAULT_EFFORT };
    button.setPointerCapture(event.pointerId);
    preview(button, press.effort);
  });

  container.addEventListener('pointermove', (event) => {
    if (press?.pointerId !== event.pointerId) return;
    const effort = quickModelDragEffort(event.clientY - press.startY);
    if (effort === press.effort) return;
    press.effort = effort;
    preview(press.button, effort);
  });

  container.addEventListener('pointerup', (event) => {
    if (press?.pointerId !== event.pointerId) return;
    const { button, startY } = press;
    clearPress();
    if (event.button === 0 && !button.disabled && !container.hidden) {
      launch(button, quickModelDragEffort(event.clientY - startY));
    }
  });

  for (const type of ['pointercancel', 'lostpointercapture']) {
    container.addEventListener(type, (event) => {
      if (press?.pointerId === event.pointerId) clearPress();
    });
  }
  container.addEventListener('contextmenu', clearPress);
  container.ownerDocument.defaultView.addEventListener('blur', clearPress);

  // Pointer activation is handled on release, even when it happens outside the button.
  container.addEventListener('click', (event) => {
    const button = modelButton(event);
    if (button && !press && event.detail === 0) launch(button, DEFAULT_EFFORT);
  });

  container.addEventListener('keydown', (event) => {
    if (press && event.key === 'Escape') {
      clearPress();
      return;
    }
    if (press || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const button = modelButton(event);
    if (!button || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    event.preventDefault();
    if (!event.repeat) launch(button, event.key === 'ArrowUp' ? 'high' : 'low');
  });
}
