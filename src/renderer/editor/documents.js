// The editor's open documents: one Monaco text model per file, with what's on
// disk alongside it so we know when it's dirty and when the disk moved under it.
//
// Files are keyed by their repo-relative path (what the explorer, git pane and
// run toolbar use). A file outside the repo — a language server's go-to-
// definition into a stdlib stub, say — is keyed by its absolute path and opens
// read-only. Each model's URI is the file's absolute `file://` URI, which is
// what language servers expect.
//
// Edits live only in the model until saved. Dirtiness is Monaco's "alternative
// version id" compared with the one recorded at the last save/load: it returns
// to the same value when the user undoes back to the saved state, so undoing all
// edits clears the dirty dot, as in VS Code.

import { CAD_EXT, extOf } from '../shared/ext.js';
import { languageForFile } from './languages.js';
import { hasBom, stripBom, withBom, dominantEol } from './text-format.js';

let monaco = null;
let repoRoot = null;
const docs = new Map(); // file key -> Doc
const listeners = new Set();

export function initDocuments(monacoNs) { monaco = monacoNs; }

// Change listener: cb(doc, reason) with reason 'dirty' | 'reloaded' | 'conflict' | 'saved' | 'disposed'.
export function onDocumentChange(cb) { listeners.add(cb); return () => listeners.delete(cb); }
// A listener that throws must not turn a finished save or reload into a failure.
function emit(doc, reason) {
  for (const cb of listeners) {
    try { cb(doc, reason); } catch (e) { console.error(`[editor] '${reason}' listener failed:`, e); }
  }
}

export function setRepoRoot(root) { repoRoot = root ? root.replace(/[\\/]+$/, '') : null; }
export function getRepoRoot() { return repoRoot; }

export function isAbsolutePath(p) { return /^([A-Za-z]:[\\/]|\/)/.test(p); }

export function absolutePathOf(file) {
  if (isAbsolutePath(file)) return file;
  return repoRoot ? `${repoRoot}/${file}` : file;
}

// Map an absolute path back to our file key (repo-relative when inside the repo).
export function fileKeyForPath(abs) {
  const norm = abs.replace(/\\/g, '/');
  const root = repoRoot && repoRoot.replace(/\\/g, '/');
  if (root) {
    const sameCase = norm.startsWith(root + '/');
    // Windows/macOS file systems are case-insensitive; servers may report a
    // different drive-letter or folder case than we opened the repo with.
    const foldedMatch = norm.toLowerCase().startsWith(root.toLowerCase() + '/');
    if (sameCase || foldedMatch) return norm.slice(root.length + 1);
  }
  return abs;
}

export function fileKeyForUri(uri) { return fileKeyForPath(uri.fsPath); }

export function getDoc(file) { return docs.get(file) || null; }
export function allDocs() { return [...docs.values()]; }
export function docForModel(model) {
  for (const doc of docs.values()) if (doc.model === model) return doc;
  return null;
}

export function isDirty(doc) {
  return !!doc && !doc.model.isDisposed() && doc.model.getAlternativeVersionId() !== doc.savedVersionId;
}

// Read by absolute path: main may already have switched folders while our
// documents still belong to the old one. Resolves { ok, text, lossy } or { error }.
async function readFromDisk(file, root = repoRoot) {
  if (isAbsolutePath(file)) return window.api.readTextAbs(file);
  return root ? window.api.readTextAbs(`${root}/${file}`) : window.api.readText(file);
}

// The buffer as it goes to disk: Monaco drops a leading byte order mark.
function bufferText(doc) { return withBom(doc.model.getValue(), doc.bom); }

// A null byte means binary — the editor shows a notice instead of mojibake.
export function looksBinary(text) { return text.includes('\u0000'); }

// Load (or return) the doc for `file`. A clean doc is re-synced with the disk
// so external edits — a Claude session rewriting the file — show up on reopen.
// Resolves { doc } or { error } / { binary: true }.
export async function ensureDoc(file) {
  if (CAD_EXT.has(extOf(file))) return { binary: true };
  const existing = docs.get(file);
  const r = await readFromDisk(file);
  if (!r || !r.ok) return existing ? { doc: existing } : { error: (r && r.error) || 'could not read' };
  if (looksBinary(r.text)) return { binary: true };
  if (existing) {
    if (!existing.model.isDisposed()) {
      if (existing.root !== repoRoot) return { error: 'The previous folder is still closing' };
      reconcile(existing, r);
      return { doc: existing };
    }
    docs.delete(file);
  }
  return { doc: createDoc(file, r.text, { lossy: r.lossy }) };
}

function createDoc(file, text, { lossy = false } = {}) {
  const uri = monaco.Uri.file(absolutePathOf(file));
  const language = languageForFile(file, monaco.languages.getLanguages());
  const model = monaco.editor.getModel(uri) || monaco.editor.createModel(stripBom(text), language, uri);
  if (model.getValue() !== stripBom(text)) model.setValue(stripBom(text));
  const doc = {
    file,
    root: repoRoot,  // the folder a relative `file` belongs to
    model,
    diskText: text,
    bom: hasBom(text),
    savedVersionId: model.getAlternativeVersionId(),
    lossy: false,    // not UTF-8: saving the decoded text would corrupt it
    readOnly: false,
    conflict: false, // the disk changed while the buffer had unsaved edits
    viewState: null,
    wasDirty: false,
  };
  setLossy(doc, lossy);
  docs.set(file, doc);
  reportOpenFiles();
  model.onDidChangeContent(() => {
    const dirty = isDirty(doc);
    if (dirty !== doc.wasDirty) { doc.wasDirty = dirty; emit(doc, 'dirty'); }
  });
  model.onWillDispose(() => {
    if (docs.get(file) === doc) docs.delete(file);
    reportOpenFiles();
    emit(doc, 'disposed');
  });
  return doc;
}

function setLossy(doc, lossy) {
  doc.lossy = !!lossy;
  doc.readOnly = doc.lossy || isAbsolutePath(doc.file) || CAD_EXT.has(extOf(doc.file));
}

// Tell main which files are open, so it reports their changes even inside folders
// its watcher otherwise ignores. Coalesced: tabs open and close in bursts.
let openFilesQueued = false;
function reportOpenFiles() {
  if (openFilesQueued) return;
  openFilesQueued = true;
  queueMicrotask(() => { openFilesQueued = false; window.api.setEditorOpenFiles([...docs.keys()]); });
}

// Bring a doc in line with a fresh read of its file.
function reconcile(doc, { text, lossy }) {
  if (text !== doc.diskText) { applyDiskText(doc, text, lossy); return; }
  if (!doc.conflict) return;
  clearConflict(doc); // the disk went back to the version the buffer started from
  emit(doc, 'dirty');
}

function clearConflict(doc) {
  doc.conflict = false;
  doc.pendingDiskText = undefined;
  doc.pendingLossy = false;
}

function flagConflict(doc, text, lossy) {
  doc.conflict = true;
  doc.pendingDiskText = text;
  doc.pendingLossy = !!lossy;
  emit(doc, 'conflict');
}

// Replace the buffer with what's on disk as one undoable edit (so a reload can
// be undone) and mark it clean.
function applyDiskText(doc, text, lossy) {
  const { model } = doc;
  if (isDirty(doc)) { flagConflict(doc, text, lossy); return; }
  model.pushStackElement();
  model.pushEditOperations([], [{ range: model.getFullModelRange(), text: stripBom(text) }], () => null);
  // The edit above is normalised to the buffer's old line endings.
  const eol = dominantEol(text);
  if (eol && eol !== model.getEOL()) {
    const { EndOfLineSequence } = monaco.editor;
    model.pushEOL(eol === '\n' ? EndOfLineSequence.LF : EndOfLineSequence.CRLF);
  }
  model.pushStackElement();
  doc.diskText = text;
  doc.bom = hasBom(text);
  setLossy(doc, lossy);
  doc.savedVersionId = model.getAlternativeVersionId();
  doc.wasDirty = false;
  clearConflict(doc);
  emit(doc, 'reloaded');
}

// The user chose "Reload" on a conflict: drop their edits for the disk version,
// read afresh since it may have moved on again.
export async function acceptDiskVersion(doc) {
  const r = await readFromDisk(doc.file, doc.root);
  if (doc.model.isDisposed()) return;
  const fresh = r && r.ok && !looksBinary(r.text);
  const text = fresh ? r.text : doc.pendingDiskText ?? doc.diskText;
  const lossy = fresh ? r.lossy : doc.pendingLossy;
  doc.savedVersionId = doc.model.getAlternativeVersionId(); // so applyDiskText treats it as clean
  applyDiskText(doc, text, lossy);
}

// The user chose "Keep mine": their buffer stays and will overwrite on save.
export function keepBufferVersion(doc) {
  doc.diskText = doc.pendingDiskText ?? doc.diskText;
  clearConflict(doc);
  emit(doc, 'dirty');
}

// Re-read the given files (repo-relative; null = every open doc) after a
// filesystem change and pull in external edits.
export async function syncFromDisk(paths) {
  const wanted = paths ? new Set(paths) : null;
  for (const doc of [...docs.values()]) {
    if ((doc.readOnly && !doc.lossy) || (wanted && !wanted.has(doc.file))) continue;
    const before = doc.diskText;
    const r = await readFromDisk(doc.file, doc.root);
    if (!r || !r.ok || looksBinary(r.text) || doc.model.isDisposed()) continue;
    if (doc.diskText !== before) continue; // saved or reloaded meanwhile: this read is stale
    reconcile(doc, r);
  }
}

// Write the buffer to the folder it was opened from. Refused with `{ conflict }`
// when the file changed since we last read it, unless `force`. Saves of one doc
// queue up: an overlapping one would mistake the other's write for a conflict.
export function saveDoc(doc, opts) {
  if (!doc) return Promise.resolve({ ok: false });
  const result = (doc.saving || Promise.resolve()).then(() => writeDoc(doc, opts))
    .catch((e) => ({ ok: false, error: e.message }));
  doc.saving = result;
  return result;
}

async function writeDoc(doc, { force = false } = {}) {
  if (doc.readOnly || doc.model.isDisposed()) return { ok: false };
  const text = bufferText(doc);
  const versionAtSave = doc.model.getAlternativeVersionId();
  const expected = force ? undefined : doc.diskText;
  let r = await window.api.writeText(doc.file, text, { expected, root: doc.root || undefined });
  if (r && r.rootChanged) r = await window.api.writeTextAbs(`${doc.root}/${doc.file}`, text, { expected });
  if (r && r.conflict) {
    if (!doc.model.isDisposed()) flagConflict(doc, r.text, r.lossy);
    return { ok: false, conflict: true, error: r.error };
  }
  if (!r || !r.ok) return { ok: false, error: r && r.error };
  doc.diskText = text;
  doc.savedVersionId = versionAtSave;
  clearConflict(doc);
  doc.wasDirty = isDirty(doc); // typing during the write keeps it dirty
  emit(doc, 'saved');
  return { ok: true };
}

// Close a doc's model (its tab closed and nothing else needs it).
export function disposeDoc(doc) {
  if (!doc.model.isDisposed()) doc.model.dispose();
  docs.delete(doc.file);
}

// A file renamed/moved in the explorer: carry its buffer (unsaved edits and
// all) over to a model at the new path.
export function renameDoc(oldFile, newFile) {
  const doc = docs.get(oldFile);
  if (!doc) return null;
  const value = doc.model.getValue();
  const dirty = isDirty(doc);
  const { diskText, lossy, conflict, pendingDiskText, pendingLossy } = doc;
  disposeDoc(doc);
  const replaced = docs.get(newFile);
  if (replaced) disposeDoc(replaced);
  const moved = createDoc(newFile, diskText, { lossy });
  if (dirty) moved.model.setValue(value);
  if (conflict) flagConflict(moved, pendingDiskText, pendingLossy);
  return moved;
}

// Language servers ask for files they reference (definitions, references, edits
// in other files). Load them as models without opening a tab.
export async function ensureModelForUri(uri) {
  const file = fileKeyForUri(uri);
  const r = await ensureDoc(file);
  return r.doc ? r.doc.model : null;
}
