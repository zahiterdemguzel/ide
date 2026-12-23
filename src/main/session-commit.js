const bridge = require('./remote-bridge');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { sendToRenderer } = require('./window');
const { git, repoWrite } = require('./git');
const { sessions, sessionCwd, trackedFiles, pathsClaimedByOthers, setSessionState, persistSession, guard } = require('./sessions');
const { commitContent, inverseEdits, contentWithoutSession, replayEdits, utf8Text } = require('./edit-ops');
const { companionPaths } = require('./companion-files');
const { sumNumstat, blobMode } = require('./git-parse');
const { runCommitModel } = require('./commit-model');
const { commitMessagePrompt, cleanCommitMessage, fallbackCommitMessage } = require('./commit-msg');
const { createLimiter } = require('./concurrency');

// The commit model can be slow (Haiku's CLI fallback can hang; a local model may
// run on CPU and has to load the GGUF first); cap the per-session message
// generation so the commit button never spins indefinitely. On timeout we commit
// with the deterministic session-title fallback instead.
const COMMIT_MSG_TIMEOUT_MS = 60000;

// Every git call in this file must run in the SESSION's own tree, never the
// folder that happens to be open: a session keeps running after the user opens
// another project, and a worktree session's tree is never the open folder. Bind
// the cwd once per entry point instead of threading an opts object through every
// call (and forgetting one, which silently writes to the wrong repo).
const boundGit = (cwd) => (args, opts = {}) => git(args, { ...opts, cwd });

// The file mode each entry is committed with, as a lookup by path (see blobMode).
async function entryModes(entries, headSha, g, cwd) {
  const paths = entries.filter((e) => !e.delete).map((e) => e.path);
  const headModes = new Map();
  for (let i = 0; headSha && i < paths.length; i += 100) {
    const r = await g(['ls-tree', '-z', headSha, '--', ...paths.slice(i, i + 100)]);
    for (const row of r.stdout.split('\0').filter(Boolean)) headModes.set(row.slice(row.indexOf('\t') + 1), row.slice(0, 6));
  }
  return (rel) => {
    let diskMode = null;
    try { diskMode = fs.statSync(path.join(cwd, rel)).mode; } catch { /* gone: HEAD's mode stands */ }
    return blobMode({ headMode: headModes.get(rel), diskMode, platform: process.platform });
  };
}

// Build one commit whose tree is HEAD with only `entries` applied — via a
// throwaway index + commit-tree, so the real index and the working tree are
// never touched. That's what lets two sessions that edited the SAME file each
// commit only their own hunks: we commit a synthesized blob, not whatever the
// shared working file currently holds. Each entry is either
//   { path, content }   — write/replace this blob (content is a string or Buffer,
//                          so a binary file a Bash tool produced commits intact)
//   { path, delete: true } — remove this path (a file the session moved out or rm'd)
async function commitBlobs(entries, msg, cwd) {
  const g = boundGit(cwd);
  const head = await g(['rev-parse', '-q', '--verify', 'HEAD']);
  const headSha = head.stdout.trim();
  const idxFile = path.join(os.tmpdir(), `ide-sess-idx-${crypto.randomUUID()}`);
  const env = { ...process.env, GIT_INDEX_FILE: idxFile };
  const staged = [];  // {path, sha, mode} to sync into the real index after the commit
  const removed = []; // paths to drop from the real index after the commit
  try {
    const seed = headSha ? await g(['read-tree', headSha], { env }) : await g(['read-tree', '--empty'], { env });
    if (!seed.ok) return seed;
    const modeOf = await entryModes(entries, headSha, g, cwd);
    for (const e of entries) {
      if (e.delete) {
        const upd = await g(['update-index', '--force-remove', e.path], { env });
        if (!upd.ok) return upd;
        removed.push(e.path);
        continue;
      }
      const hash = await g(['hash-object', '-w', '--stdin', '--path', e.path], { input: e.content });
      if (!hash.ok) return hash;
      const sha = hash.stdout.trim();
      const mode = modeOf(e.path);
      const upd = await g(['update-index', '--add', '--cacheinfo', `${mode},${sha},${e.path}`], { env });
      if (!upd.ok) return upd;
      staged.push({ path: e.path, sha, mode });
    }
    const tree = await g(['write-tree'], { env });
    if (!tree.ok) return tree;
    const ct = await g(['commit-tree', tree.stdout.trim(), '-m', msg, ...(headSha ? ['-p', headSha] : [])]);
    if (!ct.ok) return ct;
    // Compare-and-swap: move HEAD only if it is still the commit we built on
    // (`''` as the old value means "must not exist" — the empty-repo case). The
    // commit path is serialized (repoWrite), so this only fires when something
    // outside the app moved HEAD mid-commit — a terminal, a session running `git
    // commit` itself. Without the old value, update-ref would happily overwrite
    // that commit and drop it from history.
    const ref = await g(['update-ref', 'HEAD', ct.stdout.trim(), headSha]);
    if (!ref.ok) return { ...ref, stderr: 'HEAD moved while this commit was being prepared — nothing was committed. Try again.' };
    // Sync the REAL index for just these paths, so they read as clean against the
    // new HEAD and only the OTHER session's edits remain as unstaged changes.
    // Other paths in the index are left alone.
    // --add: --cacheinfo refuses a path not already in the index (a file the
    // session newly created), which would leave HEAD ahead of the index and
    // surface as a phantom staged-delete + untracked pair. --add covers both the
    // new-path and update-existing cases.
    for (const e of staged) await g(['update-index', '--add', '--cacheinfo', `${e.mode},${e.sha},${e.path}`]);
    for (const p of removed) await g(['update-index', '--force-remove', p]);
    // --cacheinfo writes the entry with ZEROED stat data, so every later `git
    // status` has to re-hash those files to decide they're clean. Refresh once
    // here, inside the repo-write lock, to restamp them: otherwise a concurrent
    // reader that can't take index.lock leaves the stale stat in place and the
    // path keeps reading as modified while its diff is empty.
    await g(['update-index', '-q', '--refresh']);
    return ct;
  } finally {
    try { fs.unlinkSync(idxFile); } catch {}
  }
}

// `git show` output is decoded as UTF-8, so a U+FFFD in it means the committed bytes
// may not have been.
const isNotText = (headText, bytes) => headText.includes('\uFFFD') || utf8Text(bytes) === null;

// Whether `bytes` would commit as exactly what HEAD already holds for `rel`.
async function matchesHead(g, rel, bytes) {
  const headSha = await g(['rev-parse', '-q', '--verify', `HEAD:${rel}`]);
  if (!headSha.ok) return false;
  const curSha = await g(['hash-object', '--path', rel, '--stdin'], { input: bytes });
  return curSha.ok && curSha.stdout.trim() === headSha.stdout.trim();
}

// Build the list of blob entries representing ONLY this session's changes vs
// HEAD — for each touched file, replay the session's own edits onto the committed
// (HEAD) version (another session's edits to the same file are left out). Shared
// by commit (which commits the entries) and diff (which renders them). Returns the
// entries plus bookkeeping the commit path needs: which abs paths each entry came
// from (to forget after committing) and which are phantom empty patches (nothing
// to commit, so they're pruned from tracking). `entries` items are either
// { path, content } (string|Buffer blob) or { path, delete: true }.
async function sessionEntries(s, repoPath) {
  const g = boundGit(repoPath);
  const entries = [];
  const committedAbs = [];     // edited (text-op) paths folded in, to forget after a commit
  const committedFileOps = []; // path-level (binary/rename/delete) paths folded in, to forget after
  const emptyAbs = [];         // text-op paths whose net change vs HEAD is nothing (empty patch)
  const emptyFileOps = [];     // path-level paths that would commit nothing (already at HEAD, or gone)
  for (const [abs, ops] of s.edits) {
    const rel = path.relative(repoPath, abs).split(path.sep).join('/');
    if (!rel || rel.startsWith('..')) continue; // outside the repo
    const headFile = await g(['show', `HEAD:${rel}`]);
    let bytes = null;
    try { bytes = fs.readFileSync(abs); } catch { /* gone */ }
    const head = headFile.ok ? headFile.stdout : '';
    // Not UTF-8 on either side: text ops can't be replayed without mangling it, so take
    // the file's own bytes whole.
    if (bytes && isNotText(head, bytes)) {
      if (await matchesHead(g, rel, bytes)) emptyAbs.push(abs);
      else { entries.push({ path: rel, content: bytes }); committedAbs.push(abs); }
      continue;
    }
    const content = commitContent(head, ops, bytes && bytes.toString('utf8'));
    // content === null: an empty patch (replays back to HEAD) or the file is gone.
    // Either way there is nothing to commit, so drop it instead of committing a
    // no-op blob that inflates the file count and stages a diff-less change.
    if (content == null) { emptyAbs.push(abs); continue; }
    entries.push({ path: rel, content }); committedAbs.push(abs);
  }
  // Path-level changes a text op can't represent: a binary file the session
  // created (committed from its current bytes — read as a Buffer so it stays
  // intact), or a file it moved/removed (committed as a deletion).
  const seen = new Set(entries.map((e) => e.path));
  // Snapshot other sessions' claims once (Set), not per path — see pathsClaimedByOthers.
  const editClaimed = pathsClaimedByOthers(s, { edits: true, fileOps: false });
  for (const [abs, kind] of s.fileOps) {
    const rel = path.relative(repoPath, abs).split(path.sep).join('/');
    if (!rel || rel.startsWith('..') || seen.has(rel)) continue; // outside the repo / already an edit
    // A fileOp is filled by a GLOBAL working-tree diff, so a file ANOTHER session
    // edited (via the exact, per-session text-edit signal) while this session's
    // Bash/MCP tool ran can be mis-recorded here. That file is the other session's
    // work; committing it as a whole-file blob would sweep in their edits. Drop it
    // and forget it from tracking — text-edit ownership wins. This also self-heals a
    // fileOp recorded before the fix (or before the other session's edit landed).
    if (editClaimed.has(abs)) { emptyFileOps.push(abs); continue; }
    if (kind === 'delete') {
      // Nothing committed at HEAD means there is nothing to delete — a phantom op.
      if (!(await g(['cat-file', '-e', `HEAD:${rel}`])).ok) { emptyFileOps.push(abs); continue; }
      entries.push({ path: rel, delete: true }); committedFileOps.push(abs); continue;
    }
    let buf = null;
    try { buf = fs.readFileSync(abs); } catch { /* vanished */ }
    if (buf == null) { emptyFileOps.push(abs); continue; }
    // Empty add: the current bytes already match what's committed at HEAD. Compare
    // by blob hash (binary-safe, same filters commitBlobs applies via --path).
    if (await matchesHead(g, rel, buf)) { emptyFileOps.push(abs); continue; }
    entries.push({ path: rel, content: buf }); committedFileOps.push(abs);
  }
  // Fold in Godot sidecars (`<file>.uid`, `<file>.import`) for every resource we're
  // committing. The editor writes these next to the file — the agent's edit tools
  // never touch them, so they're absent from s.edits/s.fileOps and would otherwise
  // be left behind, breaking the import. They're recomputed from disk each time (not
  // tracked in s.edits/s.fileOps), so there's nothing to forget after a commit.
  // Iterate a snapshot of entries so the companions we append don't recurse.
  const present = new Set(entries.map((e) => e.path));
  const anyClaimed = pathsClaimedByOthers(s, { edits: true, fileOps: true });
  for (const e of [...entries]) {
    for (const comp of companionPaths(e.path)) {
      if (present.has(comp)) continue;
      const compAbs = path.join(repoPath, comp.split('/').join(path.sep));
      // Never sweep in a sidecar another live session is editing/creating.
      if (anyClaimed.has(compAbs)) continue;
      let buf = null;
      try { buf = fs.readFileSync(compAbs); } catch { /* missing on disk */ }
      if (e.delete) {
        // The resource is being deleted; drop its committed sidecar if the editor
        // removed it from disk too (a sidecar that survives at HEAD is orphaned).
        if (buf == null && (await g(['cat-file', '-e', `HEAD:${comp}`])).ok) {
          entries.push({ path: comp, delete: true }); present.add(comp);
        }
        continue;
      }
      if (buf == null) continue; // no sidecar on disk to add
      // Skip an unchanged sidecar (current bytes already match HEAD) so it doesn't
      // inflate the commit with a diff-less blob — same blob-hash check as binary adds.
      const headSha = await g(['rev-parse', '-q', '--verify', `HEAD:${comp}`]);
      if (headSha.ok) {
        const curSha = await g(['hash-object', '--path', comp, '--stdin'], { input: buf });
        if (curSha.ok && curSha.stdout.trim() === headSha.stdout.trim()) continue;
      }
      entries.push({ path: comp, content: buf }); present.add(comp);
    }
  }
  return { entries, committedAbs, committedFileOps, emptyAbs, emptyFileOps };
}

// A worktree session's changes need no attribution at all: nothing else writes to
// its checkout, so "what did this session do" is exactly "what is in this tree
// that isn't in the base branch" — committed work plus whatever is still
// uncommitted. That's cheaper than the hook-derived entry replay AND strictly more
// accurate (it can't miss a tool we don't track), which is why worktree sessions
// switch their filesystem tracking off entirely.
// `settled` says there is nothing left to merge. It is only ever true when git
// confirmed it, so a failed call can't pass for "all merged".
async function worktreeDiff(s, withPatch) {
  const empty = { patch: '', additions: 0, deletions: 0, files: 0 };
  // Archiving deleted the folder: all the work is on the branch, read from the project.
  const folderGone = s.worktreeState === 'removed';
  const g = boundGit(folderGone ? s.repo : s.worktree);
  const tip = folderGone ? s.branch : 'HEAD';
  const range = (base) => (folderGone ? [base, tip] : [base]);
  const mb = await g(['merge-base', s.baseBranch || 'HEAD', tip]);
  const base = mb.ok ? mb.stdout.trim() : '';
  if (!base) return empty;
  // Intent-to-add, so files the session created but never committed show up in the
  // diff instead of being invisible untracked entries. It records paths only, no
  // content, and this index belongs to the session's own worktree — a merge in the
  // same tree stages everything fully anyway, so the two can't disagree.
  if (!folderGone) await g(['add', '-A', '-N']);
  const stat = await g(['diff', '--numstat', ...range(base)]);
  const totals = sumNumstat(stat.ok ? stat.stdout : '');
  if (!withPatch) {
    const settled = stat.ok && (totals.files === 0 || await worktreeLanded(s, g, tip));
    return { patch: '', ...totals, settled };
  }
  const patch = await g(['diff', ...range(base)]);
  return { patch: patch.ok ? patch.stdout : '', ...totals };
}

// Merging targets the branch the project has checked out, which may not be the one
// the session was cut from. After such a merge the diff against the fork point is
// still non-empty, so ask whether the project's HEAD already contains the work.
async function worktreeLanded(s, g, tip) {
  if (tip === 'HEAD' && !(await g(['diff', '--quiet', 'HEAD'])).ok) return false;
  const projectHead = await git(['rev-parse', '-q', '--verify', 'HEAD'], { cwd: s.repo });
  if (!projectHead.ok) return false;
  return (await g(['merge-base', '--is-ancestor', tip, projectHead.stdout.trim()])).ok;
}

// Render this session's combined changes (its entries vs HEAD) without touching
// the real index or working tree: seed a throwaway index from HEAD, write each
// entry's blob into it, then `git diff --cached` that index against HEAD. The
// numstat backs the Diff button's +added/-removed badge; the full patch (only
// fetched when `withPatch`) feeds the diff dialog. An empty entry set is "no
// change", so the button disables.
async function sessionDiff(s, repoPath, withPatch) {
  // No folder open (fresh launch before a project is picked): there is no repo to
  // diff against, so report "no change" instead of letting path.relative(null) throw.
  if (!repoPath) return { patch: '', additions: 0, deletions: 0, files: 0 };
  if (s && s.worktree && (s.worktreeState === 'ready' || s.worktreeState === 'removed')) return worktreeDiff(s, withPatch);
  const { entries } = await sessionEntries(s, repoPath);
  return entriesToDiff(entries, withPatch, repoPath);
}

// Diff a precomputed entry set against HEAD via a throwaway index — the body of
// sessionDiff, split out so commit-session can render the patch for the SAME
// frozen entries it is about to commit (for the message prompt) without rebuilding
// them off the live, still-changing working tree.
async function entriesToDiff(entries, withPatch, cwd) {
  const g = boundGit(cwd);
  const empty = { patch: '', additions: 0, deletions: 0, files: 0 };
  if (!entries.length) return empty;
  const idxFile = path.join(os.tmpdir(), `ide-sess-diff-${crypto.randomUUID()}`);
  const env = { ...process.env, GIT_INDEX_FILE: idxFile };
  try {
    const head = await g(['rev-parse', '-q', '--verify', 'HEAD']);
    const headSha = head.stdout.trim();
    const seed = headSha ? await g(['read-tree', headSha], { env }) : await g(['read-tree', '--empty'], { env });
    if (!seed.ok) return empty;
    const modeOf = await entryModes(entries, headSha, g, cwd);
    for (const e of entries) {
      if (e.delete) { await g(['update-index', '--force-remove', e.path], { env }); continue; }
      const hash = await g(['hash-object', '-w', '--stdin', '--path', e.path], { input: e.content });
      if (!hash.ok) continue;
      await g(['update-index', '--add', '--cacheinfo', `${modeOf(e.path)},${hash.stdout.trim()},${e.path}`], { env });
    }
    // --cached diffs the (throwaway) index against HEAD; with no HEAD it diffs the
    // empty tree, so a brand-new repo's first changes still show.
    const stat = await g(['diff', '--cached', '--numstat'], { env });
    const totals = sumNumstat(stat.ok ? stat.stdout : '');
    if (!withPatch) return { patch: '', ...totals };
    const patch = await g(['diff', '--cached'], { env });
    return { patch: patch.ok ? patch.stdout : '', ...totals };
  } finally {
    try { fs.unlinkSync(idxFile); } catch {}
  }
}

// Light pull for the Diff button's badge (counts only). The renderer refreshes it
// off each session-meta (so a background session's badge tracks its edits) and on
// restore/select. Requests arrive in bursts (startup, a tab switch, a git refresh
// fanning out to every visible session) and each one spawns several git processes,
// so they run through a limiter instead of all at once.
const limitDiffStat = createLimiter(3);
bridge.handle('session-diff-stat', guard('reading a session diff', async (_e, id) => {
  const s = sessions.get(id);
  if (!s) return { additions: 0, deletions: 0, files: 0 };
  return limitDiffStat(async () => {
    const r = await sessionDiff(s, sessionCwd(s), false);
    // baseRow() reads this: a worktree session has no edits map to derive a badge
    // from, so the last computed stat is what a freshly built row shows.
    if (s.worktree) s.wtStat = { added: r.additions, removed: r.deletions, files: r.files };
    return r;
  });
}, { additions: 0, deletions: 0, files: 0 }));

// Full patch for the Diff dialog (rendered over the terminal, terminal kept alive).
bridge.handle('session-diff', guard('reading a session diff', async (_e, id) => {
  const s = sessions.get(id);
  if (!s) return { ok: false, patch: '', additions: 0, deletions: 0, files: 0 };
  return { ok: true, ...(await sessionDiff(s, sessionCwd(s), true)) };
}, { ok: false, patch: '', additions: 0, deletions: 0, files: 0 }));

// Author a commit message from this session's OWN diff (the same patch the Diff
// dialog shows), via the commit model — so the message describes the actual code change, not
// the session's first conversational prompt. Bounded by COMMIT_MSG_TIMEOUT_MS;
// on timeout/failure/empty-diff we fall back to the session title.
async function sessionCommitMessage(s, id, patch) {
  if (patch && patch.trim()) {
    const out = await Promise.race([
      runCommitModel(commitMessagePrompt(patch)),
      new Promise((resolve) => setTimeout(() => resolve(null), COMMIT_MSG_TIMEOUT_MS)),
    ]);
    const cleaned = cleanCommitMessage(out);
    if (cleaned) return cleaned;
  }
  return fallbackCommitMessage({ name: s.name, firstPrompt: s.firstPrompt, id });
}

// Commit ONLY the hunks this session edited. For each touched file we replay the
// session's own edits onto the committed (HEAD) version and commit that — so
// another session's edits to the same file are left uncommitted in the working
// tree. If an edit can't be replayed cleanly (the other session moved that text,
// or an opaque op), we fall back to the whole current file for that path.
//
// The message is generated from this session's diff by the commit model, which can take a
// few seconds. We SNAPSHOT and clear the session's tracking up front, before that
// await, so a session that keeps running during generation accumulates its new
// edits as a SEPARATE batch — they are never folded into this commit. If the
// commit then fails we restore the snapshot so the work isn't silently dropped.
// Serialized against every other repo write (repoWrite): two sessions' commit
// buttons clicked seconds apart would otherwise both build a commit on the SAME
// HEAD and the second would overwrite the first. Everything — reading the
// entries, freezing the tracking, authoring the message, committing — happens
// inside the lock, so a queued commit sees the previous one's HEAD and replays
// its own edits onto the file version that commit produced. Queuing (rather than
// rejecting) keeps the button's behavior: click it and the commit happens.
bridge.handle('commit-session', guard('committing a session', (_e, id) => repoWrite(async () => {
  const s = sessions.get(id);
  if (!s) return { ok: false, stderr: 'Session is gone' };
  const repoPath = sessionCwd(s);
  if (!repoPath) return { ok: false, stderr: 'No folder open' };
  const { entries, committedAbs, committedFileOps, emptyAbs, emptyFileOps } = await sessionEntries(s, repoPath);
  // Empty patches are phantom changes — forget them unconditionally (regardless of
  // whether a real commit follows) so the tracked-file count stops counting them.
  let pruned = false;
  for (const abs of emptyAbs) if (s.edits.delete(abs)) pruned = true;
  for (const abs of emptyFileOps) if (s.fileOps.delete(abs)) pruned = true;
  if (!entries.length) {
    if (pruned) sendToRenderer('session-meta', { id, firstPrompt: s.firstPrompt || '', files: trackedFiles(s) });
    return { ok: false, stderr: 'This session changed no files yet' };
  }

  // Freeze the committed paths' tracking NOW (at click), so edits the session
  // makes while the message generates land in a fresh batch, not this commit.
  // `entries` already holds the frozen blob content, so the commit itself is
  // unaffected by later working-tree changes regardless; clearing here is what
  // keeps the NEXT commit (and the bar's file count) correctly scoped.
  const editSnap = committedAbs.map((abs) => ({ abs, ops: s.edits.get(abs) }));
  const fileOpSnap = committedFileOps.map((abs) => ({ abs, kind: s.fileOps.get(abs) }));
  for (const abs of committedAbs) s.edits.delete(abs);
  for (const abs of committedFileOps) s.fileOps.delete(abs);
  persistSession(id);
  sendToRenderer('session-meta', { id, firstPrompt: s.firstPrompt || '', files: trackedFiles(s) });

  const { patch } = await entriesToDiff(entries, true, repoPath);
  const msg = await sessionCommitMessage(s, id, patch);
  const ct = await commitBlobs(entries, msg, repoPath);
  if (ct.ok) {
    setSessionState(id, 'pushed'); // mirror the renderer's purple dot, and persist it
    persistSession(id);
    sendToRenderer('session-meta', { id, firstPrompt: s.firstPrompt || '', files: trackedFiles(s) });
  } else {
    // The commit failed after we cleared tracking — restore the snapshot (newer
    // edits, if any arrived during generation, stay ahead of the restored ops) so
    // the user can retry. The working-tree changes were never touched.
    for (const { abs, ops } of editSnap) s.edits.set(abs, [...ops, ...(s.edits.get(abs) || [])]);
    for (const { abs, kind } of fileOpSnap) if (!s.fileOps.has(abs)) s.fileOps.set(abs, kind);
    persistSession(id);
    sendToRenderer('session-meta', { id, firstPrompt: s.firstPrompt || '', files: trackedFiles(s) });
  }
  return ct;
}), (err) => ({ ok: false, stderr: err && err.message ? err.message : String(err) })));

// Whether `working` is exactly HEAD plus these ops, ignoring line endings (a checkout
// may have converted them).
function holdsOnly(working, headText, ops) {
  const lf = (text) => text.replace(/\r\n/g, '\n');
  const { content, clean } = replayEdits(lf(headText), ops);
  return clean && lf(content) === lf(working);
}

// Revert ONLY this session's working-tree changes by de-applying its own edits,
// so another session's edits to the same file survive. Per touched file, in order:
//   1. back its ops out of the current working contents (inverseEdits);
//   2. if that can't be inverted (a full Write, opaque, or moved text) but other
//      sessions also edited the file, rebuild it as HEAD + their ops — the state
//      it would be in had we never touched it (contentWithoutSession);
//   3. if nothing else claims the path, hard reset to HEAD;
//   4. otherwise skip it — clobbering another agent's work is worse than leaving ours.
// When step 1 failed only because the session's text occurs more than once, a reset
// must not take edits the session never made with it: the file is skipped unless
// HEAD + this session's ops is all it holds.
// Reverted files are forgotten so a later commit/revert won't double-apply them.
// Same lock as the commit path: revert rewrites working files and runs `git
// checkout`, so running it while another session's commit is reading those same
// files (to build its blobs) would commit a half-reverted file.
bridge.handle('revert-session', guard('reverting a session', (_e, id) => repoWrite(async () => {
  const s = sessions.get(id);
  if (!s) return { ok: false, stderr: 'Session is gone' };
  const repoPath = sessionCwd(s);
  const g = boundGit(repoPath);
  if (!repoPath) return { ok: false, stderr: 'No folder open' };
  const sharedWithOther = (abs) => [...sessions].some(([sid, o]) => sid !== id && (o.edits.has(abs) || o.fileOps.has(abs)));
  const claimedByOtherFileOp = (abs) => [...sessions].some(([sid, o]) => sid !== id && o.fileOps.has(abs));
  // Other live sessions' ops for a path, oldest session first, so replaying them
  // onto HEAD reproduces the order they were actually written in.
  const otherEditsFor = (abs) => [...sessions]
    // `has` first: an archived session keeps its ops on disk, and only the ones
    // that actually touched `abs` are worth reading back.
    .filter(([sid, o]) => sid !== id && o.edits.has(abs) && o.edits.get(abs).length)
    .sort((a, b) => (a[1]._seq || 0) - (b[1]._seq || 0))
    .map(([, o]) => o.edits.get(abs));
  // Rebuild `abs` without this session's contribution, keeping the other
  // sessions' edits. Returns true when the file was rewritten (or removed
  // because nothing is left of it), false when it can't be done cleanly.
  const rebuildFromOthers = async (abs, rel) => {
    if (claimedByOtherFileOp(abs)) return false; // a path-level claim we can't replay through
    const others = otherEditsFor(abs);
    if (!others.length) return false;
    const head = await g(['show', `HEAD:${rel}`]);
    if (head.ok && head.stdout.includes('\uFFFD')) return false; // not UTF-8: writing it back would mangle it
    const rebuilt = contentWithoutSession(head.ok ? head.stdout : '', others);
    if (rebuilt == null) return false;
    if (!head.ok && rebuilt === '') { try { fs.unlinkSync(abs); } catch {} } // nothing but our own work created it
    else fs.writeFileSync(abs, rebuilt);
    return true;
  };
  const reverted = [], skipped = [];
  for (const [abs, ops] of s.edits) {
    const rel = path.relative(repoPath, abs).split(path.sep).join('/');
    if (!rel || rel.startsWith('..')) continue; // outside the repo
    let working = null; // stays null for a file that is not UTF-8, which text ops can't edit
    try { working = utf8Text(fs.readFileSync(abs)); } catch { /* deleted */ }
    const inv = working == null ? { clean: false } : inverseEdits(working, ops);
    if (inv.clean) { fs.writeFileSync(abs, inv.content); reverted.push(abs); continue; }
    if (await rebuildFromOthers(abs, rel)) { reverted.push(abs); continue; }
    if (sharedWithOther(abs)) { skipped.push(rel); continue; }
    const head = await g(['show', `HEAD:${rel}`]);
    if (inv.ambiguous && !holdsOnly(working, head.ok ? head.stdout : '', ops)) { skipped.push(rel); continue; }
    if (head.ok) {
      // Let git write the committed version: byte-exact, with the tree's own line endings.
      const restored = await g(['--literal-pathspecs', 'restore', '--source=HEAD', '--worktree', '--', rel]);
      if (!restored.ok) { skipped.push(rel); continue; }
    } else { try { fs.unlinkSync(abs); } catch {} } // file was new this session
    reverted.push(abs);
  }
  for (const abs of reverted) s.edits.delete(abs); // forget only what we backed out; skips stay tracked
  // Undo path-level changes (binary creates, renames/moves, deletes). `git
  // checkout HEAD -- <rel>` restores the committed bytes (binary-safe), and an
  // 'add' with no HEAD version was new this session, so it's unlinked. A path
  // another session also touched is skipped — clobbering its work is worse.
  const revertedOps = [];
  for (const [abs, kind] of s.fileOps) {
    const rel = path.relative(repoPath, abs).split(path.sep).join('/');
    if (!rel || rel.startsWith('..')) continue; // outside the repo
    // Another session edited the same path: `git checkout HEAD` would wipe its
    // edits, so rebuild HEAD + its ops instead; only skip if that can't be done.
    if (sharedWithOther(abs)) {
      if (await rebuildFromOthers(abs, rel)) { revertedOps.push(abs); continue; }
      skipped.push(rel);
      continue;
    }
    const inHead = (await g(['cat-file', '-e', `HEAD:${rel}`])).ok;
    if (inHead) {
      const r = await g(['--literal-pathspecs', 'checkout', 'HEAD', '--', rel]); // restore the committed file (add modified it, or delete removed it)
      if (!r.ok) { skipped.push(rel); continue; }
    } else if (kind === 'add') {
      try { fs.unlinkSync(abs); } catch {} // file was new this session
    }
    revertedOps.push(abs);
  }
  for (const abs of revertedOps) s.fileOps.delete(abs);
  if (reverted.length || revertedOps.length) persistSession(id); // the forgotten edits must reach disk
  sendToRenderer('session-meta', { id, firstPrompt: s.firstPrompt || '', files: trackedFiles(s) });
  if (!reverted.length && !revertedOps.length && !skipped.length) return { ok: false, stderr: 'This session changed no files' };
  return { ok: true, reverted: reverted.length + revertedOps.length, skipped };
}), (err) => ({ ok: false, stderr: err && err.message ? err.message : String(err) })));

// Exported for session-merge.js, so a worktree merge authors its commit message
// through the same model + timeout + fallback policy as an ordinary commit.
module.exports = { sessionCommitMessage, sessionEntries, boundGit };
