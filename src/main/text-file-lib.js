const { isUtf8 } = require('buffer');

// Pure rules for the editor's text files (explorer.js does the IO): decoding,
// whether a save may go ahead, and parsing the content search's output.

// `lossy` marks bytes that aren't UTF-8 (a legacy code page): decoding replaced
// them with U+FFFD, so writing the text back would destroy the original.
function decodeText(buf) {
  return { text: buf.toString('utf8'), lossy: !isUtf8(buf) };
}

// Whether a save may overwrite the file. `current` is the text on disk now (null
// when the file is gone), `expected` what the editor last saw there. A caller that
// sends no `expected` (the phone) keeps the plain overwrite.
function isSaveConflict({ current, expected, text }) {
  if (typeof expected !== 'string' || current === null) return false;
  return current !== expected && current !== text;
}

// `git grep -n -z` rows: "<file>\0<line>\0<text>" (older git: "<line>:<text>").
// A CRLF file's lines keep their "\r", which is not part of the match.
function parseGrepOutput(stdout, limit) {
  const matches = [];
  for (const row of String(stdout || '').split('\n')) {
    if (matches.length >= limit) break;
    const m = /^([^\0]+)\0(\d+)[\0:]([^]*)$/.exec(row.replace(/\r$/, ''));
    if (m) matches.push({ file: m[1], line: Number(m[2]), text: m[3].slice(0, 200) });
  }
  return matches;
}

module.exports = { decodeText, isSaveConflict, parseGrepOutput };
