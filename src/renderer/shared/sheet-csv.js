// Lossless CSV/TSV text ↔ the spreadsheet viewer's cell map. Every field keeps
// its exact source text (`raw`, quotes included) until the user edits it, so
// saving one changed cell can't reformat the rest of the file: leading zeros,
// long ids, dates, the delimiter, the BOM and the line endings all survive.
// No DOM, no deps; unit-tested in test/sheet-csv.test.mjs.

const DELIMITERS = [',', ';', '\t', '|'];
const DETECT_LINES = 20;
const PLAIN_NUMBER = /^[-+]?(\d+(\.\d*)?|\.\d+)$/;

// Count each candidate per record of the first lines, ignoring quoted text. A
// candidate that appears equally often in every record beats one that doesn't
// (decimal commas in a `;` file), then the more frequent one wins.
export function detectDelimiter(text) {
  const records = [{}];
  let quoted = false;
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (ch === '\n') { if (records.length === DETECT_LINES) break; records.push({}); }
    else if (DELIMITERS.includes(ch)) { const last = records[records.length - 1]; last[ch] = (last[ch] || 0) + 1; }
  }
  const filled = records.filter((r) => Object.keys(r).length);
  if (!filled.length) return ',';
  const score = (d) => {
    const counts = filled.map((r) => r[d] || 0);
    const steady = counts[0] > 0 && counts.every((n) => n === counts[0]);
    return [steady ? 1 : 0, counts.reduce((a, b) => a + b, 0)];
  };
  return DELIMITERS.map((d) => ({ d, s: score(d) }))
    .sort((a, b) => (b.s[0] - a.s[0]) || (b.s[1] - a.s[1]))[0].d;
}

// The editing cell for one field's text. `v` is a number only when its text would
// be written back identically; any other numeric text keeps its string and carries
// `n`, the value formulas compute with.
export function csvCell(text) {
  if (text === '') return {};
  if (text[0] === '=' && text.length > 1) return { f: text.slice(1), v: text };
  if (!PLAIN_NUMBER.test(text)) return { v: text };
  const n = Number(text);
  return String(n) === text ? { v: n } : { v: text, n };
}

// → { cells: Map<"c,r", cell>, nCols, nRows, csv: { delimiter, eol, bom, prefix, finalEol } }
export function parseCsv(source, { delimiter } = {}) {
  const bom = source.startsWith('\uFEFF') ? '\uFEFF' : '';
  let text = source.slice(bom.length);
  // Excel's `sep=;` first line names the delimiter and is not data.
  const sep = /^sep=(.)(\r\n|\n|\r|$)/i.exec(text);
  const prefix = sep ? sep[0] : '';
  text = text.slice(prefix.length);
  const delim = sep ? sep[1] : (delimiter || detectDelimiter(text));
  const eol = (/\r\n|\n|\r/.exec(source) || ['\n'])[0];

  const cells = new Map();
  let i = 0, r = 0, c = 0, nCols = 1;
  while (i < text.length) {
    const start = i;
    let value = '';
    if (text[i] === '"') {
      i++;
      while (i < text.length) {
        if (text[i] !== '"') { value += text[i++]; continue; }
        if (text[i + 1] === '"') { value += '"'; i += 2; continue; }
        i++;
        break;
      }
    }
    while (i < text.length && text[i] !== delim && text[i] !== '\n' && text[i] !== '\r') value += text[i++];
    cells.set(c + ',' + r, { ...csvCell(value), raw: text.slice(start, i) });
    nCols = Math.max(nCols, c + 1);
    if (text[i] === delim) {
      i++; c++;
      if (i === text.length) { cells.set(c + ',' + r, { raw: '' }); nCols = Math.max(nCols, c + 1); }
      continue;
    }
    if (i < text.length) { i += text[i] === '\r' && text[i + 1] === '\n' ? 2 : 1; r++; c = 0; }
  }
  const finalEol = /[\r\n]$/.test(text);
  const nRows = Math.max(1, finalEol ? r : r + 1);
  return { cells, nCols, nRows, csv: { delimiter: delim, eol, bom, prefix, finalEol } };
}

function quoteField(text, delimiter) {
  return text.includes(delimiter) || /["\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

// `textOf(cell, key)` gives the text of a cell the user changed. A row made only
// of new cells is padded to the first row's width; existing rows keep their own.
export function serializeCsv(sheet, textOf) {
  const { delimiter, eol, bom, prefix, finalEol } = sheet.csv;
  const rows = [];
  for (const [k, cell] of sheet.cells) {
    const [c, r] = k.split(',').map(Number);
    const row = rows[r] || (rows[r] = { fields: [], original: false });
    if (cell.raw != null) { row.fields[c] = cell.raw; row.original = true; }
    else row.fields[c] = quoteField(textOf(cell, k), delimiter);
  }
  const headerWidth = rows[0] ? rows[0].fields.length : 0;
  const lines = Array.from(rows, (row) => {
    const { fields, original } = row || { fields: [], original: false };
    const width = original ? fields.length : Math.max(fields.length, headerWidth);
    return Array.from({ length: width }, (_, c) => fields[c] ?? '').join(delimiter);
  });
  return bom + prefix + lines.join(eol) + (finalEol && lines.length ? eol : '');
}
