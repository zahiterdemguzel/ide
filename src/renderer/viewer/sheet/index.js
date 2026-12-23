import { colToLetter, toA1, parseA1, mergesAfterInsert, mergesAfterDelete } from '../../shared/sheet-model.js';
import { csvCell } from '../../shared/sheet-csv.js';
import { toModel, csvModel, computeSheet, serialize, formatValue, key } from './workbook.js';
import { refreshGit } from '../../git-pane.js';
import { t } from '../../../i18n/index.js';

// --- spreadsheet viewer: CSV / XLSX preview + editor ---
// Opens tabular files in an editable grid with sheet tabs, a formula bar, live
// formula recalculation (the dependency-free engine in shared/sheet-formula.js),
// number formats, and save-back to disk. SheetJS does the file I/O and is
// dynamically imported so the library never costs app startup. The grid is a
// plain <table> (sticky header row + row-number column via CSS); edits live in
// memory until Save / Ctrl+S, mirroring the text file editor.

const view = document.getElementById('sheet-view');
const body = document.getElementById('sheet-body');
const tabsEl = document.getElementById('sheet-tabs');
const fileLabel = document.getElementById('sheet-file');
const nameBox = document.getElementById('sheet-name-box');
const formulaBox = document.getElementById('sheet-formula-box');
const saveBtn = document.getElementById('sheet-save');
const boldBtn = document.getElementById('sheet-bold');
const italicBtn = document.getElementById('sheet-italic');
const numFmtSel = document.getElementById('sheet-numfmt');
const openExtBtn = document.getElementById('sheet-open-ext');

const PAD_ROWS = 24, PAD_COLS = 6;     // blank room past the used range for new data
const MAX_ROWS = 4000, MAX_COLS = 256; // render caps so a huge sheet can't freeze the UI
const DEFAULT_COL_W = 84;
const ROW_H = 23;                      // fixed row height (22px cell + 1px border)
const OVERSCAN = 15;                   // extra rows rendered above/below viewport

let XLSX = null;          // the SheetJS namespace, loaded once on first open
let state = null;         // { file, ext, model, dirty, sel, editing, tdMap, computed, hasFormulas, truncated, ... }
let loadToken = 0;        // monotonic token to cancel stale async loads on hide/reopen

window.addEventListener('beforeunload', (e) => {
  if (state?.dirty) { e.preventDefault(); e.returnValue = ''; }
});

// Returns false when the user chose to stay with their unsaved edits.
export function hideSheet() {
  if (state?.editing) commitEdit();
  if (state?.dirty && !window.confirm(t('sheet.discard'))) return false;
  loadToken++;
  if (state) {
    if (state.keydown) document.removeEventListener('keydown', state.keydown, true);
    if (state.onScroll) body.removeEventListener('scroll', state.onScroll);
    if (state.scrollRaf) cancelAnimationFrame(state.scrollRaf);
  }
  view.style.display = 'none';
  body.innerHTML = '';
  tabsEl.innerHTML = '';
  state = null;
  return true;
}

export async function showSheet(file, ext) {
  const token = ++loadToken;
  if (state) {
    if (state.keydown) document.removeEventListener('keydown', state.keydown, true);
    if (state.onScroll) body.removeEventListener('scroll', state.onScroll);
    if (state.scrollRaf) cancelAnimationFrame(state.scrollRaf);
    state = null;
  }
  view.style.display = 'flex';
  fileLabel.textContent = file;
  body.innerHTML = `<div class="sheet-loading">${t('sheet.loading')}</div>`;
  tabsEl.innerHTML = '';
  resetToolbar();

  try {
    if (!XLSX) XLSX = await import('xlsx');
  } catch (e) {
    if (token !== loadToken) return;
    body.innerHTML = `<div class="sheet-error">${esc(t('sheet.loadFailed'))}: ${esc(e.message || e)}</div>`;
    return;
  }
  if (token !== loadToken) return;

  const isCsv = ext === 'csv' || ext === 'tsv';
  const r = isCsv ? await window.api.readText(file) : await window.api.readAsset(file);
  if (token !== loadToken) return;
  if (!r.ok) { body.innerHTML = `<div class="sheet-error">${esc(r.error || t('sheet.readFailed'))}</div>`; return; }

  let model;
  try {
    model = isCsv ? csvModel(r.text, ext) : toModel(XLSX, r.base64);
  } catch (e) {
    body.innerHTML = `<div class="sheet-error">${esc(t('sheet.parseFailed'))}: ${esc(e.message || e)}</div>`;
    return;
  }

  state = {
    file, ext, model, isCsv, revision: 0, dirty: false, sel: null, editing: null,
    tdMap: new Map(), colHeadMap: new Map(), rowHeadMap: new Map(),
    selEls: { cells: [], active: null, cols: [], rows: [] },
    computed: null, hasFormulas: false, truncated: false,
    winStart: 0, winEnd: 0, tbody: null, covered: null, anchorSpan: null,
    onScroll: null, scrollRaf: 0,
  };
  state.keydown = onKeydown;
  document.addEventListener('keydown', onKeydown, true);
  saveBtn.hidden = false;
  setDirty(false);
  openExtBtn.onclick = () => window.api.openAssetExternal(file);

  renderTabs();
  renderGrid();
  select(0, 0);
}

function sheet() { return state.model.sheets[state.model.active]; }
function cellAt(c, r) { return sheet().cells.get(key(c, r)) || null; }

// What an editor shows for a cell: its formula, else the literal as stored.
function cellText(cell) {
  if (!cell) return '';
  if (cell.f != null) return '=' + cell.f;
  return cell.v == null ? '' : String(cell.v);
}

// ── recompute ────────────────────────────────────────────────────────────────
function recompute() {
  state.computed = computeSheet(sheet());
  state.hasFormulas = state.computed.size > 0;
}

// The value to show in a cell: a formula's computed result, else the literal,
// formatted through the cell's number format.
function displayValue(c, r) {
  const cell = cellAt(c, r);
  if (!cell) return '';
  const val = cell.f != null ? (state.computed ? state.computed.get(key(c, r)) : cell.v) : cell.v;
  return formatValue(XLSX, cell.z, val);
}

// ── grid rendering ───────────────────────────────────────────────────────────
function renderGrid() {
  const s = sheet();
  recompute();
  if (state.onScroll) { body.removeEventListener('scroll', state.onScroll); state.onScroll = null; }
  if (state.scrollRaf) { cancelAnimationFrame(state.scrollRaf); state.scrollRaf = 0; }
  state.tdMap.clear();
  state.colHeadMap.clear();
  state.rowHeadMap.clear();
  state.selEls = { cells: [], active: null, cols: [], rows: [] };

  const usedRows = Math.max(s.nRows, 1) + PAD_ROWS;
  const usedCols = Math.max(s.nCols, 1) + PAD_COLS;
  const nRows = Math.min(usedRows, MAX_ROWS);
  const nCols = Math.min(usedCols, MAX_COLS);
  state.truncated = usedRows > MAX_ROWS || usedCols > MAX_COLS;
  state.nRows = nRows; state.nCols = nCols;

  // Cells covered by a merge (but not its top-left anchor) are not rendered.
  const covered = new Set();
  const anchorSpan = new Map();
  for (const m of s.merges) {
    anchorSpan.set(key(m.c1, m.r1), { cs: m.c2 - m.c1 + 1, rs: m.r2 - m.r1 + 1 });
    for (let r = m.r1; r <= m.r2; r++) for (let c = m.c1; c <= m.c2; c++) if (!(c === m.c1 && r === m.r1)) covered.add(key(c, r));
  }
  state.covered = covered;
  state.anchorSpan = anchorSpan;

  const table = document.createElement('table');
  table.className = 'sheet-table';

  const colgroup = document.createElement('colgroup');
  colgroup.appendChild(document.createElement('col')); // row-number column
  for (let c = 0; c < nCols; c++) {
    const col = document.createElement('col');
    col.style.width = (s.cols[c] || DEFAULT_COL_W) + 'px';
    colgroup.appendChild(col);
  }
  table.appendChild(colgroup);

  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  hr.appendChild(corner());
  for (let c = 0; c < nCols; c++) {
    const th = document.createElement('th');
    th.className = 'sheet-colhead';
    th.textContent = colToLetter(c);
    th.dataset.c = c;
    state.colHeadMap.set(c, th);
    hr.appendChild(th);
  }
  thead.appendChild(hr);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  state.tbody = tbody;
  table.appendChild(tbody);

  body.innerHTML = '';
  body.scrollTop = 0;
  body.appendChild(table);
  if (state.truncated) {
    const note = document.createElement('div');
    note.className = 'sheet-trunc-note';
    note.textContent = t('sheet.truncated');
    body.appendChild(note);
  }

  state.winStart = -1;
  state.winEnd = -1;
  renderVisibleRows(true);

  state.onScroll = () => {
    if (state.scrollRaf) return;
    state.scrollRaf = requestAnimationFrame(() => {
      state.scrollRaf = 0;
      if (state) renderVisibleRows(false);
    });
  };
  body.addEventListener('scroll', state.onScroll, { passive: true });

  table.addEventListener('mousedown', onCellMouseDown);
  table.addEventListener('mouseover', onCellMouseOver);
  table.addEventListener('dblclick', onCellDblClick);
}

function makeSpacerRow(heightPx, colSpan) {
  const tr = document.createElement('tr');
  tr.className = 'sheet-spacer';
  const td = document.createElement('td');
  td.colSpan = colSpan;
  td.style.height = heightPx + 'px';
  td.style.padding = '0';
  td.style.border = '0';
  tr.appendChild(td);
  return tr;
}

// Virtualize tbody rows: render only rows within the scroll viewport + overscan,
// keeping top/bottom spacer rows so scrollbars and sticky headers stay accurate.
function renderVisibleRows(force) {
  if (!state || !state.tbody) return;
  const { nRows, nCols, covered, anchorSpan } = state;
  const viewH = body.clientHeight || 600;
  const scrollTop = body.scrollTop;
  let start = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN);
  let end = Math.min(nRows, Math.ceil((scrollTop + viewH) / ROW_H) + OVERSCAN);

  // Keep the currently edited row mounted so scrolling doesn't drop the input.
  if (state.editing) {
    if (state.editing.r < start) start = state.editing.r;
    if (state.editing.r >= end) end = Math.min(nRows, state.editing.r + 1);
  }

  // Expand window to include any merged-cell range overlapping [start, end).
  const merges = sheet().merges;
  if (merges && merges.length) {
    for (const m of merges) {
      if (m.r2 >= start && m.r1 < end) {
        if (m.r1 < start) start = m.r1;
        if (m.r2 + 1 > end) end = Math.min(nRows, m.r2 + 1);
      }
    }
  }

  if (!force && start === state.winStart && end === state.winEnd) return;
  state.winStart = start;
  state.winEnd = end;

  state.tdMap.clear();
  state.rowHeadMap.clear();
  state.selEls = { cells: [], active: null, cols: [], rows: [] };

  const frag = document.createDocumentFragment();
  if (start > 0) frag.appendChild(makeSpacerRow(start * ROW_H, nCols + 1));

  for (let r = start; r < end; r++) {
    const tr = document.createElement('tr');
    const rh = document.createElement('th');
    rh.className = 'sheet-rowhead';
    rh.textContent = r + 1;
    rh.dataset.r = r;
    state.rowHeadMap.set(r, rh);
    tr.appendChild(rh);
    for (let c = 0; c < nCols; c++) {
      const k = key(c, r);
      if (covered.has(k)) continue;
      const td = document.createElement('td');
      td.className = 'sheet-cell';
      td.dataset.c = c; td.dataset.r = r;
      const span = anchorSpan.get(k);
      if (span) { td.colSpan = span.cs; td.rowSpan = span.rs; }
      paintCell(td, c, r);
      state.tdMap.set(k, td);
      tr.appendChild(td);
    }
    frag.appendChild(tr);
  }

  if (end < nRows) frag.appendChild(makeSpacerRow((nRows - end) * ROW_H, nCols + 1));
  state.tbody.replaceChildren(frag);
  if (state.sel) paintSelection(false);
}

function corner() { const th = document.createElement('th'); th.className = 'sheet-corner'; return th; }

// Paint one cell's text + style. Numbers right-align unless overridden.
function paintCell(td, c, r) {
  const cell = cellAt(c, r);
  const text = displayValue(c, r);
  td.textContent = text;
  td.className = 'sheet-cell';
  const computed = cell && cell.f != null && state.computed ? state.computed.get(key(c, r)) : (cell ? cell.n ?? cell.v : null);
  const isNum = typeof computed === 'number';
  td.style.cssText = '';
  if (cell && cell.s) {
    const st = cell.s;
    if (st.bold) td.style.fontWeight = 'bold';
    if (st.italic) td.style.fontStyle = 'italic';
    if (st.underline) td.style.textDecoration = 'underline';
    if (st.color) td.style.color = st.color;
    if (st.bg) td.style.background = st.bg;
    if (st.align) td.style.textAlign = st.align;
    else if (isNum) td.style.textAlign = 'right';
  } else if (isNum) {
    td.style.textAlign = 'right';
  }
  if (typeof computed === 'string' && computed.startsWith('#')) td.classList.add('sheet-cell-err');
}

function repaint(c, r) {
  const td = state.tdMap.get(key(c, r));
  if (!td) return;
  paintCell(td, c, r);
  if (state.sel) {
    const { c1, r1, c2, r2 } = selRect();
    if (c >= c1 && c <= c2 && r >= r1 && r <= r2) td.classList.add('sel');
    if (c === state.sel.ac && r === state.sel.ar) td.classList.add('active');
  }
}

// Repaint every rendered cell (after an edit that may ripple through formulas).
function repaintAll() {
  recompute();
  for (const [k, td] of state.tdMap) { const [c, r] = k.split(',').map(Number); paintCell(td, c, r); }
  if (state.sel) paintSelection(false);
}

// Repaint a cell or range: only recompute & repaintAll when formulas exist.
function repaintAfterValueEdit(cells) {
  if (state.hasFormulas) { repaintAll(); return; }
  for (const [c, r] of cells) repaint(c, r);
}

function ensureRowMounted(r) {
  if (r < state.winStart || r >= state.winEnd) {
    const targetTop = Math.max(0, r * ROW_H - Math.floor((body.clientHeight || 400) / 3));
    body.scrollTop = targetTop;
    renderVisibleRows(true);
  }
}

// ── selection ────────────────────────────────────────────────────────────────
function select(c, r, extend = false) {
  if (!state.sel || !extend) state.sel = { ac: c, ar: r, fc: c, fr: r };
  else { state.sel.fc = c; state.sel.fr = r; }
  ensureRowMounted(r);
  paintSelection(true);
  syncToolbarToSelection();
}

function selRect() {
  const s = state.sel;
  return { c1: Math.min(s.ac, s.fc), r1: Math.min(s.ar, s.fr), c2: Math.max(s.ac, s.fc), r2: Math.max(s.ar, s.fr) };
}

function paintSelection(scrollActive = true) {
  const prev = state.selEls;
  for (const td of prev.cells) td.classList.remove('sel');
  if (prev.active) prev.active.classList.remove('active');
  for (const th of prev.cols) th.classList.remove('hl');
  for (const th of prev.rows) th.classList.remove('hl');
  prev.cells.length = 0;
  prev.active = null;
  prev.cols.length = 0;
  prev.rows.length = 0;

  if (!state.sel) return;
  const { c1, r1, c2, r2 } = selRect();
  const visR1 = Math.max(r1, state.winStart);
  const visR2 = Math.min(r2, state.winEnd - 1);
  for (let r = visR1; r <= visR2; r++) {
    for (let c = c1; c <= c2; c++) {
      const td = state.tdMap.get(key(c, r));
      if (td) { td.classList.add('sel'); prev.cells.push(td); }
    }
  }
  const active = state.tdMap.get(key(state.sel.ac, state.sel.ar));
  if (active) {
    active.classList.add('active');
    prev.active = active;
    if (scrollActive) active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  for (let c = c1; c <= c2; c++) {
    const th = state.colHeadMap.get(c);
    if (th) { th.classList.add('hl'); prev.cols.push(th); }
  }
  for (let r = visR1; r <= visR2; r++) {
    const th = state.rowHeadMap.get(r);
    if (th) { th.classList.add('hl'); prev.rows.push(th); }
  }
}

// Mirror the active cell into the name box + formula bar.
function syncToolbarToSelection() {
  if (!state.sel) return;
  const { ac, ar } = state.sel;
  nameBox.value = toA1(ac, ar);
  const cell = cellAt(ac, ar);
  formulaBox.value = cellText(cell);
  const st = cell && cell.s;
  boldBtn.classList.toggle('active', !!(st && st.bold));
  italicBtn.classList.toggle('active', !!(st && st.italic));
  numFmtSel.value = (cell && cell.z) || '';
}

// ── mouse ────────────────────────────────────────────────────────────────────
function cellCoords(el) {
  const td = el.closest('.sheet-cell');
  if (!td) return null;
  return { c: Number(td.dataset.c), r: Number(td.dataset.r) };
}

let dragging = false;
function onCellMouseDown(e) {
  const colHead = e.target.closest('.sheet-colhead');
  const rowHead = e.target.closest('.sheet-rowhead');
  if (colHead) { selectColumn(Number(colHead.dataset.c), e.shiftKey); return; }
  if (rowHead) { selectRow(Number(rowHead.dataset.r), e.shiftKey); return; }
  const co = cellCoords(e.target);
  if (!co) return;
  commitEdit();
  if (e.button === 2) { if (!inSelection(co.c, co.r)) select(co.c, co.r); showContextMenu(e); return; }
  select(co.c, co.r, e.shiftKey);
  dragging = true;
}
function onCellMouseOver(e) {
  if (!dragging) return;
  const co = cellCoords(e.target);
  if (co) select(co.c, co.r, true);
}
document.addEventListener('mouseup', () => { dragging = false; });
function onCellDblClick(e) { const co = cellCoords(e.target); if (co) beginEdit(co.c, co.r); }

function selectColumn(c, extend) {
  commitEdit();
  state.sel = { ac: c, ar: 0, fc: c, fr: state.nRows - 1 };
  if (extend) state.sel.ar = 0;
  paintSelection(); syncToolbarToSelection();
}
function selectRow(r, extend) {
  commitEdit();
  state.sel = { ac: 0, ar: r, fc: state.nCols - 1, fr: r };
  if (extend) state.sel.ac = 0;
  paintSelection(); syncToolbarToSelection();
}
function inSelection(c, r) { if (!state.sel) return false; const s = selRect(); return c >= s.c1 && c <= s.c2 && r >= s.r1 && r <= s.r2; }

// ── editing ──────────────────────────────────────────────────────────────────
function beginEdit(c, r, seed) {
  commitEdit();
  select(c, r);
  const td = state.tdMap.get(key(c, r));
  if (!td) return;
  const cell = cellAt(c, r);
  const input = document.createElement('input');
  input.className = 'sheet-editor';
  input.value = seed != null ? seed : cellText(cell);
  td.textContent = '';
  td.appendChild(input);
  input.focus();
  if (seed == null) input.select(); else input.setSelectionRange(input.value.length, input.value.length);
  state.editing = { c, r, input };
  input.addEventListener('input', () => { formulaBox.value = input.value; });
  // Clicking away (toolbar, Save, another pane) commits rather than dropping the edit.
  input.addEventListener('blur', () => { if (state && state.editing && state.editing.input === input) commitEdit(); });
}

function commitEdit() {
  if (!state.editing) return;
  const { c, r, input } = state.editing;
  state.editing = null;
  if (input.value === cellText(cellAt(c, r))) { repaint(c, r); return; }
  setCellInput(c, r, input.value);
  repaintAfterValueEdit([[c, r]]);
}

function cancelEdit() {
  if (!state.editing) return;
  const { c, r } = state.editing;
  state.editing = null;
  repaint(c, r);
}

// Apply a raw text entry to a cell: '=' → formula, numeric → number,
// TRUE/FALSE → boolean, empty → clear, else string. Preserves style/format. A CSV
// has no types, so there the text is kept exactly as typed.
function setCellInput(c, r, raw) {
  const k = key(c, r);
  const s = sheet();
  let cell = s.cells.get(k);
  const text = raw;
  const make = () => { if (!cell) { cell = {}; s.cells.set(k, cell); } return cell; };
  if (text === '') {
    clearCell(k);
  } else if (state.isCsv && text[0] !== '=') {
    make(); dropContent(cell); Object.assign(cell, csvCell(text));
  } else if (text[0] === '=') {
    make(); dropContent(cell); cell.f = text.slice(1);
    state.hasFormulas = true;
  } else {
    make(); dropContent(cell);
    const trimmed = text.trim();
    const up = trimmed.toUpperCase();
    if (trimmed !== '' && !Number.isNaN(Number(trimmed)) && /^[-+]?[\d.eE]+$/.test(trimmed)) cell.v = Number(trimmed);
    else if (up === 'TRUE') cell.v = true;
    else if (up === 'FALSE') cell.v = false;
    else cell.v = text;
  }
  if (c + 1 > s.nCols) s.nCols = c + 1;
  if (r + 1 > s.nRows) s.nRows = r + 1;
  setDirty(true);
}

function dropContent(cell) { for (const field of ['f', 'v', 'n', 'e', 'raw']) delete cell[field]; }

// Empty a cell but keep its formatting. A CSV field stays as an empty field, so its
// row keeps the same number of columns.
function clearCell(k) {
  const { cells } = sheet();
  const cell = cells.get(k);
  if (!cell) return;
  dropContent(cell);
  if (state.isCsv) cell.raw = '';
  else if (!cell.s && !cell.z) cells.delete(k);
}

// ── keyboard ─────────────────────────────────────────────────────────────────
function onKeydown(e) {
  if (view.style.display === 'none' || !state) return;
  // The formula bar / name box own their keys (their own listeners handle
  // Enter/Escape), and so does any other field in the window (commit message,
  // search); don't let the grid's capture-phase handler hijack typing.
  const ed = state.editing;
  if (e.target !== ed?.input && e.target.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
  if (ed) {
    if (e.key === 'Enter') { e.preventDefault(); commitEdit(); move(0, 1); }
    else if (e.key === 'Tab') { e.preventDefault(); commitEdit(); move(e.shiftKey ? -1 : 1, 0); }
    else if (e.key === 'Escape') { e.preventDefault(); cancelEdit(); }
    return;
  }
  if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) { e.preventDefault(); save(); return; }
  if ((e.ctrlKey || e.metaKey) && (e.key === 'b' || e.key === 'B')) { e.preventDefault(); toggleStyle('bold'); return; }
  if ((e.ctrlKey || e.metaKey) && (e.key === 'i' || e.key === 'I')) { e.preventDefault(); toggleStyle('italic'); return; }
  if ((e.ctrlKey || e.metaKey) && (e.key === 'c' || e.key === 'C')) { copySelection(); return; }
  if ((e.ctrlKey || e.metaKey) && (e.key === 'v' || e.key === 'V')) { e.preventDefault(); pasteSelection(); return; }
  if (!state.sel) return;
  const { ac, ar } = state.sel;
  switch (e.key) {
    case 'ArrowUp': e.preventDefault(); move(0, -1, 0, e.shiftKey); break;
    case 'ArrowDown': e.preventDefault(); move(0, 1, 0, e.shiftKey); break;
    case 'ArrowLeft': e.preventDefault(); move(-1, 0, 0, e.shiftKey); break;
    case 'ArrowRight': e.preventDefault(); move(1, 0, 0, e.shiftKey); break;
    case 'Tab': e.preventDefault(); move(e.shiftKey ? -1 : 1, 0); break;
    case 'Enter': e.preventDefault(); beginEdit(ac, ar); break;
    case 'F2': e.preventDefault(); beginEdit(ac, ar); break;
    case 'Delete': case 'Backspace': e.preventDefault(); clearSelection(); break;
    default:
      if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); beginEdit(ac, ar, e.key); }
  }
}

// dc/dr: arrow/tab delta. wrapCol/wrapRow let Enter-after-edit advance a row and
// Tab advance a column with the same call shape.
function move(dc, dr, wrapRow = 0, extend = false) {
  const s = state.sel;
  let c = Math.max(0, Math.min(state.nCols - 1, s.fc + dc));
  let r = Math.max(0, Math.min(state.nRows - 1, s.fr + dr + wrapRow));
  select(c, r, extend);
}

// ── formatting / clipboard ───────────────────────────────────────────────────
function eachSelected(fn) {
  const { c1, r1, c2, r2 } = selRect();
  for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) fn(c, r);
}
function ensureCell(c, r) { const k = key(c, r); let cell = sheet().cells.get(k); if (!cell) { cell = {}; sheet().cells.set(k, cell); } return cell; }

function repaintSelectedVisible() {
  const { c1, r1, c2, r2 } = selRect();
  const visR1 = Math.max(r1, state.winStart);
  const visR2 = Math.min(r2, state.winEnd - 1);
  for (let r = visR1; r <= visR2; r++) for (let c = c1; c <= c2; c++) repaint(c, r);
}

function toggleStyle(prop) {
  const a = cellAt(state.sel.ac, state.sel.ar);
  const turnOn = !(a && a.s && a.s[prop]);
  eachSelected((c, r) => { const cell = ensureCell(c, r); cell.s = cell.s || {}; if (turnOn) cell.s[prop] = true; else delete cell.s[prop]; });
  setDirty(true); repaintSelectedVisible(); syncToolbarToSelection();
}

function applyNumFmt(z) {
  eachSelected((c, r) => {
    const cell = ensureCell(c, r);
    if (z) cell.z = z; else delete cell.z;
    // A CSV stores the formatted text, so a formatted number stops being its source text.
    if (state.isCsv && typeof (cell.n ?? cell.v) === 'number') { cell.v = cell.n ?? cell.v; delete cell.n; delete cell.raw; }
  });
  setDirty(true); repaintSelectedVisible();
}

function clearSelection() {
  eachSelected((c, r) => clearCell(key(c, r)));
  setDirty(true);
  if (state.hasFormulas) repaintAll();
  else repaintSelectedVisible();
}

// Copy as TSV (round-trips through Excel/Sheets and our own paste).
function copySelection() {
  const { c1, r1, c2, r2 } = selRect();
  const rows = [];
  for (let r = r1; r <= r2; r++) {
    const line = [];
    for (let c = c1; c <= c2; c++) {
      line.push(cellText(cellAt(c, r)));
    }
    rows.push(line.join('\t'));
  }
  window.api.clipboardWrite(rows.join('\n'));
}

async function pasteSelection() {
  const target = state;
  const text = await window.api.clipboardRead();
  if (!text || state !== target || !state.sel) return;
  const { ac, ar } = state.sel;
  const rows = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  if (rows.length && rows[rows.length - 1] === '') rows.pop();
  const touched = [];
  rows.forEach((line, dr) => line.split('\t').forEach((val, dc) => {
    setCellInput(ac + dc, ar + dr, val);
    touched.push([ac + dc, ar + dr]);
  }));
  repaintAfterValueEdit(touched);
}

// ── context menu (insert / delete rows & columns) ────────────────────────────
let menuEl = null;
function showContextMenu(e) {
  hideContextMenu();
  const { c1, r1 } = selRect();
  menuEl = document.createElement('div');
  menuEl.className = 'sheet-menu';
  const item = (label, fn) => { const b = document.createElement('button'); b.textContent = label; b.onclick = () => { hideContextMenu(); fn(); }; menuEl.appendChild(b); };
  item(t('sheet.insertRowAbove'), () => insertRows(r1, 1));
  item(t('sheet.insertRowBelow'), () => insertRows(r1 + 1, 1));
  item(t('sheet.deleteRow'), () => deleteRows());
  item(t('sheet.insertColLeft'), () => insertCols(c1, 1));
  item(t('sheet.insertColRight'), () => insertCols(c1 + 1, 1));
  item(t('sheet.deleteCol'), () => deleteCols());
  document.body.appendChild(menuEl);
  menuEl.style.left = e.clientX + 'px';
  menuEl.style.top = e.clientY + 'px';
  setTimeout(() => document.addEventListener('mousedown', hideContextMenu, { once: true }), 0);
}
function hideContextMenu() { if (menuEl) { menuEl.remove(); menuEl = null; } }

// Row/column structural edits shift every cell's stored coordinate. Formulas are
// NOT re-pointed (a known ceiling — documented), so a reference past the edit can
// drift; values and layout move correctly.
function shiftCells(predicate, remap) {
  const s = sheet();
  const next = new Map();
  for (const [k, cell] of s.cells) {
    const [c, r] = k.split(',').map(Number);
    if (predicate(c, r)) { const nk = remap(c, r); if (nk) next.set(nk, cell); }
    else next.set(k, cell);
  }
  s.cells = next;
}
function insertRows(at, n) {
  shiftCells((c, r) => r >= at, (c, r) => key(c, r + n));
  sheet().merges = mergesAfterInsert(sheet().merges, 'r', at, n);
  sheet().nRows += n; setDirty(true); renderGrid(); select(state.sel.ac, Math.min(at, state.nRows - 1));
}
function insertCols(at, n) {
  shiftCells((c) => c >= at, (c, r) => key(c + n, r));
  sheet().cols.splice(at, 0, ...Array(n).fill(0));
  sheet().merges = mergesAfterInsert(sheet().merges, 'c', at, n);
  sheet().nCols += n; setDirty(true); renderGrid(); select(Math.min(at, state.nCols - 1), state.sel.ar);
}
function deleteRows() {
  const { r1, r2 } = selRect(); const n = r2 - r1 + 1;
  shiftCells((c, r) => r >= r1, (c, r) => (r > r2 ? key(c, r - n) : null));
  sheet().merges = mergesAfterDelete(sheet().merges, 'r', r1, r2);
  sheet().nRows = Math.max(1, sheet().nRows - n); setDirty(true); renderGrid(); select(state.sel.ac, Math.min(r1, state.nRows - 1));
}
function deleteCols() {
  const { c1, c2 } = selRect(); const n = c2 - c1 + 1;
  shiftCells((c) => c >= c1, (c, r) => (c > c2 ? key(c - n, r) : null));
  sheet().merges = mergesAfterDelete(sheet().merges, 'c', c1, c2);
  sheet().cols.splice(c1, n);
  sheet().nCols = Math.max(1, sheet().nCols - n); setDirty(true); renderGrid(); select(Math.min(c1, state.nCols - 1), state.sel.ar);
}

// ── tabs ─────────────────────────────────────────────────────────────────────
function renderTabs() {
  tabsEl.innerHTML = '';
  state.model.sheets.forEach((s, i) => {
    const tab = document.createElement('button');
    tab.className = 'sheet-tab' + (i === state.model.active ? ' active' : '');
    tab.textContent = s.name;
    tab.onclick = () => { if (i === state.model.active) return; commitEdit(); state.model.active = i; renderTabs(); renderGrid(); select(0, 0); };
    tabsEl.appendChild(tab);
  });
}

// ── save / dirty ─────────────────────────────────────────────────────────────
function setDirty(d) {
  state.dirty = d;
  if (d) state.revision++;
  saveBtn.disabled = !d;
  saveBtn.classList.toggle('dirty', d);
  fileLabel.textContent = state.file + (d ? ' •' : '');
}

async function save() {
  if (!state || !state.dirty) return;
  commitEdit();
  const saved = state;
  const { isCsv, revision } = saved;
  const bookType = isCsv ? 'csv' : (['xls', 'xlsm', 'xlsb', 'ods'].includes(state.ext) ? state.ext : 'xlsx');
  let out;
  try { out = serialize(XLSX, state.model, bookType); }
  catch (e) { saveBtn.textContent = t('sheet.saveFailed'); console.error('sheet serialize failed:', e); return; }
  const r = isCsv ? await window.api.writeText(state.file, out) : await window.api.writeAsset(state.file, out);
  if (!r.ok) {
    console.error('sheet save failed:', r.error);
    if (state === saved) saveBtn.textContent = t('sheet.saveFailed');
    return;
  }
  // Closed, switched or edited again while the write was in flight.
  if (state === saved && saved.revision === revision) setDirty(false);
  refreshGit();
}

// ── toolbar wiring ───────────────────────────────────────────────────────────
function resetToolbar() {
  nameBox.value = ''; formulaBox.value = '';
  boldBtn.classList.remove('active'); italicBtn.classList.remove('active'); numFmtSel.value = '';
}
boldBtn.onclick = () => { if (state) toggleStyle('bold'); };
italicBtn.onclick = () => { if (state) toggleStyle('italic'); };
numFmtSel.onchange = () => { if (state) applyNumFmt(numFmtSel.value); };
formulaBox.addEventListener('keydown', (e) => {
  if (!state || !state.sel) return;
  if (e.key === 'Enter') { e.preventDefault(); const { ac, ar } = state.sel; setCellInput(ac, ar, formulaBox.value); repaintAfterValueEdit([[ac, ar]]); move(0, 1); formulaBox.blur(); }
  else if (e.key === 'Escape') { e.preventDefault(); syncToolbarToSelection(); formulaBox.blur(); }
});
nameBox.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || !state) return;
  const p = parseA1(nameBox.value);
  if (p) select(Math.min(p.col, state.nCols - 1), Math.min(p.row, state.nRows - 1));
  nameBox.blur();
});

const HTML_ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };
function esc(s) { return String(s).replace(/[&<>]/g, (c) => HTML_ESC[c]); }
