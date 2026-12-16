// --- console drawer for the inline browser ---
//
// A Chrome-DevTools-shaped console pinned to the bottom of the browser overlay:
// it streams the guest page's console output (and uncaught errors), collapses
// consecutive repeats into a count, filters by level and text, and its prompt
// evaluates an expression *in the page* via `executeJavaScript`.
//
// It starts collapsed and stays a head row until the user opens it, so the page
// keeps the full height by default. Capture runs whether or not the drawer is
// open — opening it shows what the page already logged, exactly like DevTools.
//
// The pure parts (level naming, repeat collapsing, the filter predicate, value
// formatting) live in shared/web-console-lib.js and are unit-tested.
import { t } from '../../i18n/index.js';
import { levelName, makeEntry, appendEntry, matchesFilter, formatValue, MAX_ENTRIES } from '../shared/web-console-lib.js';

const webViewEl = document.getElementById('web-view');
const rootEl = document.getElementById('web-console');
const toggleEl = document.getElementById('web-console-toggle');
const resizeEl = document.getElementById('web-console-resize');
const logEl = document.getElementById('web-console-log');
const inputEl = document.getElementById('web-console-input');
const filterEl = document.getElementById('web-console-filter');
const levelEl = document.getElementById('web-console-level');
const clearBtn = document.getElementById('web-console-clear');
const errorsEl = document.getElementById('web-console-errors');
const warningsEl = document.getElementById('web-console-warnings');

let entries = [];
// The webview the prompt evaluates against — re-pointed by attachConsole() when
// terminateWeb() swaps in a fresh frame.
let frame = null;
// Command history for ↑/↓ at the prompt; `histIndex === history.length` is the
// live (not-yet-run) line.
const history = [];
let histIndex = 0;

let errorCount = 0;
let warningCount = 0;
let renderedErrors = -1;
let renderedWarnings = -1;
let dirtyFull = true;
let pendingOps = [];
let flushRaf = 0;
let lastRenderedEntry = null;
let lastRenderedRow = null;

const MIN_HEIGHT = 90;
const MAX_HEIGHT_RATIO = 0.8;

export const isConsoleOpen = () => !rootEl.classList.contains('collapsed');
const isConsoleVisible = () => isConsoleOpen() && (!webViewEl || webViewEl.style.display !== 'none');

export function setConsoleOpen(open) {
  rootEl.classList.toggle('collapsed', !open);
  if (open) {
    if (flushRaf) { cancelAnimationFrame(flushRaf); flushRaf = 0; }
    if (dirtyFull || pendingOps.length) flush();
    scrollToEnd();
    inputEl.focus();
  }
}

toggleEl.onclick = () => setConsoleOpen(!isConsoleOpen());

// --- capture ---

// `console-message` is the only capture hook that needs no guest preload, and it
// carries uncaught page errors too. Electron 31 passes (event, level, message,
// line, sourceId); newer builds pass a single event object — accept both.
function onConsoleMessage(e, level, message, line, sourceId) {
  const detail = typeof level === 'undefined' ? e : { level, message, lineNumber: line, sourceId };
  const src = detail.sourceId ? `${shortSource(detail.sourceId)}:${detail.lineNumber || 0}` : '';
  add(makeEntry('log', levelName(detail.level), detail.message, src));
}

const shortSource = (url) => String(url).split(/[\\/]/).pop() || String(url);

function updateBadges() {
  if (renderedErrors !== errorCount) {
    renderedErrors = errorCount;
    setBadge(errorsEl, errorCount, t('browser.levelError'));
  }
  if (renderedWarnings !== warningCount) {
    renderedWarnings = warningCount;
    setBadge(warningsEl, warningCount, t('browser.levelWarning'));
  }
}

function scheduleFlush() {
  if (flushRaf) return;
  flushRaf = requestAnimationFrame(() => {
    flushRaf = 0;
    flush();
  });
}

function add(entry) {
  const willDrop = entries.length >= MAX_ENTRIES ? entries[0] : null;
  const { added } = appendEntry(entries, entry);
  if (added) {
    if (entry.kind === 'log') {
      if (entry.level === 'error') errorCount++;
      else if (entry.level === 'warning') warningCount++;
    }
    if (willDrop && entries[0] !== willDrop && willDrop.kind === 'log') {
      if (willDrop.level === 'error') errorCount = Math.max(0, errorCount - 1);
      else if (willDrop.level === 'warning') warningCount = Math.max(0, warningCount - 1);
    }
    updateBadges();
  }
  if (!isConsoleVisible()) {
    dirtyFull = true;
    pendingOps.length = 0;
    return added;
  }
  if (added && willDrop && entries[0] !== willDrop) {
    dirtyFull = true;
    pendingOps.length = 0;
  } else if (!dirtyFull) {
    pendingOps.push({ added, entry: entries[entries.length - 1] });
  }
  scheduleFlush();
  return added;
}

// Chrome clears the console on a top-level navigation (no "preserve log" here),
// but keeps it across same-document navigations.
export function clearConsole() {
  entries = [];
  errorCount = 0;
  warningCount = 0;
  updateBadges();
  pendingOps.length = 0;
  dirtyFull = true;
  if (isConsoleVisible()) scheduleFlush();
}

// Point the drawer at a webview and start capturing from it. Called for the
// initial frame and again for the replacement frame terminateWeb() builds.
export function attachConsole(webFrame) {
  frame = webFrame;
  webFrame.addEventListener('console-message', onConsoleMessage);
  webFrame.addEventListener('did-start-loading', clearConsole);
}

// --- rendering ---

function filterState() {
  return { level: levelEl.value, text: filterEl.value };
}

function renderFull() {
  const state = filterState();
  const visible = entries.filter((e) => matchesFilter(e, state));
  const atEnd = logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 24;
  logEl.textContent = '';
  lastRenderedEntry = null;
  lastRenderedRow = null;
  if (!visible.length) {
    const empty = document.createElement('div');
    empty.className = 'wc-empty';
    empty.textContent = t(entries.length ? 'browser.consoleNoMatch' : 'browser.consoleEmpty');
    logEl.appendChild(empty);
  } else {
    const frag = document.createDocumentFragment();
    for (const entry of visible) {
      const row = rowFor(entry);
      frag.appendChild(row);
      lastRenderedEntry = entry;
      lastRenderedRow = row;
    }
    logEl.appendChild(frag);
  }
  updateBadges();
  if (atEnd) scrollToEnd();
}

function flush() {
  if (!isConsoleVisible()) {
    dirtyFull = true;
    pendingOps.length = 0;
    return;
  }
  if (dirtyFull) {
    dirtyFull = false;
    pendingOps.length = 0;
    renderFull();
    return;
  }
  if (!pendingOps.length) return;
  const ops = pendingOps;
  pendingOps = [];

  const state = filterState();
  const atEnd = logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 24;
  const frag = document.createDocumentFragment();
  let appendedAny = false;

  for (const op of ops) {
    if (!op.added) {
      if (op.entry === lastRenderedEntry && lastRenderedRow) {
        let countEl = lastRenderedRow.querySelector('.wc-count');
        if (!countEl) {
          countEl = document.createElement('span');
          countEl.className = 'wc-count';
          const srcEl = lastRenderedRow.querySelector('.wc-source');
          if (srcEl) lastRenderedRow.insertBefore(countEl, srcEl);
          else lastRenderedRow.appendChild(countEl);
        }
        countEl.textContent = String(op.entry.count);
      }
      continue;
    }
    if (!matchesFilter(op.entry, state)) continue;
    const row = rowFor(op.entry);
    frag.appendChild(row);
    lastRenderedEntry = op.entry;
    lastRenderedRow = row;
    appendedAny = true;
  }

  if (appendedAny) {
    const empty = logEl.querySelector('.wc-empty');
    if (empty) empty.remove();
    logEl.appendChild(frag);
  }
  if (atEnd) scrollToEnd();
}

function render() {
  dirtyFull = true;
  pendingOps.length = 0;
  if (isConsoleVisible()) renderFull();
  else updateBadges();
}

const MARKS = { log: '', input: '›', result: '‹' };

function rowFor(entry) {
  const row = document.createElement('div');
  row.className = `wc-row wc-${entry.kind === 'log' ? entry.level : entry.kind}`;
  const mark = document.createElement('span');
  mark.className = 'wc-mark';
  mark.textContent = MARKS[entry.kind] || '';
  const text = document.createElement('span');
  text.className = 'wc-text';
  text.textContent = entry.text;
  row.append(mark, text);
  if (entry.count > 1) {
    const count = document.createElement('span');
    count.className = 'wc-count';
    count.textContent = String(entry.count);
    row.appendChild(count);
  }
  if (entry.source) {
    const src = document.createElement('span');
    src.className = 'wc-source';
    src.textContent = entry.source;
    row.appendChild(src);
  }
  return row;
}

// Just the count plus a tooltip naming the level — a translated "3 errors"
// would need plural rules for one badge.
function setBadge(el, n, label) {
  el.hidden = !n;
  el.textContent = String(n);
  el.title = label;
}

const scrollToEnd = () => { logEl.scrollTop = logEl.scrollHeight; };

filterEl.addEventListener('input', render);
levelEl.addEventListener('change', render);
clearBtn.onclick = clearConsole;

// --- prompt ---

async function evaluate(expr) {
  add(makeEntry('input', 'info', expr));
  history.push(expr);
  histIndex = history.length;
  if (!frame) return;
  try {
    // `userGesture: true` so the expression may do what a click could (open a
    // window, enter fullscreen) — DevTools evaluates the same way.
    const value = await frame.executeJavaScript(`(function(){ return (${expr}); })()`, true);
    add(makeEntry('result', 'info', formatValue(value)));
  } catch (err) {
    add(makeEntry('log', 'error', err && err.message ? err.message : String(err)));
  }
}

inputEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    const expr = inputEl.value.trim();
    if (!expr) return;
    inputEl.value = '';
    evaluate(expr);
  } else if (e.key === 'ArrowUp' && histIndex > 0) {
    e.preventDefault();
    inputEl.value = history[--histIndex];
  } else if (e.key === 'ArrowDown' && histIndex < history.length) {
    e.preventDefault();
    histIndex++;
    inputEl.value = histIndex === history.length ? '' : history[histIndex];
  }
});

// --- drag to resize ---
//
// The drawer's height is a CSS variable so the webview above just reflows; the
// pointer capture is on the handle, but a drag over the webview would otherwise
// have its events swallowed by the guest process, so the frame is made
// pointer-inert for the duration of the drag.
resizeEl.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  resizeEl.setPointerCapture(e.pointerId);
  const startY = e.clientY;
  const startH = rootEl.getBoundingClientRect().height;
  if (frame) frame.style.pointerEvents = 'none';
  const onMove = (ev) => {
    const max = rootEl.parentElement.getBoundingClientRect().height * MAX_HEIGHT_RATIO;
    const h = Math.min(max, Math.max(MIN_HEIGHT, startH + (startY - ev.clientY)));
    rootEl.style.setProperty('--wc-height', `${Math.round(h)}px`);
  };
  const onUp = () => {
    resizeEl.removeEventListener('pointermove', onMove);
    resizeEl.removeEventListener('pointerup', onUp);
    resizeEl.removeEventListener('pointercancel', onUp);
    if (frame) frame.style.pointerEvents = '';
  };
  resizeEl.addEventListener('pointermove', onMove);
  resizeEl.addEventListener('pointerup', onUp);
  resizeEl.addEventListener('pointercancel', onUp);
});

render();
