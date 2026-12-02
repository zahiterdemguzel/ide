// Which file paths mentioned in a session's chat are real files the phone can open.
// The phone sends every path-looking token it renders; this answers with the ones
// that exist inside the open folder, as the repo-relative path its Files viewer
// reads. The path math lives in chat-links-lib.js.
const fsp = require('fs/promises');
const os = require('os');
const bridge = require('./remote-bridge');
const { getRepoPath } = require('./repo');
const { sessions, sessionCwd } = require('./sessions');
const { candidatePath, openFolderRelative, normalizeCandidates, isReadableExternalImage } = require('./chat-links-lib');
const { imageMimeForPath } = require('./seen-images-lib');

// Same cap as the Seen-by-AI forwarding: the model never sees a bigger image either.
const MAX_EXTERNAL_IMAGE_BYTES = 20 * 1024 * 1024;

const readableRoots = (session) => ({ cwd: sessionCwd(session), home: os.homedir(), tmp: os.tmpdir() });

async function isFile(abs) {
  try { return (await fsp.stat(abs)).isFile(); } catch { return false; }
}

bridge.handle('resolve-chat-paths', async (_e, { id, paths } = {}) => {
  const repoPath = getRepoPath();
  const cwd = sessionCwd(sessions.get(id));
  const home = os.homedir();
  const resolved = {};
  await Promise.all(normalizeCandidates(paths).map(async (token) => {
    const target = candidatePath(token, { cwd, home });
    const rel = target && openFolderRelative(target.abs, repoPath);
    if (rel && await isFile(target.abs)) { resolved[token] = { path: rel, line: target.line }; return; }
    // Outside the open folder only an image is linkable; the phone fetches its bytes
    // with read-chat-image because the repo-relative file channels can't reach it.
    if (target && isReadableExternalImage(target.abs, readableRoots(sessions.get(id))) && await isFile(target.abs)) {
      resolved[token] = { path: target.abs, line: 0, external: true };
    }
  }));
  return { ok: true, resolved };
});

bridge.handle('read-chat-image', async (_e, { id, path: absPath } = {}) => {
  const abs = String(absPath || '');
  if (!isReadableExternalImage(abs, readableRoots(sessions.get(id)))) return { ok: false, error: 'This image cannot be opened.' };
  try {
    const { size } = await fsp.stat(abs);
    if (size > MAX_EXTERNAL_IMAGE_BYTES) return { ok: false, error: 'This image is too large to open on the phone.' };
    return { ok: true, mimeType: imageMimeForPath(abs), base64: (await fsp.readFile(abs)).toString('base64') };
  } catch {
    return { ok: false, error: 'This image no longer exists.' };
  }
});
