import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasBom, stripBom, withBom, dominantEol } from '../src/renderer/editor/text-format.js';

test('BOM: stripped for the editor, put back on save', () => {
  const disk = '\uFEFFa';
  assert.equal(stripBom(disk), 'a');
  assert.equal(withBom(stripBom(disk), hasBom(disk)), disk);
  assert.equal(withBom(stripBom('a'), hasBom('a')), 'a');
});

test('dominantEol: majority wins; a single line has none', () => {
  assert.equal(dominantEol('a\r\nb\r\nc\n'), '\r\n');
  assert.equal(dominantEol('a\nb\n'), '\n');
  assert.equal(dominantEol('abc'), null);
});
