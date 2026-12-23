const { test } = require('node:test');
const assert = require('node:assert/strict');
const { decodeText, isSaveConflict, parseGrepOutput } = require('../src/main/text-file-lib');

test('decodeText: keeps a BOM and flags bytes that are not UTF-8', () => {
  assert.deepEqual(decodeText(Buffer.from('\uFEFFété')), { text: '\uFEFFété', lossy: false });
  assert.equal(decodeText(Buffer.from([0xe9, 0x74, 0xe9])).lossy, true);
  // A real U+FFFD in the file is valid UTF-8, not a decoding loss.
  assert.equal(decodeText(Buffer.from('\uFFFD')).lossy, false);
});

test('isSaveConflict: only when the disk differs from both the expected and the new text', () => {
  assert.equal(isSaveConflict({ current: 'theirs', expected: 'old', text: 'mine' }), true);
  assert.equal(isSaveConflict({ current: 'old', expected: 'old', text: 'mine' }), false);
  assert.equal(isSaveConflict({ current: 'mine', expected: 'old', text: 'mine' }), false);
  assert.equal(isSaveConflict({ current: null, expected: 'old', text: 'mine' }), false);
  assert.equal(isSaveConflict({ current: 'theirs', expected: undefined, text: 'mine' }), false);
});

test('parseGrepOutput: CRLF lines, colons in names and text, the limit', () => {
  const out = 'a b.txt\x001\0foo a:1\r\nc:2:d.js\x0012\0x: y\nold.js\x003:foo\n';
  assert.deepEqual(parseGrepOutput(out, 10), [
    { file: 'a b.txt', line: 1, text: 'foo a:1' },
    { file: 'c:2:d.js', line: 12, text: 'x: y' },
    { file: 'old.js', line: 3, text: 'foo' },
  ]);
  assert.equal(parseGrepOutput(out, 1).length, 1);
  assert.deepEqual(parseGrepOutput('', 5), []);
});
