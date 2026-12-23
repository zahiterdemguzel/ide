import { colToLetter, toA1 } from '../../shared/sheet-model.js';
import { parseCsv, serializeCsv } from '../../shared/sheet-csv.js';
import { tryFormula, isError } from '../../shared/sheet-formula.js';

// SheetJS glue for the spreadsheet viewer. Converts a parsed SheetJS workbook
// into our flat editing model and back, and formats values through SheetJS's
// number-format engine (SSF). The `XLSX` namespace is passed in by the caller —
// it is dynamically imported in index.js so the (large) library never costs app
// startup, and keeping it out of the import graph here lets the rest stay light.
//
// Model shape:
//   workbook = { sheets: [sheet], active }
//   sheet    = { name, cells: Map<"c,r", cell>, nCols, nRows, cols:[w], merges:[{c1,r1,c2,r2}] }
//   cell     = { v, f, z, s, e }  v=literal/cached value, f=formula (no '='), z=numfmt, s=style,
//                                 e=the literal is an error value (#N/A), not text
// CSV cells also carry `raw`/`n` (see shared/sheet-csv.js).
//
// Styles (s) are read for display only — the SheetJS community build writes
// values, formulas, and number formats, but not fonts/fills/borders.

const key = (c, r) => c + ',' + r;

// The file format stores error cells as numeric codes.
const ERROR_CODES = { '#NULL!': 0x00, '#DIV/0!': 0x07, '#VALUE!': 0x0F, '#REF!': 0x17, '#NAME?': 0x1D, '#NUM!': 0x24, '#N/A': 0x2A };
const ERROR_NAMES = Object.fromEntries(Object.entries(ERROR_CODES).map(([name, code]) => [code, name]));

function readStyle(s) {
  if (!s) return null;
  const out = {};
  if (s.font) {
    if (s.font.bold) out.bold = true;
    if (s.font.italic) out.italic = true;
    if (s.font.underline) out.underline = true;
    if (s.font.color && s.font.color.rgb) out.color = '#' + String(s.font.color.rgb).slice(-6);
  }
  if (s.fill && s.fill.fgColor && s.fill.fgColor.rgb && s.fill.patternType !== 'none') {
    out.bg = '#' + String(s.fill.fgColor.rgb).slice(-6);
  }
  if (s.alignment && s.alignment.horizontal) out.align = s.alignment.horizontal;
  return Object.keys(out).length ? out : null;
}

// CSV/TSV text → the same model, bypassing SheetJS: its type inference rewrites
// ids, dates and leading zeros on the way back out.
export function csvModel(text, ext) {
  const { cells, nCols, nRows, csv } = parseCsv(text, ext === 'tsv' ? { delimiter: '\t' } : {});
  return { sheets: [{ name: 'Sheet1', cells, nCols, nRows, cols: [], merges: [], csv }], active: 0 };
}

// Build our editing model from a base64 workbook; SheetJS auto-detects the format.
export function toModel(XLSX, data) {
  const wb = XLSX.read(data, { type: 'base64', bookVBA: true, cellStyles: true, cellFormula: true, cellNF: true, cellDates: false });
  const sheets = wb.SheetNames.map((name) => {
    const ws = wb.Sheets[name];
    const ref = ws['!ref'] || 'A1';
    const range = XLSX.utils.decode_range(ref);
    const cells = new Map();
    let nCols = range.e.c + 1, nRows = range.e.r + 1;
    for (let r = range.s.r; r <= range.e.r; r++) {
      for (let c = range.s.c; c <= range.e.c; c++) {
        const raw = ws[XLSX.utils.encode_cell({ c, r })];
        if (!raw) continue;
        const cell = {};
        if (raw.f != null) cell.f = String(raw.f);
        if (raw.t === 'e') { cell.v = ERROR_NAMES[raw.v] || raw.w || '#N/A'; cell.e = true; }
        else if (raw.v != null) cell.v = raw.v;
        if (raw.z) cell.z = raw.z;
        const st = readStyle(raw.s);
        if (st) cell.s = st;
        if (cell.f != null || cell.v != null || cell.s) cells.set(key(c, r), cell);
      }
    }
    const cols = (ws['!cols'] || []).map((co) => (co && (co.wpx || (co.wch && co.wch * 7))) || 0);
    const merges = (ws['!merges'] || []).map((m) => ({ c1: m.s.c, r1: m.s.r, c2: m.e.c, r2: m.e.r }));
    return { name, cells, nCols: Math.max(nCols, 1), nRows: Math.max(nRows, 1), cols, merges };
  });
  return { sheets: sheets.length ? sheets : [{ name: 'Sheet1', cells: new Map(), nCols: 1, nRows: 1, cols: [], merges: [] }], active: 0, vbaraw: wb.vbaraw, workbook: wb.Workbook };
}

// Build a "c,r" → computed-value map for every formula cell on a sheet, with
// memoization and cycle detection (a cell referenced while it's still being
// evaluated resolves to #REF!). A formula the engine can't handle keeps the value
// the file had cached for it.
export function computeSheet(s) {
  const cache = new Map();
  const visiting = new Set();
  const ctx = {
    getCell(c, r) {
      const k = key(c, r);
      const cell = s.cells.get(k);
      if (!cell) return null;
      if (cell.f == null) return cell.n ?? cell.v ?? null;
      if (cache.has(k)) return cache.get(k);
      if (visiting.has(k)) return '#REF!';
      visiting.add(k);
      const result = tryFormula(cell.f, ctx);
      visiting.delete(k);
      const v = result.unsupported && cell.v != null ? cell.v : result.value;
      cache.set(k, v);
      return v;
    },
  };
  for (const [k, cell] of s.cells) {
    if (cell.f != null) { const [c, r] = k.split(',').map(Number); ctx.getCell(c, r); }
  }
  return cache;
}

// Format a computed value for display using the cell's number format. Falls back
// to a plain string when there's no format or SSF can't apply it.
export function formatValue(XLSX, z, value) {
  if (value == null || value === '') return '';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (z && typeof value === 'number') {
    try { return XLSX.SSF.format(z, value); } catch { /* fall through to plain */ }
  }
  return String(value);
}

// Reconstruct a SheetJS worksheet for one model sheet. `computed` maps "c,r" →
// the cell's evaluated value so formula cells carry a fresh cached result.
function sheetToWs(XLSX, sheet, computed) {
  const ws = {};
  let maxC = 0, maxR = 0;
  for (const [k, cell] of sheet.cells) {
    const [c, r] = k.split(',').map(Number);
    const addr = toA1(c, r);
    const out = {};
    const val = cell.f != null && computed ? computed.get(k) : cell.v;
    if (cell.f != null) out.f = cell.f;
    if (val == null) { if (cell.f == null) continue; out.t = 's'; out.v = ''; }
    else if (isError(val) && (cell.f != null || cell.e)) { out.t = 'e'; out.v = ERROR_CODES[val] ?? ERROR_CODES['#VALUE!']; }
    else if (typeof val === 'number') { out.t = 'n'; out.v = val; }
    else if (typeof val === 'boolean') { out.t = 'b'; out.v = val; }
    else { out.t = 's'; out.v = String(val); }
    if (cell.z) out.z = cell.z;
    ws[addr] = out;
    if (c > maxC) maxC = c;
    if (r > maxR) maxR = r;
  }
  ws['!ref'] = XLSX.utils.encode_range({ s: { c: 0, r: 0 }, e: { c: Math.max(maxC, 0), r: Math.max(maxR, 0) } });
  if (sheet.merges && sheet.merges.length) {
    ws['!merges'] = sheet.merges.map((m) => ({ s: { c: m.c1, r: m.r1 }, e: { c: m.c2, r: m.r2 } }));
  }
  if (sheet.cols && sheet.cols.some((w) => w)) ws['!cols'] = sheet.cols.map((w) => (w ? { wpx: w } : {}));
  return ws;
}

// Serialize the whole model to base64 (xlsx) or a string (csv) for writing back.
export function serialize(XLSX, model, bookType) {
  if (bookType === 'csv') {
    const sheet = model.sheets[model.active];
    const computed = computeSheet(sheet);
    return serializeCsv(sheet, (cell, k) => formatValue(XLSX, cell.z, cell.f != null ? computed.get(k) : cell.v));
  }
  const wb = XLSX.utils.book_new();
  for (const sheet of model.sheets) {
    XLSX.utils.book_append_sheet(wb, sheetToWs(XLSX, sheet, computeSheet(sheet)), sheet.name.slice(0, 31));
  }
  // Names, sheet visibility and code names; macros are linked to the latter.
  if (model.workbook) wb.Workbook = model.workbook;
  if (model.vbaraw) wb.vbaraw = model.vbaraw;
  return XLSX.write(wb, { type: 'base64', bookType });
}

// "c,r" key helper re-exported for the grid/coordinator.
export { key, colToLetter };
