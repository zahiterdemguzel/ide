// Pure helpers for the parts of a file Monaco's text buffer doesn't keep.

const BOM = '\uFEFF';

export function hasBom(text) { return text.startsWith(BOM); }
export function stripBom(text) { return hasBom(text) ? text.slice(1) : text; }
export function withBom(text, bom) { return bom ? BOM + text : text; }

// The line ending most lines use ('\n' | '\r\n'), as Monaco picks it on load, or
// null for a single line, which says nothing either way.
export function dominantEol(text) {
  let crlf = 0;
  let total = 0;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
    total++;
    if (text[i - 1] === '\r') crlf++;
  }
  if (!total) return null;
  return crlf > total / 2 ? '\r\n' : '\n';
}
