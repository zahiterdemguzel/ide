// --- change story: file pairs (pure) ---
// One changed file as the story worker wants it: its text before and after the
// change (null = did not exist). Binary or oversized content is kept only as
// presence, so the file still shows up as added/removed/changed without its bytes
// ever being parsed.

const MAX_TEXT_BYTES = 800 * 1024; // matches the diagram indexer's cut-off

function asText(blob) {
  if (blob == null) return { text: null, binary: false };
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(String(blob), 'utf8');
  if (buf.length > MAX_TEXT_BYTES || buf.subarray(0, 8000).includes(0)) return { text: '', binary: true };
  return { text: buf.toString('utf8'), binary: false };
}

function storyFileFromBlobs(filePath, before, after) {
  const b = asText(before);
  const a = asText(after);
  return { path: filePath, before: b.text, after: a.text, binary: b.binary || a.binary };
}

module.exports = { storyFileFromBlobs };
