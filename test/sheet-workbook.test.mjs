import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { toModel, csvModel, computeSheet, serialize } from '../src/renderer/viewer/sheet/workbook.js';

const load = (base64) => XLSX.read(base64, { type: 'base64', bookVBA: true });

function sampleBase64(bookType = 'xlsx', extra = {}) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, {
    '!ref': 'A1:C2',
    A1: { t: 'n', v: 42 },
    B1: { t: 'n', v: 11, f: 'Data!A1+1' },
    C1: { t: 'n', v: 22, f: 'B1*2' },
    A2: { t: 'e', v: 0x2A },
    B2: { t: 'n', v: 7, f: 'IFERROR(INDEX(A1:A1,1),0)' },
  }, 'Main');
  XLSX.utils.book_append_sheet(wb, { '!ref': 'A1', A1: { t: 'n', v: 10 } }, 'Data');
  Object.assign(wb, extra);
  return XLSX.write(wb, { type: 'base64', bookType });
}

test('formulas the engine cannot run keep their cached value through a save', () => {
  const model = toModel(XLSX, sampleBase64());
  const computed = computeSheet(model.sheets[0]);
  assert.equal(computed.get('1,0'), 11);
  assert.equal(computed.get('2,0'), 22);
  assert.equal(computed.get('1,1'), 7);
  const saved = load(serialize(XLSX, model, 'xlsx')).Sheets.Main;
  assert.equal(saved.B1.v, 11);
  assert.equal(saved.B1.f, 'Data!A1+1');
});

test('error cells stay errors', () => {
  const model = toModel(XLSX, sampleBase64());
  assert.equal(model.sheets[0].cells.get('0,1').v, '#N/A');
  const { A2 } = load(serialize(XLSX, model, 'xlsx')).Sheets.Main;
  assert.equal(A2.t, 'e');
  assert.equal(A2.v, 0x2A);
});

test('xlsm macros and defined names survive a save', () => {
  const Workbook = { Names: [{ Name: 'Total', Ref: 'Main!$A$1' }], Sheets: [{}, {}] };
  const model = toModel(XLSX, sampleBase64('xlsm', { vbaraw: new Uint8Array([1, 2, 3, 4]), Workbook }));
  const saved = load(serialize(XLSX, model, 'xlsm'));
  assert.deepEqual([...saved.vbaraw], [1, 2, 3, 4]);
  assert.equal(saved.Workbook.Names[0].Name, 'Total');
});

test('a CSV save writes formula results for typed formulas only', () => {
  const model = csvModel('a,b\n001,=X\n', 'csv');
  model.sheets[0].cells.set('2,1', { f: 'A2+1' });
  assert.equal(serialize(XLSX, model, 'csv'), 'a,b\n001,=X,2\n');
  assert.equal(serialize(XLSX, csvModel('1,5\t2\n', 'tsv'), 'csv'), '1,5\t2\n');
});
