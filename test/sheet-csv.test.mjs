import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectDelimiter, csvCell, parseCsv, serializeCsv } from '../src/renderer/shared/sheet-csv.js';

const textOf = (cell) => String(cell.v ?? '');
const roundTrip = (text, opts) => serializeCsv(parseCsv(text, opts), textOf);

test('an unedited file is written back byte for byte', () => {
  for (const text of [
    'zip,phone,id,date\r\n00501,+15551234567,12345678901234567890,2024-01-05\r\n1-2,10%,"a ""q"", b",1.50\r\n',
    '\uFEFFa;b\n1,5;x\n', 'a\tb\n1,5\t\n', 'a,b,c\n1\n\n2,3,', 'sep=;\r\na;b\r\n', '"multi\nline",x', '', '\n',
  ]) assert.equal(roundTrip(text), text);
});

test('editing one cell leaves every other field alone', () => {
  const sheet = parseCsv('id;v\r\n007;1,50\r\n008;2\r\n');
  sheet.cells.set('1,2', csvCell('a;b'));
  assert.equal(serializeCsv(sheet, textOf), 'id;v\r\n007;1,50\r\n008;"a;b"\r\n');
});

test('new rows are padded to the header width', () => {
  const sheet = parseCsv('a,b,c\n1,2,3\n');
  sheet.cells.set('0,3', csvCell('9'));
  assert.equal(serializeCsv(sheet, textOf), 'a,b,c\n1,2,3\n,,\n9,,\n');
});

test('detectDelimiter prefers the steady separator over decimal commas', () => {
  assert.equal(detectDelimiter('1,5;2;3\n2;3,5;1'), ';');
  assert.equal(detectDelimiter('a,b\n"x;y;z",2'), ',');
  assert.equal(detectDelimiter('single'), ',');
  assert.equal(parseCsv('a,b', { delimiter: '\t' }).cells.size, 1);
});

test('csvCell keeps text that a number would not reproduce', () => {
  assert.deepEqual(csvCell('42'), { v: 42 });
  assert.deepEqual(csvCell('00501'), { v: '00501', n: 501 });
  assert.deepEqual(csvCell('1-2'), { v: '1-2' });
  assert.deepEqual(csvCell('=A1'), { f: 'A1', v: '=A1' });
  assert.deepEqual(csvCell(''), {});
});
