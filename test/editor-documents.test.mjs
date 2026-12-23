import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as documents from '../src/renderer/editor/documents.js';

// Just enough of Monaco's text model for load / dirty / save.
function fakeModel(text, uri) {
  let value = text, version = 1, eol = text.includes('\r\n') ? '\r\n' : '\n', disposed = false;
  const changed = [], disposing = [];
  const set = (next) => { value = next.replace(/\r?\n/g, eol); version++; changed.forEach((cb) => cb({})); };
  return {
    uri,
    getValue: () => value,
    setValue: set,
    getAlternativeVersionId: () => version,
    isDisposed: () => disposed,
    dispose() { disposing.forEach((cb) => cb()); disposed = true; },
    onDidChangeContent: (cb) => changed.push(cb),
    onWillDispose: (cb) => disposing.push(cb),
    pushStackElement() {},
    getFullModelRange: () => null,
    pushEditOperations: (_sel, [edit]) => set(edit.text),
    getEOL: () => eol,
    pushEOL(sequence) { eol = sequence === 0 ? '\n' : '\r\n'; set(value); },
  };
}
documents.initDocuments({
  Uri: { file: (p) => p },
  languages: { getLanguages: () => [] },
  editor: { getModel: () => null, createModel: (text, _lang, uri) => fakeModel(text, uri), EndOfLineSequence: { LF: 0, CRLF: 1 } },
});

let disk, mainRoot;
beforeEach(() => {
  disk = new Map();
  mainRoot = '/old';
  const write = (abs, text, { expected } = {}) => {
    const current = disk.get(abs);
    if (expected !== undefined && current !== expected && current !== text) return { ok: false, conflict: true, text: current };
    disk.set(abs, text);
    return { ok: true };
  };
  globalThis.window = { api: {
    readTextAbs: async (abs) => (disk.has(abs) ? { ok: true, text: disk.get(abs) } : { ok: false, error: 'gone' }),
    writeTextAbs: async (abs, text, opts) => write(abs, text, opts),
    writeText: async (file, text, opts) => (opts.root !== mainRoot ? { ok: false, rootChanged: true } : write(`${mainRoot}/${file}`, text, opts)),
    setEditorOpenFiles() {},
  } };
  documents.allDocs().forEach(documents.disposeDoc);
  documents.setRepoRoot('/old');
});

async function open(file, text) {
  disk.set(`/old/${file}`, text);
  return (await documents.ensureDoc(file)).doc;
}

test('a save after a folder switch still lands in the folder the file came from', async () => {
  const doc = await open('a.js', 'one');
  doc.model.setValue('mine');
  disk.set('/new/a.js', 'other project');
  mainRoot = '/new';
  documents.setRepoRoot('/new');
  assert.equal((await documents.saveDoc(doc)).ok, true);
  assert.equal(disk.get('/old/a.js'), 'mine');
  assert.equal(disk.get('/new/a.js'), 'other project');
});

test('a save over an unseen external edit is refused until the user keeps theirs', async () => {
  const doc = await open('b.js', 'one');
  doc.model.setValue('mine');
  disk.set('/old/b.js', 'theirs');
  assert.equal((await documents.saveDoc(doc)).conflict, true);
  assert.equal(doc.conflict, true);
  assert.equal(disk.get('/old/b.js'), 'theirs');
  documents.keepBufferVersion(doc);
  assert.equal((await documents.saveDoc(doc)).ok, true);
  assert.equal(disk.get('/old/b.js'), 'mine');
});

test('overlapping saves of one file do not conflict with each other', async () => {
  const doc = await open('c.js', 'one');
  doc.model.setValue('two');
  const first = documents.saveDoc(doc);
  doc.model.setValue('three');
  assert.deepEqual([(await first).ok, (await documents.saveDoc(doc)).ok], [true, true]);
  assert.equal(disk.get('/old/c.js'), 'three');
});

test('a conflict clears itself when the disk goes back; Reload takes the newest text', async () => {
  const doc = await open('d.js', 'one');
  doc.model.setValue('mine');
  disk.set('/old/d.js', 'theirs');
  await documents.syncFromDisk(null);
  assert.equal(doc.conflict, true);
  disk.set('/old/d.js', 'one');
  await documents.syncFromDisk(null);
  assert.equal(doc.conflict, false);
  disk.set('/old/d.js', 'theirs');
  await documents.syncFromDisk(null);
  disk.set('/old/d.js', 'newest');
  await documents.acceptDiskVersion(doc);
  assert.equal(doc.model.getValue(), 'newest');
  assert.equal(documents.isDirty(doc), false);
});

test('BOM survives a save, and a reload adopts new line endings while staying clean', async () => {
  const doc = await open('e.js', '\uFEFFa\nb\n');
  doc.model.setValue('a\nc\n');
  await documents.saveDoc(doc);
  assert.equal(disk.get('/old/e.js'), '\uFEFFa\nc\n');
  disk.set('/old/e.js', 'x\r\ny\r\n');
  await documents.syncFromDisk(null);
  assert.equal(doc.model.getValue(), 'x\r\ny\r\n');
  assert.equal(documents.isDirty(doc), false);
});

test('renaming keeps unsaved edits and a pending conflict', async () => {
  const doc = await open('f.js', 'one');
  doc.model.setValue('mine');
  disk.set('/old/f.js', 'theirs');
  await documents.syncFromDisk(null);
  const moved = documents.renameDoc('f.js', 'g.js');
  assert.equal(moved.model.getValue(), 'mine');
  assert.equal(moved.conflict, true);
  assert.equal(moved.pendingDiskText, 'theirs');
});

test('a throwing listener does not fail the save', async () => {
  const off = documents.onDocumentChange(() => { throw new Error('boom'); });
  const log = console.error;
  console.error = () => {};
  try {
    const doc = await open('h.js', 'one');
    doc.model.setValue('two');
    assert.equal((await documents.saveDoc(doc)).ok, true);
  } finally { console.error = log; off(); }
});
