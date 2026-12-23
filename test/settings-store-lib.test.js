const { test } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeStore, applyChanges, readStoreFile, mergeChanges } = require('../src/main/settings-store-lib');

test('normalizeStore: a missing or malformed file reads as no settings', () => {
  assert.deepEqual(normalizeStore(null), {});
  assert.deepEqual(normalizeStore('oops'), {});
  assert.deepEqual(normalizeStore(['a']), {});
});

test('normalizeStore: keeps only string values', () => {
  assert.deepEqual(normalizeStore({ a: 'x', b: 1, c: null, d: '{"k":true}' }), { a: 'x', d: '{"k":true}' });
});

test('applyChanges: sets and removes keys without touching the rest', () => {
  const store = { theme: 'dark', locale: 'en', stale: '1' };
  const next = applyChanges(store, { set: { theme: 'light', added: 'y' }, removed: ['stale'] });
  assert.deepEqual(next, { theme: 'light', locale: 'en', added: 'y' });
  assert.deepEqual(store, { theme: 'dark', locale: 'en', stale: '1' }, 'input is not mutated');
});

test('applyChanges: a key set again in the same batch survives its removal', () => {
  assert.deepEqual(applyChanges({ a: '1' }, { set: { a: '2' }, removed: ['a'] }), { a: '2' });
});

test('applyChanges: two windows changing different keys both keep their change', () => {
  const afterFirst = applyChanges({}, { set: { 'ide.editorSettings': '{"inlineCompletions":false}' } });
  const afterSecond = applyChanges(afterFirst, { set: { 'ide.theme': 'light' } });
  assert.deepEqual(afterSecond, { 'ide.editorSettings': '{"inlineCompletions":false}', 'ide.theme': 'light' });
});

test('applyChanges: ignores malformed batches', () => {
  assert.deepEqual(applyChanges({ a: '1' }, null), { a: '1' });
  assert.deepEqual(applyChanges({ a: '1' }, { set: { b: 2 }, removed: [3] }), { a: '1' });
});

const failWith = (code) => { throw Object.assign(new Error(code), { code }); };

test('readStoreFile: a missing, a corrupt and a readable file are told apart', () => {
  assert.equal(readStoreFile(() => failWith('ENOENT')).state, 'missing');
  assert.equal(readStoreFile(() => '{"a":').state, 'corrupt');
  assert.equal(readStoreFile(() => '[]').state, 'corrupt');
  assert.deepEqual(readStoreFile(() => '\uFEFF{"a":"x"}'), { state: 'ok', store: { a: 'x' } });
});

test('readStoreFile: a locked file is retried, and never reads as empty settings', () => {
  let reads = 0;
  const locksOnce = () => { reads += 1; return reads === 1 ? failWith('EBUSY') : '{"a":"x"}'; };
  assert.deepEqual(readStoreFile(locksOnce), { state: 'ok', store: { a: 'x' } });
  let pauses = 0;
  const locked = readStoreFile(() => failWith('EPERM'), { attempts: 3, pause: () => { pauses += 1; } });
  assert.deepEqual([locked.state, locked.store, pauses], ['unreadable', null, 2]);
});

test('mergeChanges: held batches apply like one after the other', () => {
  const first = { set: { a: '1', b: '1' }, removed: ['c'] };
  const second = { set: { c: '2' }, removed: ['a'] };
  const store = { a: '0', c: '0', d: '0' };
  assert.deepEqual(
    applyChanges(store, mergeChanges(mergeChanges(null, first), second)),
    applyChanges(applyChanges(store, first), second),
  );
});
