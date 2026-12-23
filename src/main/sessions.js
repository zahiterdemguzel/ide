const bridge = require('./remote-bridge');
const pty = require('@homebridge/node-pty-prebuilt-multiarch');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const execFileAsync = require('util').promisify(require('child_process').execFile);
const { sendToRenderer } = require('./window');
const { getRepoPath, getMainRepoPath, setActiveWorktree, onRepoChange } = require('./repo');
const { resolveClaude, ensureFolderTrusted, runHaiku, claudeAvailable, readOauthCredsAsync } = require('./claude');
const { installGuide } = require('./claude-install');
const { cleanEnv } = require('./proc-env');
const { terminalEnv, PTY_TERM_NAME } = require('./terminal-env');
const { modelEnv } = require('./agent-models');
const accounts = require('./accounts');
const { planAccountMove, shouldMoveAfterState, isApiKeyAccount } = require('./accounts-lib');
const { ensureAccountProxy } = require('./account-proxy');
const { canRouteThroughProxy, canMeterThroughProxy, proxyRouteEnv } = require('./account-proxy-lib');
const { isOllamaId, ollamaName } = require('./ollama-models-lib');
const { evrenSpawnEnv, deepseekSpawnEnv, chatgptSpawnEnv, chatgptModelArgs, chatgptFamilyName, isGptViaClaudeCode, gptModelIdForRoute, agyProxyEnv, accountProviderForFamily } = require('./provider-accounts-lib');
const { agySpawnAccountEnv, activeCodexUsage, activeAgyUsage, hasActiveEntry } = require('./provider-accounts');
const { readStore } = require('./settings-store');
const { modelFamily, canSwitchModel, codexSpawnArgs, resolveContextTokens } = require('./agent-providers');
const { agySpawnArgs, agySpawnEnv, agyModelWithEffort, agySlashCommand } = require('./agy-lib');
const { resolveAgy, agyAvailable, ensureAgyHooks } = require('./agy');
const { latestCodexModel } = require('./codex-latest');
const { resolveCodex, codexAvailable, codexLoggedIn } = require('./codex');
const { installGuide: codexInstallGuide } = require('./codex-install');
const { draftSafeSlashCommand } = require('./slash-command');
const { cleanEffort, effortArgs, codexEffortValue, codexEffortKeys, defaultEffortFor } = require('./agent-effort');
const { feedSessionCommand } = require('./session-cmd-parse');
const { editOp, diffStat } = require('./edit-ops');
const { LIMITS, hashContent, looksBinary, deriveOp } = require('./fs-content');
const { parseStatusZ, bulkDirs, isUnderBulkDir, isUnderIgnored, tracksFs, editedFilePath, pendingEditChange, changedPaths, serialFsPlan, turnFsPlan, newlyStagedPaths, statusCode, isInsideRepo, otherClaim, existingFileAction, TEXT_EDIT_TOOLS, TURN_END_EVENTS } = require('./fs-track');
const { watchRepo, stopAll } = require('./fs-watch');
const { settleTarget, sameTree } = require('./fs-watch-lib');
const { git } = require('./git');
const { sharedDataDir } = require('./instance');
const { serializeSession, deserializeSession, isSessionPersistable, sessionBytes, enforceLimit, persistedState, isStaleTempFile } = require('./session-persist');
const { extractAgyFirstPrompt } = require('./transcript-lib');
const { DiskBackedMap, isUnloaded } = require('./disk-backed-map');
const { isUsageLimitStop } = require('./hook-events');
const push = require('./push');
const { querySessions, idleSessionIds, archivedSessionIds, interruptedSessionIds } = require('./session-query-lib');
const { fileStamp, planFileChange, idsToWriteOnQuit } = require('./session-sync-lib');
const { getProjectSettings } = require('./project-settings');
const { createWorktree, cancelCreate, emitProgress, worktreeStatus, removeWorktree, renameSessionBranch, snapshotWorktree, restoreWorktree } = require('./worktrees');
const { cleanupMode, holdsWork } = require('./worktrees-lib');
const { createCoalescer, createLimiter } = require('./concurrency');
const { createPtyBatcher } = require('./pty-batch');
const { processListCommand, parseProcessList, hasBackgroundWork } = require('./background-work-lib');
// Runtime-only seam: hooksSettings()/getHookPort() are called when spawning a
// session (runtime), long after both modules have loaded — safe circular require.
const hookServer = require('./hook-server');
const statusline = require('./statusline');
// The chat view of a session (what a phone renders instead of a terminal): the
// transcript stream and the question the TUI is blocked on. It reads what we hand it
// and never reaches back in here.
const chat = require('./chat');
const keepAwake = require('./keep-awake');
const { keystrokes, dismissSteps } = require('./ask-lib');

// id -> { pty, edits: Map<absPath, op[]>, fileOps: Map<absPath, 'add'|'delete'>,
//         preStatus, turnStatus, fsInFlight, pendingEdits, firstPrompt, name, archived, suspended }
// `pty` is null while a session is suspended (archived in the UI, or freshly
// restored from disk after a restart): the Claude process is killed/absent to free
// resources, but the entry — and all its tracked-file state — is kept so resuming
// under the same id continues tracking seamlessly. `archived` is the UI tab the
// session lives in; `suspended` is whether the PTY is currently down (always true
// for a restored session until the user resumes it).
const sessions = new Map();

// Persisted across restarts in the shared data dir (not the disposable per-instance
// profile), so sessions survive closing the app — both active and archived ones.
// Each session is its own file under sessionsDir (`<id>.json`) so a single session's
// change only rewrites that one file (a fast, incremental save) and the whole set is
// never serialized at once. The legacy single-file store (`sessions.json`) is
// migrated into per-session files on first load, then deleted.
const sessionsDir = path.join(sharedDataDir, 'sessions');
const legacySessionsFile = path.join(sharedDataDir, 'sessions.json');

// Monotonic creation order, persisted per session as `_seq`. The Map's own insertion
// order is the live source of truth (oldest-first), but per-file storage loses it on
// restart, so `_seq` restores the same order on load (and drives oldest-first
// eviction). New sessions take the next value; on load it's bumped past the max seen.
let seqCounter = 0;

function sessionFilePath(id) {
  return path.join(sessionsDir, encodeURIComponent(id) + '.json');
}

function ensureSessionsDir() {
  fs.mkdirSync(sessionsDir, { recursive: true });
}

// Write a session file atomically: a full write to a sibling temp file followed by a
// rename (atomic on the same filesystem). A plain writeFileSync can leave an empty or
// truncated file if the app is killed or crashes mid-write (e.g. during quit), which
// then fails to parse on the next launch. The rename guarantees a reader only ever
// sees the old complete file or the new complete one, never a half-written one.
function writeSessionFileAtomic(filePath, data) {
  const tmp = filePath + '.tmp';
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, filePath);
  } catch (err) {
    // A failed write (e.g. ENOSPC) can leave a partial temp file that keeps eating disk.
    try { fs.unlinkSync(tmp); } catch { /* nothing to clean up */ }
    throw err;
  }
}

// The rename is synchronous on purpose: `stillWanted()` and the rename must happen
// in one tick, or a delete (or a quit-time sync write) that runs in between would
// be undone by this older write landing after it. Returns false when it was dropped.
let tmpWriteSeq = 0;
async function writeSessionFileAtomicAsync(filePath, data, stillWanted = () => true) {
  const tmp = `${filePath}.${process.pid}.${++tmpWriteSeq}.tmp`;
  try {
    await fs.promises.writeFile(tmp, data);
    if (!stillWanted()) {
      fs.unlinkSync(tmp);
      return false;
    }
    fs.renameSync(tmp, filePath);
    return true;
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* nothing to clean up */ }
    throw err;
  }
}

// Bumped whenever a session's file is deleted or rewritten synchronously. An async
// write captures the value when it starts and lands only if it hasn't moved, so a
// session deleted (or flushed on quit) mid-write is never resurrected or rolled back.
const fileGenerations = new Map(); // id -> counter
const fileGeneration = (id) => fileGenerations.get(id) || 0;
function bumpFileGeneration(id) { fileGenerations.set(id, fileGeneration(id) + 1); }

// Per-session async write queue so concurrent runtime saves for the same session
// execute in order and never clobber each other's temp file or final rename.
const writeQueues = new Map(); // id -> Promise
function enqueueSessionWrite(id, fn) {
  const prev = writeQueues.get(id) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const tracked = next.finally(() => {
    if (writeQueues.get(id) === tracked) writeQueues.delete(id);
  });
  writeQueues.set(id, tracked);
  return tracked;
}

// Delete one session's file (on kill or eviction). A missing file is fine — the
// session may never have been written yet.
function removeSessionFile(id) {
  bumpFileGeneration(id);
  syncedStamps.delete(id);
  persistedBytes.delete(id);
  try { fs.unlinkSync(sessionFilePath(id)); }
  catch (err) { if (err.code !== 'ENOENT') reportSessionError('removing a saved session', err); }
}

// The version of each session file this instance last wrote or read (see
// session-sync-lib). Other instances share the directory, so a file event whose
// stamp differs from this one is a change made elsewhere.
const syncedStamps = new Map();

// Size of each session's file as last written or read, so the eviction budget
// check doesn't re-serialize every session on every save.
const persistedBytes = new Map();

function currentFileStamp(id) {
  try { return fileStamp(fs.statSync(sessionFilePath(id))); } catch { return null; }
}

async function currentFileStampAsync(id) {
  try { return fileStamp(await fs.promises.stat(sessionFilePath(id))); } catch { return null; }
}

function writeSessionFile(id, s) {
  if (s._seq === undefined) s._seq = seqCounter++;
  const data = JSON.stringify({ ...serializeSession(id, s), _seq: s._seq });
  bumpFileGeneration(id);
  writeSessionFileAtomic(sessionFilePath(id), data);
  persistedBytes.set(id, Buffer.byteLength(data));
  syncedStamps.set(id, currentFileStamp(id));
}

// Returns false when the write was dropped because the session was deleted or
// written synchronously while this one was in flight.
async function writeSessionFileAsync(id, s) {
  if (s._seq === undefined) s._seq = seqCounter++;
  const data = JSON.stringify({ ...serializeSession(id, s), _seq: s._seq });
  const generation = fileGeneration(id);
  const stillWanted = () => fileGeneration(id) === generation && sessions.get(id) === s;
  await fs.promises.mkdir(sessionsDir, { recursive: true });
  if (!await writeSessionFileAtomicAsync(sessionFilePath(id), data, stillWanted)) return false;
  persistedBytes.set(id, Buffer.byteLength(data));
  syncedStamps.set(id, await currentFileStampAsync(id));
  return true;
}

// A session with no Claude process here (archived, or restored and not yet resumed)
// doesn't need its text-edit ops in memory — they are the heavy part of the record
// and were just written to its file. Swap them for a disk-backed map that keeps the
// paths (so the tracked-file list and ownership checks stay free) and reads the ops
// back only if the session is committed, reverted or resumed. Read-only inspections
// (e.g. viewing an archived session's diff) automatically re-offload after 5s idle.
const OFFLOAD_IDLE_MS = 5000;
function offloadEdits(id, s) {
  if (!s || isLiveHere(s) || isUnloaded(s.edits) || !s.edits.size) return;
  sessionDiffStat(s);
  s.edits = new DiskBackedMap(s.edits.keys(), () => readStoredEdits(id), undefined, { idleUnloadMs: OFFLOAD_IDLE_MS });
}

// Append through set(), never `get(path).push(op)`: an offloaded DiskBackedMap only
// knows it was modified (and must not idle-unload back to the older file) when a
// write goes through set().
// Monotonic across all sessions; each recorded text op stamps its path with the
// next value (runtime-only `s.editStamps`), so a filesystem window can tell
// whether another session edited a path while the window was open.
let editClock = 0;

function appendEditOp(s, filePath, op) {
  const ops = s.edits.get(filePath) || [];
  ops.push(op);
  s.edits.set(filePath, ops);
  if (!s.editStamps) s.editStamps = new Map();
  s.editStamps.set(filePath, ++editClock);
}

function readStoredEdits(id) {
  const obj = readSessionSnapshot(id);
  return new Map(obj && Array.isArray(obj.edits) ? obj.edits : []);
}

// One-time migration of the old single-file store into per-session files, so an
// existing install keeps its sessions. Each entry becomes its own file (carrying a
// fresh `_seq` to preserve the array order); the legacy file is then removed.
function migrateLegacyStore() {
  let raw;
  try { raw = fs.readFileSync(legacySessionsFile, 'utf8'); }
  catch (err) { if (err.code !== 'ENOENT') reportSessionError('reading saved sessions', err); return; }
  let list;
  try { list = JSON.parse(raw); }
  catch (err) { reportSessionError('reading saved sessions', err); return; }
  if (Array.isArray(list)) {
    ensureSessionsDir();
    let seq = 0;
    for (const obj of list) {
      if (!obj || typeof obj.id !== 'string') continue;
      try { writeSessionFileAtomic(sessionFilePath(obj.id), JSON.stringify({ ...obj, _seq: seq++ })); }
      catch (err) { reportSessionError('saving a session', err); }
    }
  }
  try { fs.unlinkSync(legacySessionsFile); } catch { /* best-effort cleanup */ }
}

// A session failing to save/load/commit/etc. must never crash the IDE; instead it
// surfaces as a warning dialog in the renderer (red error text, OK + Copy). Errors
// raised before the renderer exists (e.g. a corrupt sessions.json read at startup)
// are queued and flushed once the renderer asks for the session list.
const pendingSessionErrors = [];
function reportSessionError(context, err) {
  const message = err && err.stack ? err.stack : String(err);
  console.error('[session error]', context, message);
  if (!sendToRenderer('session-error', { context, message })) pendingSessionErrors.push({ context, message });
}
function flushSessionErrors() {
  while (pendingSessionErrors.length) {
    if (!sendToRenderer('session-error', pendingSessionErrors[0])) break;
    pendingSessionErrors.shift();
  }
}

// Wrap a session IPC handler so any throw becomes a reported warning + a safe
// return value, instead of a rejected invoke (an unhandled rejection in the
// renderer) or — for fire-and-forget `.on` handlers — an uncaught main-process
// exception. `fallback` is what the renderer gets back on failure.
function guard(context, fn, fallback) {
  return async (...args) => {
    try { return await fn(...args); }
    catch (err) { reportSessionError(context, err); return typeof fallback === 'function' ? fallback(err) : fallback; }
  };
}
function guardOn(context, fn) {
  return (...args) => { try { fn(...args); } catch (err) { reportSessionError(context, err); } };
}

// Repopulate `sessions` from disk on load (oldest-first order restored from `_seq`),
// so the renderer can rebuild its list on startup. Restored entries have no PTY; they
// resume under the same id on demand. A missing directory is normal (first run); a
// file that can't be read/parsed is surfaced so corrupt session state is visible
// rather than silently dropped, and one bad file never aborts the rest.
const unreadAtLoad = []; // ids whose file couldn't be read at startup; retried once
function loadPersistedSessions() {
  migrateLegacyStore();
  let files;
  try { files = fs.readdirSync(sessionsDir); }
  catch (err) { if (err.code !== 'ENOENT') reportSessionError('reading saved sessions', err); return; }
  const snapshots = [];
  for (const file of files) {
    // Leftover temp files from an interrupted atomic write are stale, not sessions.
    if (file.endsWith('.tmp')) {
      const tmp = path.join(sessionsDir, file);
      try { if (isStaleTempFile(file, fs.statSync(tmp).mtimeMs)) fs.unlinkSync(tmp); } catch { /* best-effort */ }
      continue;
    }
    if (!file.endsWith('.json')) continue;
    const filePath = path.join(sessionsDir, file);
    // A read error (antivirus or another instance holding the file) says nothing about
    // the session in it, so leave the file alone and try again shortly.
    let stat, text;
    try { stat = fs.statSync(filePath); text = fs.readFileSync(filePath, 'utf8'); }
    catch (err) {
      if (err.code === 'ENOENT') continue; // deleted by another instance meanwhile
      console.error('[session file unreadable, will retry]', file, err);
      unreadAtLoad.push(decodeURIComponent(file.slice(0, -5)));
      continue;
    }
    // A file that can't be parsed (e.g. empty/truncated by a crash mid-write) is set
    // aside under another name: reported once rather than on every launch, but never
    // deleted, since part of it may be recoverable by hand.
    let obj;
    try { obj = JSON.parse(text); }
    catch (err) {
      reportSessionError('reading saved sessions', err);
      try { fs.renameSync(filePath, filePath + '.corrupt'); } catch { /* best-effort */ }
      continue;
    }
    if (!obj || typeof obj.id !== 'string') continue;
    syncedStamps.set(obj.id, fileStamp(stat));
    persistedBytes.set(obj.id, stat.size);
    snapshots.push(obj);
  }
  snapshots.sort((a, b) => (a._seq || 0) - (b._seq || 0));
  for (const obj of snapshots) {
    try {
      const entry = deserializeSession(obj);
      // An empty husk (created but never prompted, no tracked work) has no transcript
      // to resume — it only ever produces the "No conversation found" error. Drop it
      // and delete its stale file so it can't resurrect on every launch.
      if (!isSessionPersistable(entry)) { removeSessionFile(obj.id); continue; }
      // A worktree the user (or a cleanup script) deleted between runs: the record
      // still names it, but there is nothing there. Mark it rather than resuming
      // into a directory that no longer exists — the row disables Merge and says so.
      // ('removed' is different: archiving deleted the folder, and restoring rebuilds it.)
      if (entry.worktree && entry.worktreeState !== 'removed' && !fs.existsSync(path.join(entry.worktree, '.git'))) entry.worktreeState = 'missing';
      entry._seq = obj._seq || 0;
      sessions.set(obj.id, entry);
      // Restored sessions have no process yet; their ops were just parsed from this
      // very file, so drop them back to disk until something needs them.
      offloadEdits(obj.id, entry);
      // No hook has fired for a restored session, so this is the only way its chat
      // knows where its transcript is — and an archived session's conversation is
      // readable without resuming it.
      chat.noteTranscript(obj.id, entry.transcript);
      seqCounter = Math.max(seqCounter, entry._seq + 1);
    } catch (err) { reportSessionError('restoring a saved session', err); }
  }
}
loadPersistedSessions();
pruneIgnoredFileOps();

// Sessions saved before their repo ignored its generated output (a Unity project
// that got its .gitignore after Library/ was attributed) still list every one of
// those paths. Drop the ones git now ignores, so the record shrinks back and the
// session's commit can't pick them up. One `ls-files` per repo: `--directory`
// collapses an ignored folder to a single entry.
async function pruneIgnoredFileOps() {
  const byRepo = new Map();
  for (const [id, s] of sessions) {
    const repo = sessionCwd(s);
    if (!repo || !s.fileOps || !s.fileOps.size) continue;
    if (!byRepo.has(repo)) byRepo.set(repo, []);
    byRepo.get(repo).push(id);
  }
  for (const [repo, ids] of byRepo) {
    const r = await git(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], { cwd: repo });
    if (!r.ok) continue;
    const ignored = new Set(r.stdout.split('\0').filter(Boolean));
    if (!ignored.size) continue;
    for (const id of ids) {
      const s = sessions.get(id);
      if (!s) continue;
      let pruned = 0;
      for (const abs of [...s.fileOps.keys()]) {
        const rel = path.relative(repo, abs).split(path.sep).join('/');
        if (isUnderIgnored(rel, ignored)) { s.fileOps.delete(abs); pruned += 1; }
      }
      if (!pruned) continue;
      persistSession(id);
      sendToRenderer('session-meta', { id, firstPrompt: s.firstPrompt || '', files: trackedFiles(s) });
    }
  }
}

// Drop the oldest evictable sessions whenever the on-disk set would exceed the 100 MB
// budget. A session with a live PTY (one the user is actively running) is never
// evicted. Evicted sessions are removed from memory, disk, and the UI so "old
// sessions get deleted" holds at runtime, not just on disk. Returns the surviving ids.
function measureSessionBytes(id, s) {
  if (persistedBytes.has(id)) return persistedBytes.get(id);
  if (isUnloaded(s.edits)) {
    try {
      const size = fs.statSync(sessionFilePath(id)).size;
      persistedBytes.set(id, size);
      return size;
    } catch { /* fall back to serializing */ }
  }
  return sessionBytes(serializeSession(id, s));
}

function evictOverBudget() {
  const measured = [...sessions].map(([id, s]) => ({
    id,
    bytes: measureSessionBytes(id, s),
    evictable: !s.pty, // never evict a session the user is actively running
  }));
  const { evictedIds } = enforceLimit(measured);
  if (!evictedIds.length) return;
  for (const id of evictedIds) {
    const s = sessions.get(id);
    if (s && s.pty) try { s.pty.kill(); } catch { /* already gone */ }
    releaseRepoWatch(s);
    sessions.delete(id);
    syncKeepAwake();
    // An evicted suspended session has no PTY, so no onExit fires to release its chat
    // state — forget it explicitly or its watcher/messages/path leak permanently.
    chat.forget(id);
    removeSessionFile(id);
  }
  sendToRenderer('session-evicted', { ids: evictedIds });
  broadcastSessions();
}

const AGY_PROMPT_READ_BYTES = 256 * 1024;
function readHeadSync(file, maxBytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.toString('utf8', 0, n);
  } finally {
    fs.closeSync(fd);
  }
}
async function readHead(file, maxBytes) {
  const handle = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await handle.read(buf, 0, maxBytes, 0);
    return buf.toString('utf8', 0, bytesRead);
  } finally {
    await handle.close();
  }
}
function readAgyFirstPromptSync(file) {
  if (!file) return '';
  try { return extractAgyFirstPrompt(readHeadSync(file, AGY_PROMPT_READ_BYTES)); }
  catch { return ''; }
}
async function readAgyFirstPrompt(file) {
  if (!file) return '';
  try { return extractAgyFirstPrompt(await readHead(file, AGY_PROMPT_READ_BYTES)); }
  catch { return ''; }
}
function fillAgyFirstPromptSync(s) {
  if (s && modelFamily(s.model) === 'agy' && !s.firstPrompt && s.transcript) {
    const prompt = readAgyFirstPromptSync(s.transcript);
    if (prompt) s.firstPrompt = prompt;
  }
}
async function fillAgyFirstPromptAsync(s) {
  if (s && modelFamily(s.model) === 'agy' && !s.firstPrompt && s.transcript) {
    const prompt = await readAgyFirstPrompt(s.transcript);
    if (!s.firstPrompt && prompt) s.firstPrompt = prompt;
  }
}

// Write one session to its own file asynchronously (the common runtime case).
// Serialized per session via writeQueues so concurrent saves never race. Evicts
// over-budget sessions after the write. A throw here is surfaced, never fatal.
function persistSession(id) {
  if (persistTimers.has(id)) { clearTimeout(persistTimers.get(id)); persistTimers.delete(id); }
  return enqueueSessionWrite(id, async () => {
    const s = sessions.get(id);
    if (!s) return;
    await fillAgyFirstPromptAsync(s);
    if (sessions.get(id) !== s) return;
    // A session with no conversation and no tracked work isn't worth saving — and
    // resuming it later fails with "No conversation found" (see isSessionPersistable).
    // `new-session` persists on create, so this is the no-op that keeps a never-used
    // session off disk until its first prompt; clear any older file just in case.
    if (!isSessionPersistable(s)) { removeSessionFile(id); return; }
    try {
      if (!await writeSessionFileAsync(id, s)) return;
      if (sessions.get(id) !== s) return;
      offloadEdits(id, s);
      evictOverBudget();
    } catch (err) {
      reportSessionError('saving a session', err);
    }
  });
}

// Flush this instance's sessions to disk (used on quit). Synchronous so it completes
// before the process exits. Only the sessions running here and the debounced/queued
// writes still pending are written: every other change was saved when it happened,
// and rewriting the whole set from this instance's copy would undo what another
// instance did since (see session-sync-lib). Evicts first so an over-budget set
// never writes files it's about to delete. A throw here would otherwise be an
// uncaught exception on quit — surface it.
function persistSessions() {
  try {
    evictOverBudget();
    ensureSessionsDir();
    const entries = [...sessions].map(([id, s]) => ({
      id,
      live: isLiveHere(s),
      pendingWrite: persistTimers.has(id) || writeQueues.has(id),
    }));
    for (const id of idsToWriteOnQuit(entries)) {
      clearTimeout(persistTimers.get(id));
      persistTimers.delete(id);
      const s = sessions.get(id);
      fillAgyFirstPromptSync(s);
      if (!isSessionPersistable(s)) { removeSessionFile(id); continue; }
      writeSessionFile(id, s);
    }
  } catch (err) {
    reportSessionError('saving sessions', err);
  }
}

// Coalesce the high-frequency edit stream (every recorded PostToolUse) into one write
// per session shortly after activity settles. Discrete user actions (archive, resume,
// commit, new session, name) call persistSession() directly for an immediate save.
const persistTimers = new Map();
function schedulePersist(id) {
  if (persistTimers.has(id)) clearTimeout(persistTimers.get(id));
  persistTimers.set(id, setTimeout(() => { persistTimers.delete(id); persistSession(id); }, 1000));
}

// A session whose Claude process runs in this instance (or is being spawned here).
function isLiveHere(s) {
  return !!(s && (s.pty || s.spawning));
}

// ── Following other instances ────────────────────────────────────────────────
// Every running instance shares sessionsDir, so a session archived, created or
// deleted in one window must show up in the others (and on the phone driving
// them) without a restart. Watch the directory and reconcile each changed file
// against this instance's record (rules in session-sync-lib).

function readSessionSnapshot(id) {
  try {
    const obj = JSON.parse(fs.readFileSync(sessionFilePath(id), 'utf8'));
    return obj && obj.id === id ? obj : null;
  } catch { return null; } // gone again, or replaced mid-read: the next event retries
}

// Apply one file's change made by another instance. Returns whether the list changed.
function syncSessionFile(id) {
  const local = sessions.get(id);
  const diskStamp = currentFileStamp(id);
  const action = planFileChange({ local: local && { live: isLiveHere(local) }, diskStamp, syncedStamp: syncedStamps.get(id) });
  if (action === 'drop') {
    releaseRepoWatch(local);
    sessions.delete(id);
    syncKeepAwake();
    chat.forget(id);
    syncedStamps.delete(id);
    persistedBytes.delete(id);
    return true;
  }
  if (action !== 'adopt') return false;
  const obj = readSessionSnapshot(id);
  if (!obj) return false;
  syncedStamps.set(id, diskStamp);
  // Rewritten elsewhere: take the new size from the file itself. Re-measuring by
  // serializing would read back the ops offloadEdits parks on disk.
  try { persistedBytes.set(id, fs.statSync(sessionFilePath(id)).size); } catch { persistedBytes.delete(id); }
  const entry = deserializeSession(obj);
  if (!isSessionPersistable(entry)) return false;
  entry._seq = obj._seq || 0;
  seqCounter = Math.max(seqCounter, entry._seq + 1);
  chat.noteTranscript(id, entry.transcript);
  if (!local) { sessions.set(id, entry); offloadEdits(id, entry); return true; }
  // The dot keeps this instance's value: what's on disk for a session running
  // elsewhere is its restart state (`working` stored as `interrupted`), not the live one.
  const { state } = local;
  const renamed = entry.name !== local.name;
  Object.assign(local, entry, { state });
  local.diffStatKey = null; // the edits were replaced wholesale
  local.diffStatMemo = null;
  offloadEdits(id, local);
  if (renamed) sendToRenderer('session-name', { id, name: local.name });
  sendToRenderer('session-meta', { id, firstPrompt: local.firstPrompt, files: trackedFiles(local) });
  return true;
}

const SYNC_DEBOUNCE_MS = 250;
const pendingSyncIds = new Set();
let syncTimer = null;
let syncEverything = false;

function flushSessionSync() {
  syncTimer = null;
  let ids = [...pendingSyncIds];
  pendingSyncIds.clear();
  if (syncEverything) {
    syncEverything = false;
    let names = [];
    try { names = fs.readdirSync(sessionsDir); } catch { /* dir gone: only drops apply */ }
    const onDisk = names.filter((n) => n.endsWith('.json')).map((n) => decodeURIComponent(n.slice(0, -5)));
    ids = [...new Set([...onDisk, ...sessions.keys(), ...syncedStamps.keys()])];
  }
  let changed = false;
  for (const id of ids) {
    try { changed = syncSessionFile(id) || changed; }
    catch (err) { reportSessionError('syncing a session from another window', err); }
  }
  if (changed) broadcastSessions();
}

function queueSessionSync(fileName) {
  // No name (some platforms omit it) means "something changed": rescan.
  if (!fileName) syncEverything = true;
  else if (fileName.endsWith('.json')) pendingSyncIds.add(decodeURIComponent(fileName.slice(0, -5)));
  else return; // `.json.tmp` halves of an atomic write; the rename reports the real file
  if (!syncTimer) syncTimer = setTimeout(flushSessionSync, SYNC_DEBOUNCE_MS);
}

function watchSessionsDir() {
  try {
    ensureSessionsDir();
    const watcher = fs.watch(sessionsDir, (_event, fileName) => queueSessionSync(fileName && String(fileName)));
    watcher.on('error', () => { /* the store stays usable; this window just stops following others */ });
    watcher.unref();
  } catch (err) {
    reportSessionError('watching saved sessions', err);
  }
}
watchSessionsDir();

function retryUnreadSessions() {
  let changed = false;
  for (const id of unreadAtLoad.splice(0)) {
    try {
      changed = syncSessionFile(id) || changed;
      if (!sessions.has(id) && currentFileStamp(id) && !readSessionSnapshot(id)) throw new Error(`Could not read ${sessionFilePath(id)}. The file was kept and will be tried again on the next launch.`);
    } catch (err) { reportSessionError('reading saved sessions', err); }
  }
  if (changed) broadcastSessions();
}
if (unreadAtLoad.length) setTimeout(retryUnreadSessions, 2000);

// The machine stays awake while any session has an agent at work. `needs-input` is
// not counted: that is the agent waiting on a person, not working.
function syncKeepAwake() {
  const anyWorking = [...sessions.values()].some((s) => s.state === 'working' || s.state === 'bg-agents');
  keepAwake.setReason('agent-sessions', anyWorking);
}

// Record a session's current status-dot state so it survives a restart (the hook
// server drives this from the live event stream; commit-session marks 'pushed').
// Only a `working` session reopens as `interrupted` on disk; the settled states
// (`completed`/`pushed`/`idle`, and `needs-input` collapsed to green) are kept (see
// persistedState) — but we store the live value so a later transition to a settled
// state is captured. No-op for an unknown/evicted id.
function setSessionState(id, state) {
  const s = sessions.get(id);
  if (!s || s.state === state) return;
  const prev = s.state;
  s.state = state;
  syncKeepAwake();
  // A run finishing is the one transition a person who walked away wants to hear
  // about: push it to paired phones (OS notification via Expo — the app holds no
  // background socket, so the ws 'status' event can't reach a sleeping phone).
  // working → completed only: 'pushed' after a commit, or a restored session
  // settling, is not a run finishing.
  if (state === 'completed' && (prev === 'working' || prev === 'bg-agents')) {
    push.notifySessionCompleted({ id, title: s.name || s.firstPrompt || '' });
  }
  s.lastActiveAt = Date.now();
  // The tool line describes work in progress, so anything that isn't `working`
  // ends it — including `needs-input`, where the agent is waiting on a person
  // rather than running a tool. Clearing here rather than on PostToolUse is what
  // keeps the line steady: Claude runs tools in parallel, so one tool finishing
  // says nothing about whether the session is still busy.
  if (state !== 'working') s.tool = null;
  schedulePersist(id);
  moveToActiveAccountIfSettled(id, state);
}

// The session's current status-dot state (undefined for an unknown id). The hook
// server reads this to avoid the SessionStart `idle` reset wiping a resumed
// session's saved colour (completed/pushed/interrupted) before any new work runs.
function getSessionState(id) {
  return sessions.get(id)?.state;
}

// The tool classification (text-edit / read-only / fs-tracked) lives in the
// pure fs-track.js (unit-tested in test/fs-track.test.js).

// The session's full tracked-file list for the renderer's commit button: text
// edits plus path-level changes (binary creates, renames/moves, deletes).
function trackedFiles(s) {
  return [...new Set([...s.edits.keys(), ...s.fileOps.keys()])];
}

// trackedFiles(s).length without building the list: the session list ships a count
// per row, since with hundreds of archived sessions the full path lists ran to tens
// of thousands of strings on every broadcast — and a row only ever shows a number.
function trackedFileCount(s) {
  let count = s.edits.size;
  for (const abs of s.fileOps.keys()) if (!s.edits.has(abs)) count++;
  return count;
}

// What a tool call is pointed at, for the tool line on a working row: the file it
// names, relative to the session's repo so the line reads like the editor's own
// paths. Null for tools that name no file (Bash, WebFetch, a subagent) — the line
// then shows the tool alone, which is still the truth about what's running.
function toolTarget(s, toolInput) {
  const f = editedFilePath(toolInput);
  if (!f) return null;
  if (!s.repo) return f;
  const rel = path.relative(s.repo, f);
  // Outside the repo (a temp file, an absolute path elsewhere): show it whole
  // rather than as a chain of `..`.
  return rel && !rel.startsWith('..') ? rel.split(path.sep).join('/') : f;
}

// Every absolute path a session OTHER than `self` already owns, as a Set. Text
// edits (`edits`) are an EXACT, per-session-attributed signal — the hook payload
// carries the session id and file path. The working-tree diff that fills
// `fileOps` is GLOBAL and can't tell sessions apart, so when two sessions run
// concurrently the diff would otherwise attribute one session's file to the
// other; this set is how that change is kept out of the wrong session. fileOp
// attribution checks both maps; the commit/diff read path checks only `edits`.
// A snapshot rather than a per-path probe: applyFsDiff/commit run over every
// changed path, and O(paths × sessions) stalled with tens of sessions.
function pathsClaimedByOthers(self, { edits = true, fileOps = true } = {}) {
  const out = new Set();
  for (const [, o] of sessions) {
    if (o === self) continue;
    if (edits) for (const k of o.edits.keys()) out.add(k);
    if (fileOps) for (const k of o.fileOps.keys()) out.add(k);
  }
  return out;
}

// True when `absPath` is excluded by .gitignore. `git check-ignore` reports
// nothing (exit 1) for a tracked file even if it matches an ignore rule, so this
// is exactly "untracked AND ignored" — the files we must never track or commit.
// The filesystem-diff path already excludes these (they don't appear in `git
// status`); this guards the text-edit path, which records by file path directly.
// Cached per path: agents edit the same files over and over, and a git spawn per
// text edit was a real per-keystroke tax with many sessions working. The cache is
// cleared when a .gitignore is edited (see recordSessionActivity); a path's answer
// otherwise only changes when ignore rules do.
const IGNORE_CACHE_MAX = 10000;
const ignoreCache = new Map(); // absPath -> boolean
async function isIgnored(absPath, repo) {
  if (ignoreCache.has(absPath)) return ignoreCache.get(absPath);
  const r = await git(['check-ignore', '-q', '--', absPath], { cwd: repo });
  if (ignoreCache.size >= IGNORE_CACHE_MAX) ignoreCache.clear();
  ignoreCache.set(absPath, r.ok); // exit 0 = ignored
  return r.ok;
}

// Snapshot the working tree as Map<relPath, "XY"> (porcelain status code).
// --no-renames so a rename surfaces as a delete + an add (two paths we can each
// attribute), and --untracked-files=all so a new binary file lists individually.
// Coalesced (createCoalescer): with N sessions running tools in parallel, their
// Pre/Post hooks each want a scan, and N concurrent O(worktree) `git status`
// runs of the same repo was a major stall. Every caller still gets a scan that
// STARTS after it asked — required for correctness, since a Post hook's "after"
// snapshot must see the tool's writes — but a burst shares one or two scans.
// --ignore-submodules=all matches the git pane: submodule rows can't be resolved
// from the parent repo, so attributing one to a session would put a row in its
// change list that never clears.
// Each listed path's entry carries a content stamp (size + mtime) alongside the
// code, because the code alone repeats for a file changed twice: a file that was
// already dirty when a tool ran still reads " M" after the tool rewrites it, so
// every such change was read as "untouched by this tool" and dropped from the
// session's file list (see fs-track.statusCode). Only paths git already reports
// as changed are stat'd, so the cost rides on the size of the diff, not the tree.
// Coalesced per repo: a session tracks the repo it was created in, which is not
// necessarily the folder currently open.
//
// Past STAMP_LIMIT dirty paths the stamps are dropped and the scan falls back to
// codes alone: a tree that dirty (an un-ignored build output folder, say) would
// otherwise be stat'd twice per tool call, and slower tracking beats a stalled
// hook.
const STAMP_LIMIT = 2000;
const STATUS_READ_CONCURRENCY = 8;
const STATUS_CACHE_FRESH_MS = 1500;
const STATUS_CACHE_MAX = 5000;
const statusScans = new Map(); // repoPath -> coalescer
const statusFileCache = new Map(); // absPath -> { size, mtimeMs, hash, text, isBinary }

function pruneStatusScans(activeRepo) {
  const referenced = new Set();
  if (activeRepo) referenced.add(activeRepo);
  for (const s of sessions.values()) {
    const cwd = sessionCwd(s);
    if (cwd) referenced.add(cwd);
  }
  for (const key of [...statusScans.keys()]) {
    if (!referenced.has(key)) statusScans.delete(key);
  }
  if (statusFileCache.size > STATUS_CACHE_MAX / 2) statusFileCache.clear();
}

onRepoChange((active) => pruneStatusScans(active));

// A snapshot is `{ codes, contents }`: the porcelain map every caller has always
// used, plus the TEXT of each dirty file at that instant. The text is what lets a
// Bash/MCP change be recovered as a real hunk instead of "this path changed" —
// see fs-content.deriveOp and applyFsDiff. Capturing it is bounded by
// fs-content.LIMITS; past those a path keeps its code and stamp alone and the
// tracker degrades to its old whole-file behaviour for that file.
function scanStatus(repo) {
  return async () => {
    const r = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=all'], { cwd: repo });
    const codes = new Map(), contents = new Map();
    if (!r.ok) return { codes, contents };
    const lines = parseStatusZ(r.stdout);
    const capture = lines.length <= LIMITS.maxFiles;
    const needStat = capture || lines.length <= STAMP_LIMIT;
    const limit = createLimiter(STATUS_READ_CONCURRENCY);
    const entries = lines.map(({ xy, rel }) => ({ xy, rel, abs: path.resolve(repo, rel) }));
    const stats = needStat
      ? await Promise.all(entries.map((e) => limit(() => fs.promises.stat(e.abs).catch(() => null))))
      : entries.map(() => null);
    const now = Date.now();
    let budget = LIMITS.maxTotalBytes;
    const readTasks = [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const st = stats[i];
      if (capture && st && st.size <= LIMITS.maxFileBytes && st.size <= budget) {
        budget -= st.size;
        const cached = statusFileCache.get(e.abs);
        // Re-read if size/mtime changed or if modified recently (<1500ms) so a
        // same-size rewrite within one mtime tick (e.g. `sed -i`) is never missed.
        if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs && (now - st.mtimeMs >= STATUS_CACHE_FRESH_MS)) {
          codes.set(e.rel, e.xy + ':' + cached.hash);
          if (!cached.isBinary && cached.text !== null) contents.set(e.rel, cached.text);
          continue;
        }
        readTasks.push(limit(async () => {
          let buf = null;
          try { buf = await fs.promises.readFile(e.abs); } catch { buf = null; }
          if (buf && buf.length <= LIMITS.maxFileBytes) {
            const hash = hashContent(buf);
            const isBinary = looksBinary(buf);
            const text = isBinary ? null : buf.toString('utf8');
            if (statusFileCache.size >= STATUS_CACHE_MAX) statusFileCache.clear();
            statusFileCache.set(e.abs, { size: st.size, mtimeMs: st.mtimeMs, hash, text, isBinary });
            codes.set(e.rel, e.xy + ':' + hash);
            if (!isBinary) contents.set(e.rel, text);
          } else {
            const fallback = lines.length <= STAMP_LIMIT ? ':' + (st ? `${st.size}:${st.mtimeMs}` : '-') : '';
            codes.set(e.rel, e.xy + fallback);
          }
        }));
      } else {
        const stamp = lines.length <= STAMP_LIMIT ? ':' + (st ? `${st.size}:${st.mtimeMs}` : '-') : '';
        codes.set(e.rel, e.xy + stamp);
      }
    }
    if (readTasks.length) await Promise.all(readTasks);
    return { codes, contents };
  };
}

function statusSnapshot(repo) {
  const key = repo || '';
  if (!statusScans.has(key)) statusScans.set(key, createCoalescer(scanStatus(repo)));
  return statusScans.get(key)();
}

// Store a snapshot as a session's baseline. The snapshot itself is SHARED (the
// scan is coalesced across sessions), so the per-session part rides alongside it
// rather than being written into it: `editCounts` is how many text-edit ops the
// session had recorded per file when the window opened, which is what lets
// applyFsDiff tell "a text-edit tool already recorded this change" from "this
// file was edited by a tool in some earlier turn".
function fsBaseline(s, snap) {
  const editCounts = new Map();
  for (const [abs, ops] of s.edits) editCounts.set(abs, ops.length);
  return { snap, editCounts, clock: editClock };
}

// The tree a session actually works in: its own worktree when it has one, else
// the project it was created in, falling back to the open folder for a session
// that has neither. Never assume this is getRepoPath() — sessions keep running
// after the user opens another project, and a worktree session's tree is not the
// open folder even when it is the current one.
function sessionCwd(s) {
  // A worktree whose directory is gone (deleted outside the app) is not somewhere
  // we can spawn or run git — fall back to the project so the session degrades to
  // "works, but no longer isolated" instead of failing to start at all.
  if (s && s.worktree && s.worktreeState !== 'missing' && s.worktreeState !== 'removed') return s.worktree;
  return (s && s.repo) || getRepoPath();
}

// Diff a before/after status snapshot taken across one tool call and attribute
// each changed path to the session as an 'add' (file now present — a created
// binary, a moved-in file, or a Bash-modified file) or a 'delete' (file gone — a
// moved-out or removed file). Returns whether anything was recorded.
// Sessions must never leave changes staged: agents sometimes run `git rm`/`git
// mv`/`git add`, which stage as a side effect and pollute the shared index the
// user drives from the git pane. Unstage exactly the paths this tool call newly
// staged (per the before/after snapshot window — a path the user staged before
// the tool ran is left alone). Only the index entry is reset; the working-tree
// change itself survives, so the per-session commit machinery (which reads HEAD
// + working tree, never the real index) is unaffected. On an unborn HEAD
// `reset` fails, so drop the entry with `rm --cached` instead (same fallback as
// the git pane's unstage button). Returns whether anything was unstaged, so the
// caller knows a cached snapshot is now stale.
async function unstageToolStaged(before, after, repo) {
  const paths = newlyStagedPaths(before, after);
  for (let i = 0; i < paths.length; i += 100) {
    const chunk = paths.slice(i, i + 100);
    const r = await git(['reset', '-q', 'HEAD', '--', ...chunk], { cwd: repo });
    if (!r.ok) await git(['rm', '--cached', '-r', '-f', '-q', '--', ...chunk], { cwd: repo });
  }
  return paths.length > 0;
}

// Text edits other sessions have in flight (Pre seen, Post not yet), as absolute
// paths. The file already holds the edit, but the owning session records it only
// at its Post — so without this a diff closing in between would take it.
// Other sessions' claims, shaped for fs-track.otherClaim. Only `keys()` and the
// runtime stamps are read, so an archived session's disk-backed ops stay on disk.
function claimsOfOthers(self) {
  const editStamps = new Map();
  for (const [, o] of sessions) {
    if (o === self) continue;
    for (const abs of o.edits.keys()) {
      const t = (o.editStamps && o.editStamps.get(abs)) || 0;
      editStamps.set(abs, Math.max(editStamps.get(abs) || 0, t));
    }
  }
  return {
    fileOps: pathsClaimedByOthers(self, { edits: false, fileOps: true }),
    pending: pendingEditsOfOthers(self),
    editStamps,
  };
}

function pendingEditsOfOthers(self) {
  const out = new Set();
  for (const [, o] of sessions) {
    if (o === self || !o.pendingEdits) continue;
    for (const f of o.pendingEdits.keys()) out.add(path.resolve(f));
  }
  return out;
}

// Paths that another session on the same tree has seen change inside a tool
// window it is STILL holding open (e.g. a long Bash build). Its Post will claim
// them; a coarse turn-wide or settle diff closing first must leave them alone.
function openWindowPathsOfOthers(self, repoPath, after) {
  const out = new Set();
  for (const [, o] of sessions) {
    if (o === self || !o.preStatus || !(o.fsInFlight > 0) || o.worktree) continue;
    if (!sameTree(sessionCwd(o), repoPath)) continue;
    for (const rel of changedPaths(o.preStatus.snap.codes, after.codes)) out.add(rel);
  }
  return out;
}

// `base` is a baseline from fsBaseline(); `after` is a raw snapshot. Async
// because recovering the pre-image of a file that was CLEAN when the window
// opened means asking git for the committed blob. `deferToOpenWindows` is for
// the coarse turn-wide/settle windows: they yield any path another session's
// still-open tool window also saw change.
async function applyFsDiff(s, base, after, { deferToOpenWindows = false } = {}) {
  const repoPath = sessionCwd(s);
  const before = base.snap;
  let changed = false;
  const claims = claimsOfOthers(s);
  const deferred = deferToOpenWindows ? openWindowPathsOfOthers(s, repoPath, after) : new Set();
  const touched = changedPaths(before.codes, after.codes);
  const bulky = bulkDirs(touched);
  if (bulky.size) console.warn(`[sessions] not attributing generated output in ${[...bulky].join(', ')} — consider a .gitignore`);
  for (const rel of touched) {
    if (isUnderBulkDir(rel, bulky)) continue;
    if (deferred.has(rel)) continue;
    const abs = path.resolve(repoPath, rel);
    // The status snapshot is global, so a file ANOTHER session changed during
    // this tool's window shows up here too. If that session owns the change (a
    // text edit it recorded or has in flight inside this window, or a filesystem
    // change it recorded first), it's theirs — don't attribute it to this
    // Bash/MCP tool. See per-session commit "Known ceilings" and otherClaim.
    const claim = otherClaim(abs, claims, base.clock || 0);
    if (claim === 'blocked') continue;
    const exists = await fs.promises.access(abs).then(() => true, () => false);
    if (exists) {
      // A text-edit tool that ran INSIDE this window already recorded the change
      // exactly, so deriving a second op from the same bytes would double it.
      // Ops from an EARLIER window must not count: the guard here used to be a
      // plain `s.edits.has(abs)`, which made every file the session had ever
      // touched with a tool permanently invisible to the filesystem diff — so a
      // later `sed -i` on that same file went untracked.
      if ((s.edits.get(abs) || []).length > (base.editCounts.get(abs) || 0)) continue;
      // Recover the actual hunk when both sides of the window captured the file's
      // text. That turns a shell edit into the same replayable op an Edit tool
      // would have produced (see fs-content.js) — so the per-session commit takes
      // only this session's change instead of the whole file.
      const op = await windowOp(repoPath, rel, before, after);
      const action = existingFileAction(op, s.edits.has(abs), claim);
      if (action === 'op') {
        appendEditOp(s, abs, op);
        s.fileOps.delete(abs); // an exact op supersedes a whole-file record
        changed = true;
      } else if (action === 'opaque') {
        // No hunk (binary, oversized, past the capture budget) for a file the
        // session already holds ops for: replaying those older ops alone would
        // silently drop this change, so force the whole-file fallback.
        appendEditOp(s, abs, { t: 'opaque' });
        changed = true;
      } else if (action === 'fileop') {
        // All we honestly know is that the path changed.
        s.fileOps.set(abs, 'add');
        changed = true;
      }
    } else if (claim === 'none') {
      s.edits.delete(abs); // the tool moved/removed it, so any recorded text ops are void
      // A file that was only ever untracked and is now gone never reached HEAD —
      // there is nothing to commit as a deletion, so just forget it.
      if (statusCode(before.codes.get(rel)).startsWith('?')) { if (s.fileOps.delete(abs)) changed = true; }
      else { s.fileOps.set(abs, 'delete'); changed = true; }
    }
  }
  return changed;
}

// The op for one file across a tool window, or null when the window can't
// describe the change as text — the caller then falls back to recording the path
// alone. Three pre-images, in order of how much we know:
//   - captured in the baseline: the exact bytes when the window opened.
//   - listed in the baseline but NOT captured (binary, oversized, past the
//     capture budget): no honest pre-image, so no op.
//   - absent from the baseline: the file was clean, so its pre-image is exactly
//     what's committed at HEAD — the single most common case, since agents mostly
//     shell-edit files nobody has touched yet. An untracked file has no blob
//     there, which correctly yields an empty pre-image.
async function windowOp(repoPath, rel, before, after) {
  const afterText = after.contents.get(rel);
  if (typeof afterText !== 'string') return null;
  if (before.contents.has(rel)) return deriveOp(before.contents.get(rel), afterText);
  if (before.codes.has(rel)) return null;
  const head = await git(['show', `HEAD:${rel}`], { cwd: repoPath });
  return deriveOp(head.ok ? head.stdout : '', afterText);
}

// When the app is launched from VS Code's debugger (.vscode/launch.json), VS Code
// injects debugger/inspector variables into our env. node-pty would pass these to
// the spawned `claude` CLI — itself a Node process — which then boots as a
// debug-attached target and never starts the session. `cleanEnv` strips them so a
// session spawns identically regardless of how the app itself was launched. The same
// scrub guards the console PTYs (incl. the setup install/auth terminal), which run the
// same `claude` binary — see src/main/proc-env.js.
// `models` ({ model, subagentModel }) is the session's per-session agent choice:
// modelEnv turns it into ANTHROPIC_MODEL / CLAUDE_CODE_SUBAGENT_MODEL overrides so
// the spawned CLI runs the chosen model for the main agent and its subagents (a
// `default`/empty selection sets nothing and the CLI resolves the model normally).
function sessionEnv(models) {
  return { ...cleanEnv(process.env), ...modelEnv(models) };
}

// The CLAUDE_CONFIG_DIR (and, for an API-key account, ANTHROPIC_API_KEY) of the
// account a Claude session was just spawned as (spawnPty sets `accountId`); {} for
// non-Claude sessions.
function accountEnvFor(s) {
  const account = s && s.accountId ? accounts.accountById(s.accountId) : null;
  return account ? accounts.spawnEnv(account) : {};
}

function activeAccountId() {
  return accounts.activeAccount()?.id || '';
}

// The account menu ('claude' | 'codex' | 'agy') a session of `family` can't start
// without because nothing is added there; '' when it can start. The IDE never falls
// back to the plain ~/.claude, ~/.codex or agy login.
function missingAccountFor(family) {
  const provider = accountProviderForFamily(family);
  if (!provider) return '';
  const has = provider === 'claude' ? !!accounts.activeAccount() : hasActiveEntry(provider);
  return has ? '' : provider;
}

// The refusal a client shows: `error` is readable as is (the phone prints it), `code`
// lets the desktop show its own translated notice.
function noAccountResult(provider) {
  const menu = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' }[provider] || provider;
  return { error: `No signed-in ${menu} account. Add one and sign in from the account menu on the desktop.`, code: 'noAccount', provider };
}

// What planAccountMove/shouldMoveAfterState need to know about the target account.
function activeMoveOptions() {
  return { activeIsApiKey: isApiKeyAccount(accounts.activeAccount()) };
}

// The shape planAccountMove/shouldMoveAfterState read off a live session record.
function accountMoveView(id, s) {
  return {
    id, live: !!s.pty, family: modelFamily(s.model), accountId: s.accountId,
    proxied: !!s.viaAccountProxy, state: s.state,
  };
}

// The `env` block of the user's Claude settings: the CLI applies it over the
// process env, so a base URL set there would bypass the account proxy.
async function claudeSettingsEnv(configDir) {
  const file = path.join(configDir || path.join(require('os').homedir(), '.claude'), 'settings.json');
  try { return JSON.parse(await fs.promises.readFile(file, 'utf8')).env || {}; } catch { return {}; }
}

// Routes a Claude session's API traffic through this instance's account proxy
// (account-proxy.js), so switching accounts later reaches it without a restart.
// Returns the env to add, and marks the session; a session that already talks to
// some other endpoint, or a proxy that couldn't start, gets {} and falls back to
// moving by restart.
async function accountProxyRoute(s, spawnEnv, configDir) {
  if (!s) return {};
  s.viaAccountProxy = false;
  if (modelFamily(s.model) !== 'claude' || isOllamaId(s.model)) return {};
  // An API-key session goes through the proxy only to be metered against its
  // spending limit; it still moves accounts by restart (viaAccountProxy stays off).
  const account = s.accountId ? accounts.accountById(s.accountId) : null;
  const settingsEnv = await claudeSettingsEnv(configDir);
  if (isApiKeyAccount(account)) {
    if (!canMeterThroughProxy(spawnEnv, settingsEnv)) return {};
    const port = await ensureAccountProxy();
    return port ? proxyRouteEnv(port, account.id) : {};
  }
  if (!canRouteThroughProxy(spawnEnv, settingsEnv)) return {};
  const port = await ensureAccountProxy();
  if (!port) return {};
  s.viaAccountProxy = true;
  return proxyRouteEnv(port);
}

// Switching accounts moves every open Claude session onto the new account. One
// routed through the account proxy is already there: its next request goes out as
// the new account, mid-turn or not. Any other is restarted with `--resume`,
// continuing the same conversation (the transcripts are shared between account
// folders — see accounts.js); one mid-turn moves when the turn ends
// (setSessionState). Either way, a turn the old account's limit cut off carries on.
accounts.onActiveAccountChanged((activeId) => {
  const { now } = planAccountMove([...sessions].map(([id, s]) => accountMoveView(id, s)), activeId, activeMoveOptions());
  for (const id of now) moveToActiveAccount(id, sessions.get(id));
  for (const [id, s] of sessions) {
    // A restarted session continues its cut-off turn once resumed (moveToActiveAccount).
    if (s.pty && s.viaAccountProxy && s.cutOffByUsageLimit && !now.includes(id)) continueCutOffTurn(id);
  }
});

// A session that ran as another account when the user switched moves once it
// settles. Deferred a beat so the hook whose state change brought us here gets its
// answer before the CLI that sent it is restarted.
function moveToActiveAccountIfSettled(id, state) {
  const s = sessions.get(id);
  if (!s || !shouldMoveAfterState(accountMoveView(id, s), state, activeAccountId(), activeMoveOptions())) return;
  setTimeout(() => {
    const cur = sessions.get(id);
    if (cur && cur.pty && !cur.respawning
      && shouldMoveAfterState(accountMoveView(id, cur), cur.state, activeAccountId(), activeMoveOptions())) {
      moveToActiveAccount(id, cur);
    }
  }, 500);
}

// The resumed CLI repaints for a while before its input box takes keystrokes; it
// counts as ready once its output has been quiet this long.
const RESUME_QUIET_MS = 2000;
const RESUME_READY_TIMEOUT_MS = 30000;
const CONTINUE_AFTER_LIMIT_PROMPT = 'Continue';

function moveToActiveAccount(id, s) {
  const continueAfterMove = !!s.cutOffByUsageLimit;
  const movedAt = Date.now();
  respawnSession(id, s, 'moving session to another account');
  if (continueAfterMove) continueOnceResumed(id, movedAt);
}

// A turn the usage limit cut off would otherwise sit there until someone came back
// to it — the whole point of switching accounts unattended is that the work goes on.
async function continueOnceResumed(id, movedAt) {
  const deadline = Date.now() + RESUME_READY_TIMEOUT_MS;
  const isReady = (cur) => cur.pty && cur.lastDataAt > movedAt && Date.now() - cur.lastDataAt >= RESUME_QUIET_MS;
  for (;;) {
    const cur = sessions.get(id);
    if (!cur || cur.suspended || Date.now() > deadline) return;
    if (isReady(cur)) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  continueCutOffTurn(id);
}

// Types the "continue" prompt into a session whose last turn the usage limit cut off.
async function continueCutOffTurn(id) {
  const s = sessions.get(id);
  // Someone typed into it meanwhile — their prompt already restarted the work.
  if (!s || !s.pty || !s.cutOffByUsageLimit) return;
  s.cutOffByUsageLimit = false;
  s.pty.write(CONTINUE_AFTER_LIMIT_PROMPT);
  await new Promise((r) => setTimeout(r, ENTER_DELAY_MS));
  if (s.pty) s.pty.write('\r');
}

// A session whose model is an `ollama:<name>` id can't talk to Anthropic — the
// `claude` CLI must be pointed at the local translation proxy instead. This
// starts the embedded engine + proxy (lazy) and returns the env that routes the
// CLI there: the base URL, a dummy key/token (the CLI insists on *a* credential,
// but every request is redirected locally), and the bare model name for both the
// main agent and its subagents (a subagent hitting api.anthropic.com with the
// dummy key would fail). Returns {} for a normal Claude model. Kept in the shell,
// not the pure modelEnv, because it starts processes.
async function ollamaRoute(s) {
  if (!s || !isOllamaId(s.model)) return {};
  const { proxyPort } = await require('./ollama').ensureRuntime();
  const bare = ollamaName(s.model);
  const subagent = isOllamaId(s.subagentModel) ? ollamaName(s.subagentModel) : bare;
  return {
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${proxyPort}`,
    ANTHROPIC_API_KEY: 'ollama-local',
    ANTHROPIC_AUTH_TOKEN: 'ollama-local',
    ANTHROPIC_MODEL: bare,
    CLAUDE_CODE_SUBAGENT_MODEL: subagent,
  };
}

// Model families that run the `claude` CLI against the account proxy with a placeholder token.
const PROXY_ROUTED_FAMILIES = ['evren', 'deepseek', 'chatgpt'];

// A session whose model is an `evren:<name>` or `deepseek:<name>` id (or `chatgpt:<family>`) runs the `claude` CLI against SSB's
// Evren LLM platform (Anthropic-compatible) through the account proxy, which puts
// the Evren key active in this instance on every request — so switching keys needs
// no restart. {} for any other model, and when the proxy can't start (the session
// would then have no key to send).
async function evrenRoute(s) {
  const family = s ? modelFamily(s.model) : '';
  if (!PROXY_ROUTED_FAMILIES.includes(family)) return {};
  const port = await ensureAccountProxy();
  // Without the proxy the CLI would fall back to the Claude login and quietly answer
  // with a Claude model, so a proxy-routed session refuses to start instead.
  if (!port) throw new Error(`The account proxy could not start, so this ${family} session can't reach its model.`);
  // A `chatgpt:` session is the same shape: the claude CLI against the proxy's translating route.
  const spawnEnv = { evren: evrenSpawnEnv, deepseek: deepseekSpawnEnv, chatgpt: chatgptSpawnEnv }[family];
  // The GPT model's real window, read from the Codex catalog, so Claude Code neither
  // warns about the unknown alias nor assumes 200k.
  const contextTokens = family === 'chatgpt' ? resolveContextTokens(`codex:${chatgptFamilyName(s.model)}`) : undefined;
  const claudeLogin = family === 'chatgpt' ? await hasClaudeAiLogin(s) : false;
  return spawnEnv({ port, model: s.model, subagentModel: s.subagentModel, contextTokens, claudeLogin });
}

// Does the session's Claude account hold a claude.ai login the CLI can keep? A GPT
// session that keeps it gets Claude Code's /voice (see chatgptSpawnEnv). An expired
// login still counts — the CLI renews it with the stored refresh token.
async function hasClaudeAiLogin(s) {
  const account = (s && s.accountId && accounts.accountById(s.accountId)) || accounts.activeAccount();
  if (!account || isApiKeyAccount(account)) return false;
  return !!(await readOauthCredsAsync(account.configDir));
}

// An Evren session authenticates with the placeholder token the proxy swaps; a
// leftover API key from an API-key Claude account would take precedence over it.
function withoutKeyForEvren(family, env) {
  if (!PROXY_ROUTED_FAMILIES.includes(family)) return env;
  const rest = { ...env };
  delete rest.ANTHROPIC_API_KEY;
  return rest;
}

// CLIs that take model/hooks on their own argv and invent their own session id, so
// they are respawned (not slash-commanded) to switch model and tracked serially.
const runsOwnArgv = (family) => family === 'codex' || family === 'agy';

// Remember the session UUID a Codex CLI invented for one of our sessions (the
// hook server learns it from the `?ide=` rewrite — see normalizeHookPayload).
// Persisted immediately: it's the one handle `codex resume` accepts, so losing
// it to a crash before the debounced save would strand the conversation.
function noteAgentSessionId(id, agentSessionId) {
  const s = sessions.get(id);
  if (!s || !agentSessionId || s.agentSessionId === agentSessionId) return;
  s.agentSessionId = agentSessionId;
  persistSession(id);
}

// Attribute filesystem changes to the session: the text-edit op log plus the two
// git-status baselines (per-tool and per-turn) that catch what a text-edit tool
// can't express. Split out so a worktree session can skip ALL of it in one place.
//
// Worktree sessions don't need it: their checkout is theirs alone, so "what did
// this session change" is just "what changed in this tree" — plain git, no
// attribution. Skipping it also drops the repeated O(worktree) status scans that
// attribution costs, which is the expensive half of hook handling.
async function trackFsChanges(s, payload, repo) {
  let changed = false;
  // Mark a text edit in flight SYNCHRONOUSLY at its Pre, before any await: the
  // hook blocks the tool until we answer, so the mark is guaranteed to be up
  // before the file changes on disk.
  const pending = pendingEditChange(payload);
  if (pending && pending.delta > 0) {
    s.pendingEdits.set(pending.file, (s.pendingEdits.get(pending.file) || 0) + 1);
  }
  if (payload.hook_event_name === 'PostToolUse') {
    const ti = payload.tool_input || {};
    // editedFilePath also reads NotebookEdit's `notebook_path` — subagent edits
    // (payloads carrying agent_id) land here too, same session_id, and belong to
    // the session just like main-thread ones.
    const f = editedFilePath(ti);
    // Editing an ignore file changes what isIgnored means for every path.
    if (f && path.basename(f) === '.gitignore') ignoreCache.clear();
    // Skip files outside the session's repo — above all the agent's own
    // scratchpad, which no commit can ever contain (isInsideRepo) — and
    // .gitignore'd ones, since tracking those would let commit-session add them to
    // the repo (and, once tracked, surface them in the changes panel).
    if (f && TEXT_EDIT_TOOLS.has(payload.tool_name) && isInsideRepo(repo, f)
      && !(await isIgnored(f, repo))) {
      appendEditOp(s, f, editOp(payload.tool_name, ti));
      changed = true;
    }
    // Released only now that the edit is recorded (or rejected), so there is no
    // gap in which the change on disk belongs to nobody.
    if (pending) releasePendingEdit(s, pending.file);
  }
  // Filesystem changes a text-edit tool can't express — a binary file a Bash/MCP
  // tool created, or a file it renamed/moved/deleted — are caught by diffing the
  // git working tree across the tool call: snapshot before the first fs tool of a
  // burst, compare once the last one finishes. Claude runs tool calls in PARALLEL
  // within a turn, so the Pre/Post hooks interleave; a single snapshot slot would
  // let a second Pre clobber it and a Post-without-Pre drop its changes entirely.
  // Instead we ref-count the fs tools in flight (`fsInFlight`): snapshot when the
  // count goes 0â†’1, diff once it returns to 0, against that one consistent
  // baseline — so every concurrent tool's changes are captured exactly once.
  if (runsOwnArgv(modelFamily(s.model))) {
    // Codex and agy run tools serially but skips PostToolUse when a tool errors, so the
    // balanced ref-count below would jam and drop the turn's changes — use the
    // orphan-tolerant serial plan instead (see fs-track.serialFsPlan).
    const plan = serialFsPlan(payload, !!s.preStatus);
    if (plan) {
      // Claim the baseline BEFORE the await: hook payloads are handled
      // concurrently, and a PostToolUse + Stop pair (or a UserPromptSubmit
      // reset) interleaving across statusSnapshot() could otherwise both plan a
      // 'diff' against the same baseline — the second finding it nulled and
      // crashing in applyFsDiff.
      const base = s.preStatus;
      s.preStatus = null;
      let now = await statusSnapshot(repo);
      if (plan !== 'snapshot' && base) {
        if (await applyFsDiff(s, base, now)) changed = true;
        // Re-snapshot after an unstage so a stored baseline reflects the real
        // index state, not the pre-unstage codes.
        if (await unstageToolStaged(base.snap.codes, now.codes, repo) && plan !== 'diff') now = await statusSnapshot(repo);
      }
      if (plan !== 'diff') s.preStatus = fsBaseline(s, now);
    }
  } else if (payload.hook_event_name === 'PreToolUse' && tracksFs(payload)) {
    // Decide "am I the first fs tool of this burst" and bump the count SYNCHRONOUSLY,
    // before the await — otherwise two parallel Pre hooks both read 0, both snapshot,
    // and the count settles at 1, so a Post drops to 0 one tool early and diffs while
    // another tool is still writing.
    const first = (s.fsInFlight || 0) === 0;
    s.fsInFlight = (s.fsInFlight || 0) + 1;
    if (first) s.preStatus = fsBaseline(s, await statusSnapshot(repo));
  } else if (payload.hook_event_name === 'PostToolUse' && tracksFs(payload)) {
    s.fsInFlight = Math.max(0, (s.fsInFlight || 0) - 1);
    // Claim the baseline BEFORE the await, same as the codex plan above: a
    // UserPromptSubmit reset (or another Post) landing while statusSnapshot() is in
    // flight would otherwise null s.preStatus out from under applyFsDiff.
    const base = s.fsInFlight === 0 ? s.preStatus : null;
    if (base) {
      s.preStatus = null;
      const now = await statusSnapshot(repo);
      if (await applyFsDiff(s, base, now)) changed = true;
      await unstageToolStaged(base.snap.codes, now.codes, repo);
    }
  } else if (payload.hook_event_name === 'Stop' && !payload.agent_id) {
    // A PreToolUse whose PostToolUse never arrives — the user denying the
    // permission prompt, or interrupting the tool — leaves the ref-count above
    // zero, and from then on every Post in the turn diffs nothing: the rest of
    // the turn's binary/rename/delete work went untracked (the count only
    // self-healed at the NEXT prompt). The main agent's Stop ends the turn, so
    // it flushes whatever baseline is left — attributing the orphaned tool's
    // changes and unstaging what it staged — and clears the count. Background
    // agents may still be running; their tool windows simply re-baseline from
    // here, and the turn-wide tracker below still covers them.
    s.fsInFlight = 0;
    const base = s.preStatus;
    s.preStatus = null;
    if (base) {
      const now = await statusSnapshot(repo);
      if (await applyFsDiff(s, base, now)) changed = true;
      await unstageToolStaged(base.snap.codes, now.codes, repo);
    }
  }
  // Second, TURN-wide baseline, on top of the per-tool windows above: files the
  // CLI itself writes outside any tool call — auto-memory files, which land in
  // the repo whenever `autoMemoryDirectory` points inside it — are invisible to
  // both channels, so the session's own docs never reached its diff or its
  // commit. `turnFsPlan` (pure, fs-track.js) baselines at the user's prompt and
  // diffs at each turn end. Two deliberate differences from the tool windows:
  // nothing is unstaged (a turn-long window would fight the user staging in the
  // git pane), and a between-turn change is absorbed by the next prompt's
  // snapshot rather than attributed to an idle session.
  const turnPlan = turnFsPlan(payload, !!s.turnStatus);
  if (turnPlan) {
    // Claim the baseline before the await, same as the plans above: hook
    // payloads are handled concurrently and a second planner landing mid-await
    // would otherwise diff the same baseline twice (or find it nulled).
    const base = s.turnStatus;
    s.turnStatus = null;
    const now = await statusSnapshot(repo);
    if (turnPlan === 'diff-and-snapshot' && base
      && await applyFsDiff(s, base, now, { deferToOpenWindows: true })) changed = true;
    s.turnStatus = fsBaseline(s, now);
    // When the turn ENDED, the fresh baseline is what a backgrounded process
    // will be diffed against if it keeps writing (see settleTurn). Stamp the
    // moment so the watcher knows which session that is.
    if (TURN_END_EVENTS.has(payload.hook_event_name)) s.turnEndedAt = Date.now();
    ensureRepoWatch(s, repo);
  }
  return changed;
}

function releasePendingEdit(s, file) {
  const left = (s.pendingEdits.get(file) || 0) - 1;
  if (left > 0) s.pendingEdits.set(file, left); else s.pendingEdits.delete(file);
}

// --- the post-turn settle diff ---
//
// A tool window closes at PostToolUse and the turn window at Stop, so a command
// the agent BACKGROUNDED (a build, a dev server, `foo &`) keeps writing into a
// window nobody is holding: those files used to be absorbed by the next prompt's
// baseline and attributed to no session at all. The repo watcher (fs-watch.js)
// notices the tree moving after the turn ended and calls this, which runs exactly
// the same diff the turn end would have — same snapshot, same claim rules. The
// watcher never says WHAT changed; it only says WHEN to look.
function ensureRepoWatch(s, repo) {
  if (s.unwatch || !repo) return;
  s.unwatch = watchRepo(repo, settleTurn);
}

function releaseRepoWatch(s) {
  if (!s || !s.unwatch) return;
  s.unwatch();
  s.unwatch = null;
}

async function settleTurn(repo) {
  const entries = [];
  for (const [id, s] of sessions) {
    entries.push({
      id,
      repo: sameTree(sessionCwd(s), repo) ? repo : null,
      // Mid-turn work belongs to the tool/turn windows, which are already
      // holding a baseline for it — settling underneath them would diff the same
      // changes twice.
      working: s.state === 'working' || s.state === 'bg-agents' || (s.fsInFlight || 0) > 0,
      hasBaseline: !!s.turnStatus,
      turnEndedAt: s.turnEndedAt || 0,
    });
  }
  const target = settleTarget(entries);
  if (!target) return;
  const s = sessions.get(target.id);
  if (!s) return;
  const base = s.turnStatus;
  s.turnStatus = null; // claim it before the await, as every other planner does
  if (!base) return;
  const now = await statusSnapshot(sessionCwd(s));
  const changed = await applyFsDiff(s, base, now, { deferToOpenWindows: true });
  s.turnStatus = fsBaseline(s, now);
  if (!changed) return;
  sendToRenderer('session-meta', { id: target.id, firstPrompt: s.firstPrompt || '', files: trackedFiles(s) });
  persistSession(target.id);
}

// Attribute the user's first prompt and any edited files to their session, so
// we can later commit just that session's work. Returns updated meta, or null.
async function recordSessionActivity(payload) {
  const s = sessions.get(payload.session_id);
  if (!s) return null;
  // Every git call below scans the session's OWN repo, not the folder that
  // happens to be open: sessions keep running after the user opens another
  // project, and scanning the wrong tree both lost their changes and could
  // attribute the open repo's changes to them.
  const repo = sessionCwd(s);
  let changed = false;
  // Every hook payload names the session's transcript file — the only place that
  // path is published. It's what the chat view reads, and it's persisted so an
  // archived session's conversation can still be read back after a restart. Tell the
  // chat on *every* payload, not only when the path changes: a session started from
  // scratch is told the path before Claude has created the file, so this is also what
  // brings the chat back once the file exists.
  // Remembered so that moving the session to another account can tell it to carry on.
  if (isUsageLimitStop(payload)) s.cutOffByUsageLimit = true;
  if (payload.transcript_path) {
    const isNew = s.transcript !== payload.transcript_path;
    s.transcript = payload.transcript_path;
    chat.noteTranscript(payload.session_id, payload.transcript_path);
    if (isNew) schedulePersist(payload.session_id); // not `changed`: no client's view of the session moved
  }
  // Antigravity has no UserPromptSubmit hook, so read the opening prompt from its
  // transcript once it appears (needed for the row title, auto-naming, and
  // persistence when the session makes no file edits).
  if (modelFamily(s.model) === 'agy' && !s.firstPrompt && s.transcript) {
    const prompt = await readAgyFirstPrompt(s.transcript);
    if (!s.firstPrompt && prompt) {
      s.firstPrompt = prompt;
      generateSessionName(payload.session_id, s.firstPrompt);
      changed = true;
    }
  }
  // A phone sees the session as a chat, never as a terminal, so a question the TUI is
  // drawing would be invisible to it. The payload that announces the question is the
  // one place it can be read from whole (see ask-lib.js) — this is that seam. The
  // family rides along so a permission card carries the right approval keystroke.
  chat.onHook(payload.session_id, payload, modelFamily(s.model));
  // Only a MAIN-THREAD prompt (no agent_id — Claude Code sets it only inside a
  // subagent's own context) may reset the tracker or name the session: a
  // subagent's UserPromptSubmit arrives while main-thread fs tools are still in
  // flight, so letting it wipe fsInFlight/preStatus here would drop the pending
  // snapshot and silently lose those tools' filesystem changes.
  if (payload.hook_event_name === 'UserPromptSubmit' && !payload.agent_id) {
    // A new user turn means the agent is idle (no tool in flight), so reset the
    // fs-tracking counter — self-heals a stuck count if a Post hook ever failed
    // to fire, which would otherwise suppress every later snapshot.
    s.fsInFlight = 0;
    s.cutOffByUsageLimit = false;
    s.preStatus = null;
    s.pendingEdits.clear();
    s.tool = null;
    if (!s.firstPrompt && payload.prompt) {
      s.firstPrompt = String(payload.prompt).trim();
      generateSessionName(payload.session_id, s.firstPrompt);
      changed = true;
    }
  }
  // What the session is doing right now, for the tool line on a working row. Last
  // Pre hook wins: tools run in parallel, and the newest one started is the best
  // single answer to "what is it doing". It stays until the session stops working
  // (see setSessionState) — never cleared by a Post hook, which would blank the
  // line while sibling tools are still running.
  // Deliberately not `changed` and never persisted: this is ephemeral runtime
  // state, and `changed` means the tracked-FILE list moved — raising it here would
  // fire a session-meta push and a disk write on every single tool call. Clients
  // pick the line up on their next list read; a restored session isn't running a
  // tool, so there is nothing to restore.
  if (payload.hook_event_name === 'PreToolUse' && payload.tool_name) {
    s.tool = { name: payload.tool_name, file: toolTarget(s, payload.tool_input) };
    s.lastActiveAt = Date.now();
  }
  if (!s.worktree && await trackFsChanges(s, payload, repo)) changed = true;
  // A text edit without a Post must stop shielding its file when the turn ends.
  if (!payload.agent_id && ['Stop', 'TurnInterrupted'].includes(payload.hook_event_name)) {
    s.pendingEdits.clear();
  }
  if (changed) schedulePersist(payload.session_id);
  return changed ? { id: payload.session_id, firstPrompt: s.firstPrompt || '', files: trackedFiles(s) } : null;
}

// Name a session from its first prompt via a one-shot Haiku call, then push
// `session-name` to the renderer.
async function generateSessionName(id, prompt) {
  // ponytail: 2000-char cap is plenty for a title; bump if titles read truncated
  const text = 'Reply with ONLY a 2-4 word title (no quotes, no trailing punctuation) '
    + 'for this coding session:\n\n' + prompt.slice(0, 2000);
  const out = await runHaiku(text);
  if (!out) return;
  const name = out.split('\n').pop().trim().slice(0, 60);
  const s = sessions.get(id);
  if (!name || !s) return;
  s.name = name;
  sendToRenderer('session-name', { id, name });
  persistSession(id);
  // The session now has a title, so its worktree branch can stop being an opaque
  // id. Nothing depends on the old name (the directory is what processes hold).
  if (s.worktree && s.worktreeState === 'ready' && s.branch) {
    const renamed = await renameSessionBranch({ id, branch: s.branch, title: name, main: s.repo || undefined });
    if (renamed && sessions.has(id)) {
      sessions.get(id).branch = renamed;
      persistSession(id);
      broadcastSessions();
    }
  }
}

// The desktop renderer's xterm instance lives as long as the session, so main never
// needed to remember PTY output. A phone does: navigating away from the session
// screen destroys its WebView, and with it the entire scrollback. Keep a bounded tail
// of each live session's output for a reattaching client to replay.
const SCROLLBACK_CHARS = 200_000;

const ptyBatch = createPtyBatcher((id, data) => {
  const s = sessions.get(id);
  if (s) appendScrollback(s, data);
  sendToRenderer('pty-data', { id, data, seq: s ? s.scroll.seq : 0 });
});

function appendScrollback(s, data) {
  const sb = s.scroll;
  sb.seq += 1;
  sb.chunks.push(data);
  sb.chars += data.length;
  // Drop whole chunks off the front. A cut can land mid-escape-sequence, which xterm
  // tolerates — and the next full redraw clears any resulting smear anyway.
  while (sb.chars > SCROLLBACK_CHARS && sb.chunks.length > 1) {
    sb.chars -= sb.chunks.shift().length;
  }
}

// Spawn the Claude PTY for `id` and wire its data/exit streams. `resume` starts
// `claude --resume <id>` (continuing the existing conversation under the same id,
// so hooks keep firing with the same session_id) instead of creating a new one.
async function spawnPty(id, cols, rows, resume) {
  // Spawn in the session's own project folder, not whatever folder is currently
  // open — a session always belongs to the repo it was created in.
  const s = sessions.get(id);
  const family = modelFamily(s && s.model);
  const missingAccount = missingAccountFor(family);
  if (missingAccount) throw new Error(noAccountResult(missingAccount).error);
  let exe;
  let args;
  if (family === 'codex') {
    // A Codex session runs the `codex` binary with its own flag shape: it can't
    // be handed our session id (`?ide=` on the hook URL maps its self-generated
    // one back to ours), takes the model as a flag rather than env, and gets its
    // hooks as `-c` config overrides (see agent-providers.js). Resume uses the
    // agent id the hooks reported; without one there is no conversation to
    // resume, so it starts fresh under the same IDE id.
    exe = await resolveCodex();
    if (s) {
      const resolved = await latestCodexModel(exe, s.model);
      if (resolved !== s.model) {
        s.model = resolved;
        sendToRenderer('session-model', { id, model: resolved });
      }
    }
    args = codexSpawnArgs({
      resume, agentSessionId: s && s.agentSessionId, model: s && s.model,
      effort: s && s.effort, port: hookServer.getHookPort(), ideId: id,
      platform: process.platform, proxyPort: await ensureAccountProxy(),
    });
  } else if (family === 'agy') {
    // agy takes no session id (its conversation id is mapped back through `?ide=`, like
    // Codex), reads hooks from the project's `.agents/hooks.json`, and finds the hook
    // port and IDE session id in its environment (see agy-lib.js).
    exe = await resolveAgy();
    ensureAgyHooks(sessionCwd(s));
    args = agySpawnArgs({ resume, agentSessionId: s && s.agentSessionId, model: s && s.model, effort: s && s.effort });
  } else {
    // The session's reasoning effort is a *launch flag*, not an env var like the model —
    // so it's re-applied here on every spawn, and a session resumed after a restart keeps
    // the effort it was last set to (see agent-effort.js). `auto` passes no flag at all.
    const startArg = resume ? ['--resume', id] : ['--session-id', id];
    exe = await resolveClaude();
    // Every spawn runs as the account active right now; remembering which one lets
    // an account switch find the sessions still running as the old one.
    // Families that bring their own credentials (local models, Evren, DeepSeek) may run
    // with no Claude account; they then use ~/.claude's config but never its login.
    const account = accounts.activeAccount();
    accounts.linkSharedConfig(account);
    if (s) s.accountId = account ? account.id : '';
    ensureFolderTrusted(sessionCwd(s), account ? account.configDir : null);
    args = [...startArg, ...effortArgs(s && s.effort), ...chatgptModelArgs(s && s.model), '--settings', hookServer.hooksSettings(id)];
  }
  // An Ollama model routes the CLI through the local proxy; a Claude model through
  // the account proxy; a Codex model adds nothing. Computed before the spawn
  // because either may start a server (async).
  const route = runsOwnArgv(family) ? {} : {
    ...(await accountProxyRoute(s, { ...sessionEnv(s), ...accountEnvFor(s) }, s && accounts.accountById(s.accountId)?.configDir)),
    ...(await ollamaRoute(s)),
    ...(await evrenRoute(s)),
  };
  const p = pty.spawn(exe, args, {
    name: PTY_TERM_NAME,
    cols: cols || 80,
    rows: rows || 24,
    // Home as the last resort: with no project open yet, a null cwd would crash the spawn.
    cwd: sessionCwd(s) || require('os').homedir(),
    // Re-apply the session's model choice on resume too, so a restored session
    // keeps running the model it was created with. `route` overrides ANTHROPIC_MODEL
    // (bare name) and adds the base-url/auth for an Ollama session. A Codex spawn
    // needs neither — its model rides on the argv above — so it gets the plain
    // cleaned env.
    env: terminalEnv(family === 'agy' ? agySpawnEnv({ ...cleanEnv(process.env), ...agySpawnAccountEnv(), ...agyProxyEnv(await ensureAccountProxy()) }, id, hookServer.getHookPort()) : family === 'codex' ? cleanEnv(process.env) : withoutKeyForEvren(family, { ...sessionEnv(s), ...accountEnvFor(s), ...route })),
  });
  // A fresh PTY draws its own screen from scratch, so anything retained from a
  // previous run of this session is stale — start the tail empty on every spawn.
  if (s) s.scroll = { chunks: [], chars: 0, seq: 0 };
  const exited = new Promise((resolve) => { p.onExit(resolve); });
  if (s) s.ptyExited = exited; // awaited before a worktree is deleted
  chat.ptyStarted(id); // start tailing the transcript this run appends to
  p.onData((data) => {
    if (s) { s.sawData = true; s.lastDataAt = Date.now(); }
    // Coalesced (pty-batch.js): the TUI repaints continuously, and per-chunk IPC
    // was a real typing-latency tax with many working sessions. Scrollback is
    // appended at flush time so its seq counts the batches actually sent,
    // keeping reattach replay consistent.
    ptyBatch.push(id, data);
  });
  p.onExit(() => {
    ptyBatch.flushId(id); // deliver the tail output before the teardown broadcasts land
    const s = sessions.get(id);
    // This is a respawn's *predecessor* dying: a Codex model/effort switch killed it on
    // purpose and a replacement is landing under the same id (`s.pty` is null mid-flight,
    // then the new PTY — either way it isn't `p`). Everything below belongs to the
    // successor: `ptyStopped`/`clearTracking` are keyed by session id, so running them
    // here would stop the *new* run's transcript tail, and the teardown would delete a
    // session that is already alive again.
    //
    // The flag is cleared *here*, on the exit itself, rather than when the new spawn
    // returned. That timing is the whole bug: the old conpty's exit reliably lands after
    // the replacement is already running on Windows, so a flag cleared by then let this
    // handler delete the live session out from under the switch. Identity is the backstop
    // — if this exit somehow never arrives, a later real exit of the *current* PTY still
    // tears down normally rather than being swallowed forever.
    if (s && s.respawning && s.pty !== p) { s.respawning = false; return; }
    chat.ptyStopped(id);
    // The PTY dying takes every agent (main + subagents) down with it, however it
    // died — exit, archive, or close — so the hook server's subagent bookkeeping
    // for this session is stale either way.
    hookServer.clearTracking(id);
    // A suspend (archive) kills the PTY on purpose but keeps the entry and its
    // tracked-file state alive for a later resume — don't tear it down here.
    if (s && s.suspended) return;
    releaseRepoWatch(s);
    sessions.delete(id);
    syncKeepAwake();
    // The session is gone from the map — release its chat state (watcher, retained
    // messages, transcript path) too, or it leaks for the process lifetime.
    chat.forget(id);
    // A non-persistable session that just exited is an empty husk — most often a
    // `claude --resume <id>` that failed with "No conversation found". Delete its
    // file so it doesn't come back on the next launch.
    if (s && !isSessionPersistable(s)) removeSessionFile(id);
    sendToRenderer('status', { id, state: 'completed' });
    // The list just changed shape (a row vanished): every client reconciles against
    // main, so it must hear about it. Without this the desktop and every phone keep
    // showing the dead session as a live row until some unrelated event refetches.
    broadcastSessions();
  });
  return p;
}

// The UI-facing view of every session. Only these fields are sent; the tracked-file
// list drives the per-session commit button immediately, before the session is even
// resumed. `live` says whether the Claude process is running right now, so a client
// rebuilding a row knows whether to attach a terminal or a "restore me" placeholder.
// The fields every client-facing row carries. Both the desktop's full list and the
// phone's page derive from this one shaper, so a new field can't land on one view and
// silently desync the other — the phone page differs only by omitting `files`.
function baseRow(id, s) {
  const { added, removed } = sessionDiffStat(s);
  return {
    id, repo: s.repo || '', firstPrompt: s.firstPrompt || '', name: s.name || '',
    archived: !!s.archived, state: s.state || 'idle', model: s.model || '',
    effort: s.effort || '', live: !!s.pty,
    startedAt: s.startedAt || 0, lastActiveAt: s.lastActiveAt || 0,
    // Only meaningful while `state === 'working'`; cleared the moment it isn't.
    tool: s.tool || null,
    added, removed,
    // Worktree sessions: the tree they run in, the branch they'll merge back, and
    // where that tree is in its lifecycle ('' for an ordinary session). The
    // renderer needs all four to swap Commit for Merge and to follow the session's
    // tree when it is selected.
    worktree: s.worktree || '', branch: s.branch || '', baseBranch: s.baseBranch || '',
    worktreeState: s.worktreeState || '',
  };
}

// Line counts across every file the session text-edited. Free to compute (the ops
// are in memory) but not free to call carelessly: this runs per row, and the phone
// polls its page, so keep it O(ops) — see the accuracy caveats on diffStat.
function sessionDiffStat(s) {
  // A worktree session tracks no edits at all — its badge comes from the git diff
  // of its tree against the base branch, computed by session-diff-stat and cached
  // here so a row rebuilt from the list still shows the last known numbers.
  if (s.worktree) return s.wtStat || { added: 0, removed: 0 };
  // Ops parked on disk (offloadEdits) can't have moved since the stat was taken.
  if (isUnloaded(s.edits) && s.diffStatMemo) return s.diffStatMemo;
  // Memoized on (files, total ops): every list broadcast and phone page poll runs
  // this per row, and only an edit landing or a commit forgetting files moves it.
  let ops = 0;
  for (const a of s.edits.values()) ops += a.length;
  const key = `${s.edits.size}:${ops}`;
  if (s.diffStatKey === key) return s.diffStatMemo;
  let added = 0, removed = 0;
  for (const opsList of s.edits.values()) {
    const d = diffStat(opsList);
    added += d.added;
    removed += d.removed;
  }
  s.diffStatKey = key;
  s.diffStatMemo = { added, removed };
  return s.diffStatMemo;
}

function sessionList() {
  return [...sessions].map(([id, s]) => ({ ...baseRow(id, s), fileCount: trackedFileCount(s) }));
}

// Main owns the session set; every client (the desktop renderer and any paired
// phone) is a view of it. Whenever the set or a session's archived/live-ness
// changes — created, archived, restored, deleted, evicted — push the whole list so
// each client reconciles against it. Without this a change made on one client is
// invisible to the other. Per-session churn (status dots, names, tracked files) has
// its own narrower events; this one is only for list-shape changes.
function broadcastSessions() {
  sendToRenderer('sessions-changed', sessionList());
}

// Return the restored sessions so the renderer can rebuild its list on startup.
bridge.handle('get-sessions', guard('reading saved sessions', () => {
  // The renderer is alive by the time it asks for the list, so flush any errors
  // queued during the pre-renderer startup load (e.g. a corrupt sessions.json).
  flushSessionErrors();
  return sessionList();
}, []));

// One page of the session list, filtered by tab and an optional search query and
// scoped to the open project. This is what a phone uses instead of `get-sessions`:
// an archive of hundreds of sessions is never worth shipping in full to render a
// screenful. Rows are deliberately slimmer than sessionList()'s — no tracked-file
// array, which is the bulk of a row and which a phone's list doesn't draw.
function sessionRow([id, s]) {
  return baseRow(id, s);
}

const NO_SESSIONS = { items: [], total: 0, counts: { active: 0, archived: 0, all: 0 } };

bridge.handle('query-sessions', guard('reading saved sessions', (_e, opts) => {
  flushSessionErrors();
  const repo = getMainRepoPath();
  if (!repo) return NO_SESSIONS; // no project open: nothing to list
  const rows = [...sessions].map(sessionRow).filter((s) => s.repo === repo);
  return querySessions(rows, opts || {});
}, NO_SESSIONS));

// The retained output of a live session, for a client attaching a terminal that has
// no history of its own (a phone reopening the session screen). `seq` is the number
// of the last chunk in `data`: live `pty-data` carries the same counter, so the
// client can drop the chunks that raced the snapshot instead of printing them twice.
bridge.handle('session-scrollback', guard('reading session output', (_e, id) => {
  const s = sessions.get(id);
  if (!s || !s.scroll) return { data: '', seq: 0 };
  return { data: s.scroll.chunks.join(''), seq: s.scroll.seq };
}, { data: '', seq: 0 }));

// Availability gate: is the Claude Code CLI installed? The renderer calls this on
// every launch and guides the user through installing it before any session can
// spawn (see claude-setup.js). The platform-specific install commands ride along
// so the renderer needs no OS logic.
bridge.handle('check-claude', async () => ({ ...await claudeAvailable(), guide: installGuide() }));

// Same probe for the Codex CLI, plus its login state — but this one gates only
// the optional Codex setup dialog shown when the user picks a codex: model
// (see src/renderer/codex-setup.js); it never blocks the app.
bridge.handle('check-agy', async () => agyAvailable());

bridge.handle('check-codex', async () => {
  const avail = await codexAvailable();
  const loggedIn = avail.installed ? await codexLoggedIn() : false;
  return { ...avail, loggedIn, guide: codexInstallGuide() };
});

// Remaining subscription usage (5h + weekly rolling windows) for the toolbar
// meter, routed to whichever provider the active session uses ('claude', 'codex',
// or 'agy'). Polled ~once every 30s by the renderer; null when unavailable so the
// meter stays hidden.
bridge.handle('get-usage', async (_e, provider = 'claude') => {
  try {
    if (provider === 'codex') return await activeCodexUsage();
    if (provider === 'agy') return await activeAgyUsage();
    if (provider !== 'claude') return null;
    // An API-key account reads its spending limit instead (null without one).
    const account = accounts.activeAccount();
    return account ? await accounts.accountUsage(account) : null;
  } catch { return null; }
});

// Settings â†’ General â†’ per-session token meter on/off. The renderer pushes the
// saved value on startup and whenever it changes; it gates whether the next
// spawned session gets a statusLine (live sessions keep what they spawned with).
bridge.on('set-statusline-enabled', (_e, on) => statusline.setEnabled(on));
// Settings → General → "Track every tool call". Same push-and-apply-at-spawn
// shape as the token meter: off narrows the next session's tool hooks.
bridge.on('set-tool-hooks-enabled', (_e, on) => hookServer.setDetailedToolHooks(on));

// Forget a session whose creation failed, so no dead row or file stays behind.
function dropFailedSession(id) {
  releaseRepoWatch(sessions.get(id));
  sessions.delete(id);
  syncKeepAwake();
  chat.forget(id);
  removeSessionFile(id);
  broadcastSessions();
}

// Wait, within reason, for a stopped session's process to be gone: until then
// Windows keeps its working directory locked.
const PTY_EXIT_TIMEOUT_MS = 10000;
async function waitForPtyExit(s) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(resolve, PTY_EXIT_TIMEOUT_MS); });
  const exited = Promise.resolve(s.spawning).catch(() => {}).then(() => s.ptyExited);
  await Promise.race([exited, timeout]);
  clearTimeout(timer);
}

// Delete a closed session's worktree and branch once its process has let go of it.
// A failure is shown to the user: the session's row is already gone, so nothing else
// would tell them a checkout was left on disk. Returns whether the directory is gone.
async function discardWorktree(s) {
  const { repo, worktree, branch } = s;
  if (!worktree) return true;
  await s.parking; // archiving may still be deleting this same folder
  if (getRepoPath() === worktree) setActiveWorktree(null); // its watchers hold the folder open
  await waitForPtyExit(s);
  const r = await removeWorktree({ dir: worktree, branch, deleteBranch: true, main: repo || undefined });
  statusScans.delete(worktree);
  if (!r.ok) reportSessionError('removing a session worktree', `Could not delete ${worktree}. Close anything still using it and delete the folder by hand.\n\n${r.stderr || ''}`);
  return r.ok;
}

// Archiving deletes the worktree folder (the default; see cleanupMode) and keeps the
// branch, with anything uncommitted saved onto it first. Runs behind the archive,
// which has already returned: `s.parking` is what a restore or delete waits on.
function parkWorktree(id) {
  const s = sessions.get(id);
  if (!s || !s.worktree || s.parking || cleanupMode(readStore()) !== 'archive') return;
  s.parking = deleteArchivedTree(id, s)
    .catch((err) => reportSessionError('removing an archived session worktree', err))
    .finally(() => { s.parking = null; });
}

async function deleteArchivedTree(id, s) {
  await waitForPtyExit(s);
  const stillArchived = () => sessions.get(id) === s && s.archived;
  if (!stillArchived() || s.worktreeState !== 'ready') return;
  const saved = await snapshotWorktree({ dir: s.worktree, branch: s.branch, title: s.name });
  if (!saved.ok) throw new Error(`The worktree was kept because its changes could not be saved to its branch: ${s.worktree}\n\n${saved.stderr || ''}`);
  s.archiveCommit = saved.commit;
  // Marked before the first file goes: a half-deleted tree must never be taken for
  // the session's work. Restoring clears any leftovers and rebuilds from the branch.
  s.worktreeState = 'removed';
  await persistSession(id);
  if (getRepoPath() === s.worktree) setActiveWorktree(null); // its watchers hold the folder open
  broadcastSessions();
  const r = await removeWorktree({ dir: s.worktree, main: s.repo || undefined });
  statusScans.delete(s.worktree);
  if (!r.ok) throw new Error(`Could not fully delete ${s.worktree}. The session's work is safe on branch ${s.branch}. Close anything still using the folder and delete it by hand.\n\n${r.stderr || ''}`);
}

// Respawn a stopped session's CLI, first rebuilding a worktree that archiving deleted.
// Resolves to null when the session was archived again or closed meanwhile.
async function respawnStopped(id, s, cols, rows) {
  await s.parking;
  if (s.worktreeState === 'removed') {
    if (sessions.get(id) !== s || s.suspended) return null;
    const skip = getProjectSettings(s.repo).worktreeSkip || [];
    const r = await restoreWorktree({
      id, main: s.repo, dir: s.worktree, branch: s.branch, commit: s.archiveCommit, skip, onProgress: emitProgress,
    });
    if (!r.ok) {
      s.suspended = true;
      s.archived = true;
      persistSession(id);
      broadcastSessions();
      throw Object.assign(new Error(r.stderr || 'The worktree could not be restored'), { worktreeRestore: true, canceled: !!r.canceled });
    }
    s.worktreeState = 'ready';
    s.archiveCommit = '';
    await persistSession(id);
    // Archived again while the folder was being rebuilt: that archive found nothing
    // to delete yet, so its cleanup is owed now.
    if (sessions.get(id) === s && s.archived) parkWorktree(id);
  }
  if (sessions.get(id) !== s || s.suspended) return null;
  return spawnPty(id, cols, rows, true);
}

bridge.handle('new-session', guard('creating a session', async (_e, { cols, rows, model: requestedModel, subagentModel, effort, forceMainTree }) => {
  const id = crypto.randomUUID();
  // A GPT pick runs on the route Settings chooses (Codex CLI by default, or Claude
  // Code), whichever form the client sent — the phone may not know the setting.
  const model = gptModelIdForRoute(requestedModel, isGptViaClaudeCode(readStore()));
  // The renderer asks for a sign-in first; this catches the phone and any other caller.
  const missingAccount = missingAccountFor(modelFamily(model));
  if (missingAccount) return noAccountResult(missingAccount);
  // The PROJECT, never the active tree: a session created while a worktree
  // session is selected still belongs to the project, and `repo` is what the
  // session list filters on and what per-project settings key on. Where the
  // session actually runs is `worktree` (see sessionCwd).
  const repo = getMainRepoPath();
  // Create the entry before spawning so spawnPty resolves the session's cwd to its
  // own repo. `model`/`subagentModel` are the per-session agent choice (see
  // sessionEnv); stored on the record so they survive archive/resume and a restart.
  // `effort` is the level the client last picked, carried over so a new session starts
  // where the user left off. defaultEffortFor clamps it to the family's ladder (a
  // remembered `max` isn't reachable on Codex) and supplies a real level when nothing
  // is remembered — a session never starts at a level its badge can't name.
  sessions.set(id, { pty: null, repo, edits: new Map(), fileOps: new Map(), preStatus: null, turnStatus: null, fsInFlight: 0, pendingEdits: new Map(), firstPrompt: '', name: '', archived: false, state: 'idle', suspended: false, model: model || '', subagentModel: subagentModel || '', effort: defaultEffortFor(modelFamily(model), effort), agentSessionId: '', startedAt: Date.now(), lastActiveAt: Date.now(), tool: null, worktree: '', branch: '', baseBranch: '', worktreeState: '', turnEndedAt: 0, unwatch: null, _seq: seqCounter++ });
  // Worktree mode is read from main's own store, not from a client-supplied flag:
  // a stale renderer (or a phone that hasn't seen the toggle) must not decide
  // which kind of session this is. `forceMainTree` is the one deliberate override
  // — the merge-conflict hand-off needs a session in the main tree.
  const useWorktree = !forceMainTree && !!(repo && getProjectSettings(repo).useWorktrees);
  if (useWorktree) {
    const skip = getProjectSettings(repo).worktreeSkip || [];
    const r = await createWorktree({ id, skip, onProgress: emitProgress }).catch((err) => { dropFailedSession(id); throw err; });
    const s = sessions.get(id);
    if (!s) { // closed while the copy ran
      if (r.ok) await discardWorktree({ repo, worktree: r.worktree, branch: r.branch });
      return { id, canceled: true };
    }
    if (!r.ok) {
      // Never silently fall back to a main-tree session: the whole point of the
      // mode is isolation, and a session that quietly isn't isolated is worse
      // than none. The client reports the reason and offers to retry plainly.
      dropFailedSession(id);
      return { error: r.stderr || r.code, code: r.code };
    }
    s.worktree = r.worktree;
    s.branch = r.branch;
    s.baseBranch = r.baseBranch;
    s.worktreeState = 'ready';
  }
  const starting = sessions.get(id);
  starting.spawning = spawnPty(id, cols, rows, false);
  let p;
  try {
    p = await starting.spawning;
  } catch (err) {
    // Nothing ran, so nothing can be lost: undo the entry and the worktree made for it.
    if (sessions.get(id) === starting) dropFailedSession(id);
    if (!starting.keepWorktree) await discardWorktree(starting);
    throw err;
  } finally {
    starting.spawning = null;
  }
  const created = sessions.get(id);
  if (!created || created.suspended) {
    try { p.kill(); } catch { /* already gone */ }
    if (!created && !starting.keepWorktree) await discardWorktree(starting);
    if (created) parkWorktree(id);
    return { id, canceled: true };
  }
  created.pty = p;
  persistSession(id);
  broadcastSessions();
  // `effort` rides back so the creating client's badge opens on the level the session
  // actually spawned at: the clamp is decided here, and the sessions-changed
  // broadcast only builds rows the client doesn't have yet — it never re-reads them
  // onto a row this call is about to create.
  return {
    id, repo, model: created.model, effort: created.effort,
    // The tree this session ended up in, so the client can draw it as a worktree
    // session (Merge instead of Commit) without waiting for the next list push.
    worktree: created.worktree || '', branch: created.branch || '', worktreeState: created.worktreeState || '',
  };
}, (err) => ({ error: err && err.message ? err.message : String(err) })));

// Which of `ids` still own a background terminal or Monitor under their agent
// process. The bulk clean skips these: archiving kills the CLI and the background
// work with it. One process listing serves every id. If the listing fails, every
// live session is reported busy so the clean errs on keeping them.
async function sessionsWithBackgroundWork(ids) {
  const live = ids
    .map((id) => ({ id, pid: sessions.get(id)?.pty?.pid }))
    .filter((entry) => Number.isInteger(entry.pid));
  if (!live.length) return [];
  const { file, args } = processListCommand(process.platform);
  let processes;
  try {
    const { stdout } = await execFileAsync(file, args, { windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    processes = parseProcessList(stdout);
  } catch {
    return live.map((entry) => entry.id);
  }
  return live.filter((entry) => hasBackgroundWork(processes, entry.pid)).map((entry) => entry.id);
}

// Archive: kill the Claude process to free resources but keep the session entry
// (and all its tracked-file state) so it can resume under the same id. Callers
// broadcast, so a bulk archive pushes the list once rather than per session.
function archiveSession(id) {
  const s = sessions.get(id);
  if (!s) return false;
  s.suspended = true;
  s.archived = true;
  // Archiving stops the agent: a session that was actively working can't keep
  // running, so reflect it as interrupted (red) — same rule app-close uses
  // (persistedState). A session merely paused for input, and the settled states
  // (completed/pushed/idle), pass through as their green/settled colour.
  const stopped = persistedState(s.state);
  if (stopped !== s.state) sendToRenderer('status', { id, state: stopped });
  setSessionState(id, stopped);
  if (s.pty) { try { s.pty.kill(); } catch { /* already gone */ } s.pty = null; }
  releaseArchivedMemory(id, s);
  persistSession(id); // writes the record, then parks its edit ops on disk (offloadEdits)
  parkWorktree(id);
  return true;
}

// An archived session should cost disk, not RAM: drop everything only a running
// session uses. The repo watcher, the turn baselines (snapshots that can hold file
// text), the PTY scrollback tail and the chat's retained messages are all rebuilt
// from scratch when the session is resumed. A pending debounced save is folded into
// the immediate one so it can't fire later and read the ops back in.
function releaseArchivedMemory(id, s) {
  releaseRepoWatch(s);
  s.preStatus = null;
  s.turnStatus = null;
  // Emptied rather than nulled: the killed PTY's last output can still flush into it.
  if (s.scroll) s.scroll = { chunks: [], chars: 0, seq: s.scroll.seq };
  chat.release(id);
  if (persistTimers.has(id)) { clearTimeout(persistTimers.get(id)); persistTimers.delete(id); }
}

bridge.on('suspend-session', guardOn('archiving a session', (_e, { id }) => {
  if (archiveSession(id)) broadcastSessions();
}));

// The "clean" button (desktop sidebar and phone alike): archive every session of
// the open project that isn't busy and has no background work running. Decided
// here, against main's own state, so both clients clean exactly the same set.
// The state is re-checked after the process listing, since a session may have
// started working (or been archived) while it ran.
bridge.handle('archive-idle-sessions', guard('archiving idle sessions', async () => {
  const repo = getMainRepoPath();
  if (!repo) return { archived: 0 };
  const rows = () => [...sessions].map(([id, s]) => ({ id, repo: s.repo, archived: s.archived, state: s.state }));
  const candidates = idleSessionIds(rows(), repo);
  if (!candidates.length) return { archived: 0 };
  const withBackgroundWork = new Set(await sessionsWithBackgroundWork(candidates));
  const stillIdle = new Set(idleSessionIds(rows(), repo));
  let archived = 0;
  for (const id of candidates) {
    if (!stillIdle.has(id) || withBackgroundWork.has(id)) continue;
    if (archiveSession(id)) archived++;
  }
  if (archived) broadcastSessions();
  return { archived };
}, { archived: 0 }));

// The "delete archived" button: permanently remove every archived session of the open
// project. A worktree session whose branch holds unmerged work or a dirty tree is
// KEPT (never silently thrown away, as with a single close); only clean ones go.
// The renderer asks the user to approve before calling this.
async function deleteArchivedSession(id) {
  const s = sessions.get(id);
  await s.parking;
  const { repo, worktree, branch, baseBranch } = s;
  if (!worktree || keepsTreeOnDelete(s)) { destroySession(id, { broadcast: false }); return true; }
  const st = await worktreeStatus({ dir: worktree, branch, baseBranch, main: repo || undefined });
  if (holdsWork(st)) return false;
  destroySession(id, { broadcast: false });
  await discardWorktree(s);
  return true;
}

bridge.handle('delete-archived-sessions', guard('deleting archived sessions', async () => {
  const repo = getMainRepoPath();
  if (!repo) return { deleted: 0, kept: 0 };
  const rows = [...sessions].map(([id, s]) => ({ id, repo: s.repo, archived: s.archived }));
  let deleted = 0;
  let kept = 0;
  for (const id of archivedSessionIds(rows, repo)) {
    // Re-check: the session may have been restored while an earlier one was removed.
    if (!sessions.get(id)?.archived) continue;
    if (await deleteArchivedSession(id)) deleted++; else kept++;
  }
  if (deleted) broadcastSessions();
  return { deleted, kept };
}, { deleted: 0, kept: 0 }));

// The "continue" button: type "continue" into every interrupted session of the open
// project. A session restored from disk has no PTY yet, so it is resumed first and
// the prompt waits for the resumed CLI to finish repainting (as after an account move).
const CONTINUE_INTERRUPTED_PROMPT = 'continue';
// Each resume boots a whole CLI process; after a restart there can be a dozen red
// sessions, and starting them all at once stalls main and the machine alike.
const continueResumeLimiter = createLimiter(3);

bridge.handle('continue-interrupted-sessions', guard('continuing interrupted sessions', async () => {
  const repo = getMainRepoPath();
  if (!repo) return { continued: 0 };
  const rows = [...sessions].map(([id, s]) => ({ id, repo: s.repo, archived: s.archived, state: s.state }));
  const ids = interruptedSessionIds(rows, repo);
  const results = await Promise.all(ids.map((id) => continueInterruptedSession(id).catch((err) => {
    reportSessionError('continuing an interrupted session', err);
    return false;
  })));
  return { continued: results.filter(Boolean).length };
}, { continued: 0 }));

function continueInterruptedSession(id) {
  return typePromptIntoSession(id, CONTINUE_INTERRUPTED_PROMPT);
}

// The sidebar's "send to sessions" button: type the same prompt into each chosen
// session. The renderer picks the ids from its filter; archived ones are skipped
// here so a stale pick can't silently un-archive a session.
bridge.handle('send-prompt-to-sessions', guard('sending a prompt to sessions', async (_e, { ids, text } = {}) => {
  const prompt = typeof text === 'string' ? text.trim() : '';
  if (!prompt || !Array.isArray(ids)) return { sent: 0 };
  const targets = ids.filter((id) => sessions.has(id) && !sessions.get(id).archived);
  const results = await Promise.all(targets.map((id) => typePromptIntoSession(id, prompt).catch((err) => {
    reportSessionError('sending a prompt to a session', err);
    return false;
  })));
  return { sent: results.filter(Boolean).length };
}, { sent: 0 }));

// Type `text` + a delayed Enter into a session. One restored from disk has no PTY
// yet, so it is resumed first and the prompt waits for the resumed TUI to settle.
async function typePromptIntoSession(id, text) {
  const s = sessions.get(id);
  if (!s) return false;
  if (!s.pty) {
    const resumedAt = Date.now();
    const ready = await continueResumeLimiter(async () => (
      await resumeStoppedSession(id) && waitUntilResumed(id, resumedAt)
    ));
    if (!ready) return false;
  } else {
    await waitForTui(s);
  }
  if (!s.pty) return false;
  s.pty.write(text);
  await new Promise((r) => setTimeout(r, ENTER_DELAY_MS));
  if (!s.pty) return false;
  s.pty.write('\r');
  return true;
}

// Spawn the PTY of a session that has none (restored from disk), sharing an in-flight
// spawn the same way resume-session does. Its terminal is sized later by the renderer.
async function resumeStoppedSession(id) {
  const s = sessions.get(id);
  if (!s) return false;
  if (s.spawning) { await s.spawning; return !!s.pty; }
  if (missingAccountFor(modelFamily(s.model))) return false; // checked before the record changes
  s.suspended = false;
  s.archived = false;
  if (s.edits instanceof DiskBackedMap) s.edits.pin();
  s.spawning = respawnStopped(id, s);
  let p;
  try {
    p = await s.spawning;
  } finally {
    s.spawning = null;
  }
  const cur = sessions.get(id);
  if (!cur || cur.suspended) {
    try { p.kill(); } catch { /* already gone */ }
    return false;
  }
  cur.pty = p;
  persistSession(id);
  broadcastSessions();
  return !!cur.pty;
}

async function waitUntilResumed(id, resumedAt) {
  const deadline = Date.now() + RESUME_READY_TIMEOUT_MS;
  for (;;) {
    const cur = sessions.get(id);
    if (!cur || !cur.pty || cur.suspended || Date.now() > deadline) return false;
    if (cur.lastDataAt > resumedAt && Date.now() - cur.lastDataAt >= RESUME_QUIET_MS) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
}

// Restore: respawn the PTY (resuming the same Claude conversation) for an entry
// that was suspended; its edits/fileOps continue accumulating against the same id.
bridge.handle('resume-session', guard('restoring a session', async (_e, { id, cols, rows }) => {
  const s = sessions.get(id);
  if (!s) return { ok: false };
  // Already running: two clients can ask at once (a phone opening the session while
  // the desktop selects its row), and a client's view of "is it live" is a moment
  // stale by the time it arrives. Spawning a second PTY here would strand the first
  // one — an orphaned claude process nothing can reach or kill.
  if (s.pty) return { ok: true, repo: getRepoPath() };
  // The `s.pty` guard alone is not enough: `spawnPty` awaits (resolving the claude
  // binary), so two concurrent resumes both pass the guard before either assigns
  // `s.pty`. Dedupe on the in-flight promise instead — set SYNCHRONOUSLY, so the
  // second caller joins the first spawn rather than starting its own.
  if (s.spawning) { await s.spawning; return { ok: !!s.pty, repo: getRepoPath() }; }
  // Checked before the record changes, so a refused resume leaves the session archived.
  const missingAccount = missingAccountFor(modelFamily(s.model));
  if (missingAccount) return { ok: false, ...noAccountResult(missingAccount) };
  s.suspended = false;
  s.archived = false;
  if (s.edits instanceof DiskBackedMap) s.edits.pin();
  s.spawning = respawnStopped(id, s, cols, rows);
  let p;
  try {
    p = await s.spawning;
  } catch (err) {
    if (!err.worktreeRestore) throw err;
    if (!err.canceled) reportSessionError('restoring a session worktree', err);
    return { ok: false, restoreFailed: true };
  } finally {
    s.spawning = null;
  }
  const cur = sessions.get(id);
  if (!cur || cur.suspended) {
    try { p.kill(); } catch { /* already gone */ }
    return { ok: false, repo: getRepoPath() };
  }
  cur.pty = p;
  persistSession(id);
  broadcastSessions();
  return { ok: true, repo: getRepoPath() };
}, { ok: false }));

// Change a session's model. Originally fixed at spawn
// (ANTHROPIC_MODEL via sessionEnv), the model can now be retargeted live — the
// record is updated so it survives archive/resume and a restart (spawnPty re-applies
// it), and if the PTY is live we drive the CLI's own `/model <id>` slash command so
// the running session switches immediately. `default` maps to `/model default` (reset
// to the CLI default). The renderer owns the list of valid ids.
//
// The change is pushed back out because either client can make it (the desktop's badge
// menu, or the phone's chat sheet) and both draw it: without the push, a switch made on
// one leaves the other showing the model the session is no longer running.
// Restart a session's PTY in place (same id, resumed conversation) so a change
// that only a fresh spawn can apply — a Codex model switch, whose
// values ride on the argv — takes effect immediately. `respawning` makes the
// dying PTY's onExit skip teardown (see spawnPty).
function respawnSession(id, s, context) {
  // Without an account the replacement couldn't spawn: keep the running one instead.
  if (missingAccountFor(modelFamily(s.model))) return;
  const cols = s.pty.cols; const rows = s.pty.rows;
  s.respawning = true;
  try { s.pty.kill(); } catch { /* already gone */ }
  s.pty = null;
  spawnPty(id, cols, rows, true)
    .then((p) => {
      const cur = sessions.get(id);
      if (!cur || cur.suspended) {
        try { p.kill(); } catch { /* already gone */ }
        return;
      }
      cur.pty = p;
    })
    .catch((err) => {
      // The replacement never arrived, so no predecessor exit will come along to clear
      // the flag (see spawnPty's onExit) — do it here, or this session could never be
      // torn down again.
      const cur = sessions.get(id);
      if (cur) cur.respawning = false;
      reportSessionError(context, err);
    });
}

bridge.on('set-session-model', guardOn('changing session model', (_e, { id, model }) => {
  const s = sessions.get(id);
  if (!s) return;
  const chosen = typeof model === 'string' ? model.trim() : '';
  if (!chosen || chosen === s.model) return;
  // The family lock: a session may only move within its CLI family — Claude to
  // Claude, Codex to Codex — and a local (ollama:) session keeps its model for
  // life. The menus hide cross-family rows; this is the backstop for a stale or
  // remote client (see agent-providers.canSwitchModel).
  if (!canSwitchModel(s.model, chosen)) return;
  s.model = chosen;
  persistSession(id);
  if (s.pty && modelFamily(chosen) === 'agy') {
    // Antigravity supports `/model <id>` at runtime, so switch in place without
    // killing the PTY or losing the user's draft / terminal scrollback.
    s.pty.write(agySlashCommand(`/model ${agyModelWithEffort(chosen, s.effort)}`));
  } else if (s.pty && runsOwnArgv(modelFamily(chosen))) {
    // Codex takes its model as a spawn flag and its TUI picker isn't scriptable —
    // so a live switch is a respawn: `codex resume <agent id> --model <new>`
    // continues the same conversation under the new model.
    respawnSession(id, s, 'respawning for model switch');
  } else if (s.pty) {
    // Type the CLI's own slash command, the same way the user would. It waits in the
    // composer queue until the current turn ends, so a switch made mid-run lands when
    // the agent stops rather than at once — the deliberate trade for not scripting the
    // TUI's picker with keystrokes, which broke whenever the picker's layout moved.
    s.pty.write(draftSafeSlashCommand(`/model ${chosen}`));
  }
  sendToRenderer('session-model', { id, model: chosen });
}));

// Change a session's reasoning effort — the same two-place story as the model above,
// but the spawn half is a CLI flag rather than an env var (see agent-effort.js). An
// unknown level is dropped rather than typed: `/effort gpt` would land in the TUI as a
// prompt, and `--effort gpt` on the next resume wouldn't start at all. There is no
// "clear it" value — every level the menu offers is a real one.
bridge.on('set-session-effort', guardOn('changing session effort', (_e, { id, effort }) => {
  const s = sessions.get(id);
  if (!s) return;
  const chosen = typeof effort === 'string' ? effort.trim().toLowerCase() : '';
  if (modelFamily(s.model) === 'agy') {
    // Antigravity supports `/effort <level>` at runtime, so switch in place without
    // killing the PTY or losing the user's draft / terminal scrollback.
    if (!codexEffortValue(chosen) || chosen === s.effort) return;
    s.effort = chosen;
    persistSession(id);
    if (s.pty) s.pty.write(agySlashCommand(`/effort ${chosen}`));
    sendToRenderer('session-effort', { id, effort: chosen });
    return;
  }
  if (modelFamily(s.model) === 'codex') {
    if (!codexEffortValue(chosen) || chosen === s.effort) return;
    // Native reasoning shortcuts leave the composer's draft, cursor and attachments in place.
    if (s.pty) s.pty.write(codexEffortKeys(s.effort, chosen));
    s.effort = chosen;
    persistSession(id);
    sendToRenderer('session-effort', { id, effort: chosen });
    return;
  }
  if (!cleanEffort(chosen)) return;
  s.effort = chosen;
  persistSession(id);
  // Same as the model above: type the command and let it queue behind the current turn.
  if (s.pty) s.pty.write(draftSafeSlashCommand(`/effort ${chosen}`));
  sendToRenderer('session-effort', { id, effort: chosen });
}));

bridge.on('pty-input', guardOn('writing to a session', (_e, { id, data }) => {
  const s = sessions.get(id);
  if (!s || !s.pty) return;
  hookServer.checkInterruptInput(id, data);
  s.pty.write(data);
  // agy has no UserPromptSubmit hook, so a session whose hooks haven't reported yet
  // (or never do) would look like an empty husk and vanish on restart. Submitting a
  // prompt is itself proof there's a conversation worth keeping.
  if (!s.prompted && modelFamily(s.model) === 'agy' && /[\r\n]/.test(data)) {
    s.prompted = true;
    persistSession(id);
  }
  // Track a `/model <id>` or `/effort <level>` typed straight into the chat (the menus
  // write via set-session-model / set-session-effort, which bypass this handler, so
  // there's no echo to double-count). Codex sessions are skipped: their `/model`
  // opens a TUI picker whose outcome we can't read, so a typed command there would
  // desync the badge from what the CLI actually switched to.
  const cmd = runsOwnArgv(modelFamily(s.model)) ? { buf: '' } : feedSessionCommand(s.cmdInputBuf || '', data);
  s.cmdInputBuf = cmd.buf;
  if (cmd.model && cmd.model !== s.model) {
    s.model = cmd.model;
    persistSession(id);
    // `typed` says this came from the keyboard at the desktop's own terminal, which is
    // the only origin that also re-points the desktop's *next new session* at that model
    // (see onSessionModel). A switch made from a phone must not: it is a choice about
    // one session, made on another device, and the desktop's default is not the phone's
    // to move.
    sendToRenderer('session-model', { id, model: cmd.model, typed: true });
  }
  if (cmd.effort && cmd.effort !== s.effort) {
    s.effort = cmd.effort;
    persistSession(id);
    sendToRenderer('session-effort', { id, effort: cmd.effort });
  }
}));
// Send a chat message to the session: type it into the TUI, then submit.
//
// The phone has no terminal, so this is the one way it speaks to Claude — and it
// can't just write `text + '\r'`. The TUI ingests a multi-line paste over several
// ticks, and an Enter bundled with it fires the prompt half-typed; so the Enter is a
// separate write, a beat later. Same reason (and same timings) as the desktop's
// newSessionWithPrompt. Attached images are passed as paths — the CLI reads an image
// file the same way it reads a source file — quoted, since a temp path can contain
// a space.
const ENTER_DELAY_MS = 400;
// A session opened the moment it was created may not have painted its input box yet,
// and the TUI drops what arrives before it does. Its first output is the proof that
// it has — so wait for that, but never hang a message on it.
const TUI_READY_TIMEOUT_MS = 4000;

async function waitForTui(s) {
  const deadline = Date.now() + TUI_READY_TIMEOUT_MS;
  while (!s.sawData && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
}

function promptText(text, images) {
  const files = (Array.isArray(images) ? images : [])
    .filter((p) => typeof p === 'string' && p)
    .map((p) => (/\s/.test(p) ? `"${p}"` : p));
  return [...files, String(text || '').trim()].filter(Boolean).join('\n');
}

bridge.handle('send-prompt', guard('sending a message', async (_e, { id, text, images } = {}) => {
  const s = sessions.get(id);
  if (!s || !s.pty) return { ok: false, error: 'This session is not running.' };
  const data = promptText(text, images);
  if (!data) return { ok: false, error: 'Nothing to send.' };
  await waitForTui(s);
  if (!sessions.get(id) || !s.pty) return { ok: false, error: 'This session is not running.' };
  s.pty.write(data);
  await new Promise((r) => setTimeout(r, ENTER_DELAY_MS));
  if (!sessions.get(id) || !s.pty) return { ok: false, error: 'This session is not running.' };
  s.pty.write('\r');
  return { ok: true };
}, (err) => ({ ok: false, error: err && err.message ? err.message : String(err) })));

// Answer the question the TUI is drawing. The card is built from the hook that
// announced the question, but the box on screen is still a menu, and keystrokes are the
// only way to work one — so an answer is replayed as the keys a person would have
// pressed (ask-lib.js decides which; it was told what they are by a live CLI).
//
// The hook that announces a question arrives *before* the TUI has painted it, and keys
// pressed into a box that isn't on screen yet are simply lost — so wait for the paint
// to land and go quiet before typing into it.
const PAINT_QUIET_MS = 150;
const PAINT_TIMEOUT_MS = 3000;
// Between keystrokes: picking an option redraws the box around the next question, and a
// key that arrives mid-redraw goes to the question that is on its way out.
const KEY_DELAY_MS = 250;

async function waitForPaint(s) {
  const deadline = Date.now() + PAINT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (s.lastDataAt && Date.now() - s.lastDataAt >= PAINT_QUIET_MS) return;
    await new Promise((r) => setTimeout(r, 50));
  }
}

bridge.handle('answer-ask', guard('answering a question', async (_e, { id, answers, dismiss } = {}) => {
  const s = sessions.get(id);
  if (!s || !s.pty) return { ok: false, error: 'This session is not running.' };
  const ask = chat.currentAsk(id);
  const steps = dismiss ? dismissSteps(ask) : keystrokes(ask, answers);
  if (!steps.length) return { ok: false, error: 'That answer does not fit the question.' };
  // Settled the moment the keys go out: the hook that confirms it lands later, and a
  // card still on screen until then invites a second answer into a menu that has moved on.
  chat.clearAsk(id);
  await waitForPaint(s);
  for (let i = 0; i < steps.length; i += 1) {
    if (!sessions.get(id) || !s.pty) return { ok: false, error: 'This session is not running.' };
    const step = steps[i];
    s.pty.write(step.key !== undefined ? step.key : step.text);
    // Typed words need the longer beat: the TUI ingests them over several ticks, and an
    // Enter arriving with them submits the reply half-written.
    const beat = step.text !== undefined ? ENTER_DELAY_MS : KEY_DELAY_MS;
    if (i < steps.length - 1) await new Promise((r) => setTimeout(r, beat));
  }
  return { ok: true };
}, (err) => ({ ok: false, error: err && err.message ? err.message : String(err) })));

bridge.on('pty-resize', guardOn('resizing a session', (_e, { id, cols, rows }) => {
  const s = sessions.get(id);
  if (!s || !s.pty) return;
  try { s.pty.resize(cols, rows); } catch { /* race on close */ }
}));
// Tear the session down. Shared by the plain `kill-session` path and by
// `close-session`, which wraps it in the worktree lifecycle.
// `broadcast: false` lets a bulk delete push the list once at the end.
function destroySession(id, { broadcast = true } = {}) {
  const s = sessions.get(id);
  if (!s) return false;
  // A session still copying its worktree has no PTY yet — stop the walker, or it
  // keeps writing into a tree nothing owns any more.
  cancelCreate(id);
  if (s.pty) try { s.pty.kill(); } catch { /* already gone */ }
  releaseRepoWatch(s);
  sessions.delete(id);
  syncKeepAwake();
  chat.forget(id);
  if (persistTimers.has(id)) { clearTimeout(persistTimers.get(id)); persistTimers.delete(id); }
  removeSessionFile(id);
  if (broadcast) broadcastSessions();
  return true;
}

bridge.on('kill-session', guardOn('closing a session', (_e, { id }) => { destroySession(id); }));

// The 'never' setting leaves the folder and branch alone when a session is deleted.
// A tree archiving already removed has no folder left to keep.
function keepsTreeOnDelete(s) {
  return cleanupMode(readStore()) === 'never' && s.worktreeState !== 'removed';
}

// Closing a worktree session decides what happens to its tree. Merged and clean
// means the worktree has nothing the project doesn't already have, so it goes
// away silently — that's the "auto-clean on close" contract. Anything else is
// reported back UNTOUCHED so the user chooses: `force: 'delete'` throws the tree
// away, `force: 'keep'` closes the session and leaves it on disk to merge later.
// The check runs BEFORE the teardown: once the record is gone there is nothing
// left to describe what would be lost.
bridge.handle('close-session', guard('closing a session', async (_e, { id, force } = {}) => {
  const s = sessions.get(id);
  if (!s) return { ok: true };
  await s.parking;
  if (s.worktree && keepsTreeOnDelete(s)) force = 'keep';
  const { repo, worktree, branch, baseBranch } = s;
  if (!worktree) { destroySession(id); return { ok: true }; }
  if (!force) {
    const st = await worktreeStatus({ dir: worktree, branch, baseBranch, main: repo || undefined });
    if (holdsWork(st)) {
      return { ok: false, code: 'unmerged', worktree, branch, ...st };
    }
  }
  if (force === 'keep') s.keepWorktree = true;
  destroySession(id);
  if (force === 'keep') return { ok: true, kept: true, worktree, branch };
  return { ok: true, cleaned: await discardWorktree(s) };
}, { ok: false }));

// Selecting a session points the tree-derived panels at the tree it runs in: the
// git pane, the run toolbar's launch configs and tasks, and the file explorer. An
// ordinary session points them back at the project. setActiveWorktree is
// idempotent, so clicking through a list of main-tree sessions costs nothing, and
// a worktree that isn't ready yet is not switched to — there's nothing there.
bridge.handle('focus-session-repo', guard('switching to a session tree', (_e, id) => {
  const s = sessions.get(id);
  const target = s && s.worktree && s.worktreeState === 'ready' ? s.worktree : null;
  return { switched: setActiveWorktree(target), repo: getRepoPath() };
}, { switched: false }));

// Back to the project tree without selecting a different session. The session
// list keeps its selection (its terminal stays open and running) -- only the
// tree-derived panels move. Re-selecting the session points them back.
bridge.handle('focus-main-repo', guard('switching to the project tree', () => (
  { switched: setActiveWorktree(null), repo: getRepoPath() }
), { switched: false }));

function killAllSessions() {
  for (const s of sessions.values()) try { if (s.pty) s.pty.kill(); } catch {}
  // The repo watchers hold OS handles; on quit nothing is left to settle.
  stopAll();
}

module.exports = { sessions, sessionCwd, recordSessionActivity, noteAgentSessionId, setSessionState, getSessionState, trackedFiles, pathsClaimedByOthers, killAllSessions, persistSession, persistSessions, reportSessionError, guard };
