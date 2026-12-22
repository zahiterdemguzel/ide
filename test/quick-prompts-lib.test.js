const { test } = require('node:test');
const assert = require('node:assert/strict');
const { normalizePrompts, parsePromptsFile, serializePrompts } = require('../src/main/quick-prompts-lib');

test('normalizePrompts: trims, drops blanks and duplicates, keeps order', () => {
  assert.deepEqual(
    normalizePrompts(['  Improve this UI ', '', '   ', 'Add tests', 'Improve this UI']),
    ['Improve this UI', 'Add tests'],
  );
});

test('normalizePrompts: ignores non-strings and non-arrays', () => {
  assert.deepEqual(normalizePrompts(['ok', 3, null, {}]), ['ok']);
  assert.deepEqual(normalizePrompts('nope'), []);
  assert.deepEqual(normalizePrompts(undefined), []);
});

test('serializePrompts: one prompt per line, and round-trips', () => {
  const prompts = ['Say "hi"', 'two\nlines', 'İyileştir'];
  assert.equal(serializePrompts(['a', ' b ']), '[\n  "a",\n  "b"\n]\n');
  assert.deepEqual(parsePromptsFile(serializePrompts(prompts)), prompts);
});

test('parsePromptsFile: cleans a hand-edited list and accepts a BOM', () => {
  assert.deepEqual(parsePromptsFile('\uFEFF[" x ", "x", 1, ""]'), ['x']);
  assert.deepEqual(parsePromptsFile('[]'), []);
});

// null, not [], so a broken file is never mistaken for an empty one and overwritten.
test('parsePromptsFile: null for anything that is not a list', () => {
  for (const text of ['', '{', '{"a":["x"]}', '"x"', 'null', '<<<<<<< HEAD\n["a"]']) {
    assert.equal(parsePromptsFile(text), null);
  }
});
