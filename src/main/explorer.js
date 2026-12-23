const { shell, clipboard, session, ipcMain } = require('electron');
const bridge = require('./remote-bridge');
const path = require('path');
const { pathToFileURL } = require('url');
const fs = require('fs');
const os = require('os');
const { getRepoPath, onRepoChange } = require('./repo');
const { git } = require('./git');
const { shouldSkipDir, isReportedChange, GREP_EXCLUDE_PATHSPECS } = require('./search-ignore');
const { decodeText, isSaveConflict, parseGrepOutput } = require('./text-file-lib');
const { sendToRenderer } = require('./window');
const { isCadFile } = require('./cad-files');
const { withClipboardRetry } = require('./clipboard-lib');
const { publishApk } = require('./apk-server');
const { subscribeRepo } = require('./fs-watch');

const MAX_TEXT_BYTES = 20 * 1024 * 1024;
const MAX_ASSET_BYTES = 64 * 1024 * 1024;
const PASTE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// Extension â†’ MIME for the asset viewer (image preview / pixel editor / audio /
// 3D model). The model MIMEs are only used to label the bytes; the three.js
// loaders dispatch off the extension, not the MIME.
const ASSET_MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  bmp: 'image/bmp', webp: 'image/webp', svg: 'image/svg+xml', ico: 'image/x-icon',
  wav: 'audio/wav', ogg: 'audio/ogg', mp3: 'audio/mpeg',
  // Video is absent on purpose: the player streams from the file:// URL that
  // 'file-url' hands back rather than reading the bytes through here.
  glb: 'model/gltf-binary', gltf: 'model/gltf+json', fbx: 'application/octet-stream',
  obj: 'text/plain', usdz: 'model/vnd.usdz+zip', stl: 'model/stl', ply: 'application/octet-stream',
  ai: 'application/illustrator',
  pdf: 'application/pdf',
  apk: 'application/vnd.android.package-archive',
};

// List one directory level for the file explorer (lazy: children fetched on
// expand). Folders first, then alphabetical — VS Code order. `.git` is hidden,
// and so is `.claude/worktrees`: each entry there is a whole second checkout of
// this same project, so browsing into it from the parent tree shows a confusing
// duplicate of everything (and lets a click edit a file in the wrong tree).
// Search and the fs watcher already skip it — they skip every dot-dir — but the
// tree deliberately shows dot-dirs, so it needs this one by name.
const HIDDEN_DIRS = new Set(['.git']);
bridge.handle('list-dir', async (_e, rel) => {
  try {
    const dir = path.join(getRepoPath(), rel || '');
    const inClaude = (rel || '').split(path.sep).join('/') === '.claude';
    const entries = (await fs.promises.readdir(dir, { withFileTypes: true }))
      .filter((d) => !HIDDEN_DIRS.has(d.name) && !(inClaude && d.name === 'worktrees'))
      .map((d) => ({ name: d.name, dir: d.isDirectory() }))
      .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
    return { ok: true, entries };
  } catch (e) { return { ok: false, error: e.message }; }
});

// Create an empty file at a repo-relative path for the explorer's "New file"
// action. Parent folders are created as needed; refuses to clobber an existing
// file and guards against paths escaping the repo.
bridge.handle('create-file', async (_e, rel) => {
  try {
    const repoPath = getRepoPath();
    const abs = path.join(repoPath, rel || '');
    const inside = path.relative(repoPath, abs);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) {
      return { ok: false, error: 'Invalid path' };
    }
    await fs.promises.mkdir(path.dirname(abs), { recursive: true });
    await fs.promises.writeFile(abs, '', { flag: 'wx' }); // wx: fail if it already exists
    return { ok: true, rel: inside.split(path.sep).join('/') };
  } catch (e) {
    return { ok: false, error: e.code === 'EEXIST' ? 'A file with that name already exists' : e.message };
  }
});

// Create an empty folder at a repo-relative path for the explorer's "New folder"
// action. Refuses to clobber an existing entry and guards against paths escaping
// the repo.
bridge.handle('create-folder', async (_e, rel) => {
  try {
    const repoPath = getRepoPath();
    const abs = path.join(repoPath, rel || '');
    const inside = path.relative(repoPath, abs);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) {
      return { ok: false, error: 'Invalid path' };
    }
    const exists = await fs.promises.access(abs).then(() => true, () => false);
    if (exists) {
      return { ok: false, error: 'An item with that name already exists' };
    }
    await fs.promises.mkdir(abs, { recursive: true });
    return { ok: true, rel: inside.split(path.sep).join('/') };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// Recursive filename search for the explorer. Walks the tree async, skipping
// dependency/build dirs (see search-ignore.js); case-insensitive, capped at 500
// hits. The query is split on whitespace into terms that ALL must match the
// file's full repo-relative path (e.g. "enemy .mp3" finds files whose path
// contains both "enemy" and ".mp3", so folder names count too). A term of
// "*.png" or ".png" matches by extension; any other term is a substring of the
// path (which includes the extension, so a bare "png" / "js" gathers that type too).
// fold() here mirrors the renderer's text-fold: NFC so a query typed precomposed
// ("ÅŸ") matches a filename the OS hands back decomposed ("s"+combining cedilla,
// as macOS volumes do), and lowercase for case-insensitivity. Indices don't
// matter for substring matching, so the simple whole-string form is enough.
const fold = (s) => String(s == null ? '' : s).normalize('NFC').toLowerCase();
bridge.handle('search-names', async (_e, q) => {
  const needle = fold((q || '').trim());
  if (!needle) return { ok: true, files: [] };
  const terms = needle.split(/\s+/).map((t) => {
    const ext = /^\*?\.([a-z0-9]+)$/.exec(t);
    return ext ? { suffix: '.' + ext[1] } : { sub: t };
  });
  const files = [];
  const repoPath = getRepoPath();
  async function walk(rel) {
    if (files.length >= 500) return;
    let ents;
    try { ents = await fs.promises.readdir(path.join(repoPath, rel), { withFileTypes: true }); }
    catch { return; }
    for (const d of ents) {
      if (d.isDirectory() && shouldSkipDir(d.name)) continue;
      const childRel = rel ? rel + '/' + d.name : d.name;
      if (d.isDirectory()) { await walk(childRel); continue; }
      const hay = fold(childRel);
      const hit = terms.every((t) => (t.suffix ? hay.endsWith(t.suffix) : hay.includes(t.sub)));
      if (hit && files.length < 500) files.push(childRel);
    }
  }
  await walk('');
  return { ok: true, files };
});

// Flat list of every file in the repo for the Quick Open palette (Ctrl/Cmd+P),
// which fuzzy-matches client-side. Same async walk + skip dirs as search-names,
// but unfiltered and capped higher (10k) so big repos still open instantly.
bridge.handle('list-files', async () => {
  const files = [];
  const repoPath = getRepoPath();
  async function walk(rel) {
    if (files.length >= 10000) return;
    let ents;
    try { ents = await fs.promises.readdir(path.join(repoPath, rel), { withFileTypes: true }); }
    catch { return; }
    for (const d of ents) {
      if (d.isDirectory() && shouldSkipDir(d.name)) continue;
      const childRel = rel ? rel + '/' + d.name : d.name;
      if (d.isDirectory()) { await walk(childRel); continue; }
      if (files.length < 10000) files.push(childRel);
    }
  }
  await walk('');
  return { ok: true, files };
});

// Content search ("References"): git grep runs in a subprocess so it never
// blocks the main thread. --untracked also greps new (un-ignored) files; the
// trailing pathspecs prune dependency/build dirs (search-ignore.js) so an
// un-ignored node_modules doesn't drown out real hits. Capped at 500 matches.
// ponytail: parse stdout regardless of exit code — grep exits 1 on no matches.
// A plain folder has no index to search, so it falls back to --no-index.
bridge.handle('search-refs', async (_e, q) => {
  if (!q) return { ok: true, matches: [] };
  const grep = (scope) => git(['grep', '-n', '-z', '-I', '-F', '-i', scope, '-e', q, '--', ...GREP_EXCLUDE_PATHSPECS]);
  let r = await grep('--untracked');
  if (!r.ok && /not a git repository/i.test(r.stderr)) r = await grep('--no-index');
  return { ok: true, matches: parseGrepOutput(r.stdout, 500) };
});

// Read a repo-relative text file for the explorer's file editor.
bridge.handle('read-text', async (_e, file) => {
  try {
    const abs = path.join(getRepoPath(), file);
    const { size } = await fs.promises.stat(abs);
    if (size > MAX_TEXT_BYTES) return { ok: false, error: 'File is too large to open as text (exceeds 20 MB limit)' };
    return { ok: true, ...decodeText(await fs.promises.readFile(abs)) };
  } catch (e) { return { ok: false, error: e.message }; }
});

// Read a text file by ABSOLUTE path. The editor reads through this: its
// documents are tied to the folder they were opened from, which main may already
// have switched away from, and a language server can point outside the repo
// (go-to-definition into a stdlib stub). Registered on ipcMain directly, not the remote bridge,
// so a paired phone can't use it to read arbitrary files off this machine.
ipcMain.handle('read-text-abs', async (_e, abs) => {
  try {
    if (!path.isAbsolute(abs)) return { ok: false, error: 'Not an absolute path' };
    const { size } = await fs.promises.stat(abs);
    if (size > MAX_TEXT_BYTES) return { ok: false, error: 'File is too large to open as text (exceeds 20 MB limit)' };
    return { ok: true, ...decodeText(await fs.promises.readFile(abs)) };
  } catch (e) { return { ok: false, error: e.message }; }
});

async function isLossyFile(abs) {
  const buf = await fs.promises.readFile(abs).catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e)));
  return !!buf && decodeText(buf).lossy;
}

// Write an editor buffer unless the file changed since the editor last read it. A
// caller that sends no `expected` (the phone) edited the decoded text without knowing
// about a legacy encoding, so it is refused there.
async function writeTextChecked(abs, text, expected) {
  if (typeof expected === 'string') {
    const buf = await fs.promises.readFile(abs).catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e)));
    const disk = buf && decodeText(buf);
    if (isSaveConflict({ current: disk && disk.text, expected, text })) {
      return { ok: false, conflict: true, ...disk, error: 'The file changed on disk' };
    }
  }
  if (typeof expected !== 'string' && await isLossyFile(abs)) {
    return { ok: false, error: 'This file is not UTF-8 text, so saving it here would damage it.' };
  }
  await fs.promises.writeFile(abs, text);
  return { ok: true };
}

// Save an editor buffer by ABSOLUTE path. Only used when the open folder
// switched while a file from the previous folder still had unsaved edits: the
// repo-relative write-text would land in the new folder. Limited to files that
// already exist (it can't be used to create arbitrary files) and kept off the
// remote bridge like read-text-abs.
ipcMain.handle('write-text-abs', async (_e, { abs, text, expected }) => {
  try {
    if (!path.isAbsolute(abs)) return { ok: false, error: 'Not an absolute path' };
    if (isCadFile(abs)) return { ok: false, error: 'Save this design from the CAD editor.' };
    await fs.promises.access(abs, fs.constants.W_OK);
    return await writeTextChecked(abs, text, expected);
  } catch (e) { return { ok: false, error: e.message }; }
});

// Write a repo-relative text file back to disk (the editor's Save). Guards
// against paths escaping the repo, same as create/rename/delete. Optional:
// `expected` (the text the editor last saw on disk) turns an overwrite of someone
// else's change into `{ conflict, text }`; `root` (the folder the buffer came from)
// turns a write that raced a folder switch into `{ rootChanged }`.
bridge.handle('write-text', async (_e, { file, text, expected, root }) => {
  try {
    const repoPath = getRepoPath();
    if (root && path.resolve(root + path.sep) !== path.resolve(repoPath || '')) return { ok: false, rootChanged: true, error: 'The open folder changed' };
    const abs = path.join(repoPath, file);
    const inside = path.relative(repoPath, abs);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return { ok: false, error: 'Invalid path' };
    if (isCadFile(abs)) return { ok: false, error: 'Save this design from the CAD editor.' };
    return await writeTextChecked(abs, text, expected);
  } catch (e) { return { ok: false, error: e.message }; }
});

// Resolve a path the user Ctrl+clicked in the terminal. Absolute paths are used
// as-is; bare ones resolve against `baseDir` — the *originating* terminal's own
// directory (a session's repo, or a console's cwd), which the renderer passes
// per-terminal since it can differ from whichever folder is currently open in
// the explorer. Falls back to the open folder when no baseDir is given (e.g.
// the onboarding terminal, before any repo is open). Reports whether the
// resolved path exists, is a file or dir, and sits inside the *open* repo —
// the renderer routes in-repo files to the explorer's viewer, directories to
// the OS file browser, and anything else to the OS via open-external.
const statOrNull = (p) => fs.promises.stat(p).then((st) => st, () => null);

// Last-resort lookup for a clicked relative path that resolves nowhere: walk
// the open repo (bounded, skipping heavy dirs) for a path whose tail matches.
// Handles tool output that prints paths relative to some deeper directory.
async function findInRepo(repoPath, relParts) {
  const SKIP = new Set(['node_modules', '.git', 'dist', 'out', 'build']);
  const suffix = relParts.join('/').toLowerCase();
  const queue = [repoPath];
  let visited = 0;
  while (queue.length && visited < 400) {
    const dir = queue.shift();
    visited++;
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) { if (!SKIP.has(ent.name)) queue.push(abs); continue; }
      const rel = path.relative(repoPath, abs).split(path.sep).join('/').toLowerCase();
      if (rel === suffix || rel.endsWith('/' + suffix)) return abs;
    }
  }
  return null;
}

bridge.handle('resolve-link-path', async (_e, raw, baseDir) => {
  try {
    const p = String(raw || '').trim();
    if (!p) return { ok: false };
    const repoPath = getRepoPath();
    const base = baseDir || repoPath;
    let abs = path.isAbsolute(p) ? path.normalize(p) : path.resolve(base, p);
    let st = await statOrNull(abs);
    if (!st && !path.isAbsolute(p)) {
      // Fallbacks for relative paths: the open repo root, then a bounded
      // repo-wide search treating the clicked text as a path suffix.
      const atRoot = path.resolve(repoPath, p);
      if (atRoot !== abs) { st = await statOrNull(atRoot); if (st) abs = atRoot; }
      if (!st) {
        const found = await findInRepo(repoPath, p.split(/[\\/]/).filter((s) => s && s !== '.' && s !== '..'));
        if (found) { abs = found; st = await statOrNull(found); }
      }
    }
    if (!st) return { ok: false };
    const rel = path.relative(repoPath, abs).split(path.sep).join('/');
    const inRepo = !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
    return { ok: true, isFile: st.isFile(), isDir: st.isDirectory(), inRepo, rel, abs };
  } catch { return { ok: false }; }
});

// Open a web URL in the default browser, or a filesystem path in its OS handler
// (used for the inline browser's "open externally" button and out-of-repo files).
bridge.handle('open-external', async (_e, target) => {
  try {
    if (/^https?:\/\//i.test(target)) { await shell.openExternal(target); return { ok: true }; }
    const err = await shell.openPath(target);
    return { ok: !err, error: err };
  } catch (e) { return { ok: false, error: e.message }; }
});

// Resolve a repo-relative path to a file:// URL for the editor's HTML preview
// webview. pathToFileURL handles the drive letter and percent-encodes spaces and
// non-ASCII characters, so the webview loads it verbatim. Guarded to stay in-repo.
bridge.handle('file-url', (_e, file) => {
  try {
    const repoPath = getRepoPath();
    const abs = path.join(repoPath, file);
    const inside = path.relative(repoPath, abs);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return { ok: false, error: 'Invalid path' };
    return { ok: true, url: pathToFileURL(abs).href };
  } catch (e) { return { ok: false, error: e.message }; }
});

// Clear the inline browser's cookies. The <webview> runs in the persistent
// `persist:browser` partition (so cookies survive restarts); this wipes just
// that partition's cookies, leaving the app's own session untouched.
bridge.handle('clear-web-data', async () => {
  try {
    await session.fromPartition('persist:browser').clearStorageData({ storages: ['cookies'] });
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

// Rename a file or folder within the repo.
bridge.handle('rename-file', async (_e, oldRel, newRel) => {
  // A remote (phone) call carries one argument, so it sends { from, to }; the desktop
  // renderer passes the two paths positionally.
  if (oldRel && typeof oldRel === 'object') ({ from: oldRel, to: newRel } = oldRel);
  try {
    const repoPath = getRepoPath();
    const oldAbs = path.join(repoPath, oldRel);
    const newAbs = path.join(repoPath, newRel);
    const oldInside = path.relative(repoPath, oldAbs);
    const newInside = path.relative(repoPath, newAbs);
    if (!oldInside || oldInside.startsWith('..') || path.isAbsolute(oldInside)) return { ok: false, error: 'Invalid path' };
    if (!newInside || newInside.startsWith('..') || path.isAbsolute(newInside)) return { ok: false, error: 'Invalid path' };
    const target = await fs.promises.stat(newAbs, { bigint: true }).catch(() => null);
    // On a case-insensitive disk, Foo.js -> foo.js finds the file itself.
    const caseOnly = target && oldAbs.toLowerCase() === newAbs.toLowerCase()
      && (await fs.promises.stat(oldAbs, { bigint: true })).ino === target.ino;
    if (target && !caseOnly) return { ok: false, error: 'A file with that name already exists' };
    await fs.promises.rename(oldAbs, newAbs);
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

// Delete a file or folder within the repo. Uses the OS trash (Recycle Bin) so
// the action stays recoverable rather than a permanent unlink.
bridge.handle('delete-file', async (_e, rel) => {
  try {
    const repoPath = getRepoPath();
    const abs = path.join(repoPath, rel);
    const inside = path.relative(repoPath, abs);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return { ok: false, error: 'Invalid path' };
    await shell.trashItem(abs);
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

// Open a repo-relative file in the OS's default program for its type — the asset
// viewer's "Open externally" button (a .glb in the system 3D viewer, an image in
// the default image app, …). Resolves the path against repoPath here so the
// renderer never has to know the absolute path.
bridge.handle('open-asset-external', async (_e, rel) => {
  try {
    const repoPath = getRepoPath();
    const abs = path.join(repoPath, rel);
    const inside = path.relative(repoPath, abs);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return { ok: false, error: 'Invalid path' };
    const err = await shell.openPath(abs);
    return { ok: !err, error: err };
  } catch (e) { return { ok: false, error: e.message }; }
});

// Reveal a repo-relative file or folder in the OS file browser (Explorer/Finder),
// selecting it within its parent folder.
bridge.handle('reveal-in-folder', (_e, rel) => {
  try {
    const repoPath = getRepoPath();
    const abs = path.join(repoPath, rel);
    const inside = path.relative(repoPath, abs);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return { ok: false, error: 'Invalid path' };
    shell.showItemInFolder(abs);
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

// Read/write a repo-relative binary asset as base64 for the viewer/editor.
// Paths come from git porcelain (inside the repo), so no traversal guard.
bridge.handle('read-asset', async (_e, file) => {
  try {
    const abs = path.join(getRepoPath(), file);
    const { size } = await fs.promises.stat(abs);
    if (size > MAX_ASSET_BYTES) return { ok: false, error: 'Asset is too large to load in memory (exceeds 64 MB limit)' };
    const ext = path.extname(abs).slice(1).toLowerCase();
    return { ok: true, base64: (await fs.promises.readFile(abs)).toString('base64'),
      mime: ASSET_MIME[ext] || 'application/octet-stream' };
  } catch (e) { return { ok: false, error: e.message }; }
});
// Read one byte range of a repo-relative binary as base64, so a large file (an
// .apk the phone is sideloading) can be pulled over the relay without any single
// frame exceeding its 16MB cap — read-asset ships the whole file in one frame and
// would trip that. `size` is the total, so the caller knows when it's done. The
// caller must request ranges whose length is a multiple of 3: base64 slices only
// concatenate cleanly on 3-byte boundaries (else '=' padding lands mid-stream).
const ASSET_CHUNK = 6 * 1024 * 1024;
bridge.handle('read-asset-chunk', async (_e, { file, offset = 0, length = ASSET_CHUNK }) => {
  let fh;
  try {
    const abs = path.join(getRepoPath(), file);
    const { size } = await fs.promises.stat(abs);
    const end = Math.min(offset + length, size);
    const buf = Buffer.alloc(Math.max(0, end - offset));
    if (buf.length) { fh = await fs.promises.open(abs, 'r'); await fh.read(buf, 0, buf.length, offset); }
    return { ok: true, base64: buf.toString('base64'), size };
  } catch (e) { return { ok: false, error: e.message }; }
  finally { await fh?.close(); }
});
// Publish a repo-relative .apk on the LAN HTTP server and return candidate download
// URLs (one per LAN address) plus its size. The phone prefers this (a streamed HTTP
// GET) over read-asset-chunk for sideloading; an empty `urls` means no LAN address,
// so it falls back to the chunked socket read. Guards traversal like write channels.
bridge.handle('apk-http-url', async (_e, file) => {
  try {
    const repoPath = getRepoPath();
    const abs = path.join(repoPath, file);
    const inside = path.relative(repoPath, abs);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return { ok: false, error: 'Invalid path' };
    const { size } = await fs.promises.stat(abs);
    const pub = await publishApk(abs, path.basename(abs));
    return { ok: true, urls: pub.urls, size, port: pub.port, path: pub.path };
  } catch (e) { return { ok: false, error: e.message }; }
});
bridge.handle('write-asset', async (_e, { file, base64 }) => {
  try { await fs.promises.writeFile(path.join(getRepoPath(), file), Buffer.from(base64, 'base64')); return { ok: true }; }
  catch (e) { return { ok: false, error: e.message }; }
});

// A terminal PTY can't carry pasted image bytes, so when the clipboard holds a
// bitmap we spill it to a temp PNG and hand back the path; the renderer pastes
// that path into the session (as an "@<path>" mention Claude can read). Returns
// { ok: false } when the clipboard has no image, so the caller falls back to a
// normal text paste.
const PASTE_DIR = path.join(os.tmpdir(), 'claude-ide-pastes');

async function pruneStalePastes() {
  try {
    const names = await fs.promises.readdir(PASTE_DIR);
    const cutoff = Date.now() - PASTE_MAX_AGE_MS;
    for (const name of names) {
      const full = path.join(PASTE_DIR, name);
      try {
        const st = await fs.promises.stat(full);
        if (st.mtimeMs < cutoff) await fs.promises.unlink(full);
      } catch { /* vanished or inaccessible */ }
    }
  } catch { /* dir does not exist yet */ }
}
pruneStalePastes();

bridge.handle('paste-image', async () => {
  try {
    // Only the read can throw transiently (clipboard lock); an empty clipboard is
    // a valid "no image", so it returns null rather than retrying. fs work stays
    // outside the retry so a real write failure isn't retried as if it were a lock.
    const img = await withClipboardRetry(() => {
      const i = clipboard.readImage();
      return i.isEmpty() ? null : i;
    }, { fallback: null });
    if (!img) return { ok: false };
    await fs.promises.mkdir(PASTE_DIR, { recursive: true });
    const file = path.join(PASTE_DIR, `paste-${Date.now()}.png`);
    await fs.promises.writeFile(file, img.toPNG());
    return { ok: true, path: file };
  } catch (e) { return { ok: false, error: e.message }; }
});

// Terminal copy/paste goes through the main-process clipboard: the renderer's
// async navigator.clipboard is unreliable under file:// (not a secure context,
// so navigator.clipboard can be undefined and throw synchronously) and needs
// document focus the canvas can briefly lack right after a selection.
//
// Both calls retry: on Windows the clipboard is a single lock another process can
// briefly hold, so a bare readText()/writeText() intermittently throws
// "OpenClipboard failed". Without the retry that throw rejected the IPC call and
// the renderer's paste() swallowed the rejection, silently dropping the paste.
bridge.handle('clipboard-write', (_e, text) =>
  withClipboardRetry(() => { clipboard.writeText(text || ''); return true; }, { fallback: false }));
bridge.handle('clipboard-read', () =>
  withClipboardRetry(() => clipboard.readText(), { fallback: '' }));

// Auto-refresh the explorer tree when the repo changes on disk, so the user
// never has to hit a refresh button. One recursive fs.watch over the repo root
// catches create/rename/delete/edit at any depth (recursive is native on
// win32/darwin). Two cheap guards keep it from hurting performance:
//   1. Events whose top path segment is a skipped dir (node_modules, .git, build
//      output — see search-ignore.js) are dropped before they cost anything, so
//      a churning dependency/build dir never triggers a rebuild.
//   2. The rest are debounced into a single `tree-changed` per quiet window, so a
//      burst (git checkout, npm install of real source, save-all) collapses to
//      one renderer rebuild. A trailing-edge timer means the last event in a
//      burst always fires, so nothing is missed.
const TREE_DEBOUNCE_MS = 250;
const TREE_MAX_WAIT_MS = 2000;
const MAX_CHANGED_PATHS = 1000;
let unwatch = null;
let debounce = null;
let firstEventAt = 0;

// Files open in the editor: their changes are reported even from a skipped folder
// (.claude/memory, build), or a save would overwrite an edit the editor never saw.
let openFiles = new Set();
ipcMain.on('editor-open-files', (_e, files) => { openFiles = new Set(Array.isArray(files) ? files : []); });

// Repo-relative paths ('/'-separated) changed since the last tree-changed, sent
// along so the editor can reload just the open files that changed on disk.
// `null` means "unknown" (the watcher gave no filename or too many files changed)
// — listeners then treat every open file as possibly changed.
let changedPaths = new Set();

function flushTreeChanged() {
  if (debounce) { clearTimeout(debounce); debounce = null; }
  firstEventAt = 0;
  const paths = changedPaths ? [...changedPaths] : null;
  changedPaths = new Set();
  sendToRenderer('tree-changed', paths);
}

function scheduleTreeChanged(filename) {
  if (changedPaths && filename) {
    changedPaths.add(String(filename).split(path.sep).join('/'));
    if (changedPaths.size > MAX_CHANGED_PATHS) changedPaths = null;
  } else {
    changedPaths = null;
  }
  const now = Date.now();
  if (!firstEventAt) firstEventAt = now;
  const remainingMax = TREE_MAX_WAIT_MS - (now - firstEventAt);
  if (remainingMax <= 0) {
    flushTreeChanged();
    return;
  }
  if (debounce) clearTimeout(debounce);
  debounce = setTimeout(flushTreeChanged, Math.min(TREE_DEBOUNCE_MS, remainingMax));
}

function watchRepo() {
  if (unwatch) { unwatch(); unwatch = null; }
  if (debounce) { clearTimeout(debounce); debounce = null; }
  firstEventAt = 0;
  changedPaths = new Set();
  const repoPath = getRepoPath();
  if (!repoPath) return; // nothing to watch until a folder is opened
  unwatch = subscribeRepo(repoPath, (_event, filename) => {
    if (filename && !isReportedChange(String(filename).split(path.sep).join('/'), openFiles)) return;
    scheduleTreeChanged(filename);
  });
}

watchRepo();
onRepoChange(watchRepo);

module.exports = {};
