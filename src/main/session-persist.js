// Pure (Electron-free) logic for persisting sessions across app restarts: turn an
// in-memory session entry into a JSON-safe snapshot and back, measure its size,
// and enforce the on-disk budget by evicting the oldest sessions. The fs/IPC glue
// lives in sessions.js; everything here is plain data so it stays unit-testable.

const { defaultEffortFor } = require('./agent-effort');
const { modelFamily, currentModelId } = require('./agent-providers');
const { isInsideRepo } = require('./fs-track');

// The most we keep on disk for previous sessions and their tracking data. Once the
// snapshot would exceed this, the oldest evictable sessions are dropped (see
// enforceLimit) until it fits.
const MAX_PERSIST_BYTES = 100 * 1024 * 1024; // 100 MB

// The status-dot state we record on disk. Only a session whose agent was actively
// running — `working` (the yellow spinner) or `bg-agents` (the green one, chat
// free but background agents still going) — when the app closed reopens as
// `interrupted` (red): that work was cut off and its Claude process can't outlive
// the app, so the in-flight state isn't real anymore. A `needs-input` session was
// *paused waiting for the user*, not crunching — it reads as green ("wants your
// attention"), same as a finished one, so it reopens `completed` rather than red;
// the live input prompt is gone after a restart, so we drop the glowing
// needs-input cue and keep the plain settled green. Every other state is kept
// verbatim: `completed` (green), `pushed` (purple), and `idle` (gray — a session
// created but never used).
function persistedState(state) {
  if (state === 'working' || state === 'bg-agents') return 'interrupted';
  if (state === 'needs-input') return 'completed';
  return state || 'idle';
}

// Snapshot one live session entry to a plain object. The PTY and the transient
// pre-tool git-status snapshot are runtime-only and deliberately omitted; the Maps
// become arrays so JSON.stringify can round-trip them. `archived` records the UI
// tab the session belongs to (an archived session restores into the Archived tab).
// `state` is collapsed to a persistable status dot (see persistedState).
function serializeSession(id, s) {
  return {
    id,
    repo: s.repo || '',                // the project folder this session belongs to
    firstPrompt: s.firstPrompt || '',
    name: s.name || '',
    archived: !!s.archived,
    prompted: !!s.prompted,            // a prompt was submitted (the only signal for hookless-start agy sessions)
    state: persistedState(s.state),
    model: s.model || '',              // per-session agent model choice (ANTHROPIC_MODEL)
    subagentModel: s.subagentModel || '', // and the subagent model (CLAUDE_CODE_SUBAGENT_MODEL)
    effort: s.effort || '',            // reasoning effort, re-applied as `--effort` on the next spawn
    // A Codex session's OWN session UUID (Codex invents it; the first hook payload
    // reports it — see hook-events.normalizeHookPayload). It's the handle `codex
    // resume` needs, so losing it across a restart would strand the conversation.
    // Empty for Claude sessions, whose agent id IS the IDE id.
    agentSessionId: s.agentSessionId || '',
    // Where Claude Code keeps this session's conversation. Only a hook payload ever
    // names it, and none fires for an archived session — so without this, restoring
    // the app would leave its chat unreadable until it was resumed.
    transcript: s.transcript || '',
    // When the session was created and when it last did anything, for the relative
    // time on a session row. The in-flight `tool` is not here on purpose: a restored
    // session has no process, so it is by definition running nothing.
    startedAt: s.startedAt || 0,
    lastActiveAt: s.lastActiveAt || 0,
    edits: [...s.edits.entries()],     // [ [absPath, op[]], ... ]
    fileOps: [...s.fileOps.entries()], // [ [absPath, 'add'|'delete'], ... ]
    // A worktree session's isolated checkout, the branch its work lives on, and
    // the branch it merges back into. Without these a restart would leave the
    // worktree on disk with nothing owning it — and the session would silently
    // resume in the project instead, writing into the tree it was created to
    // stay out of.
    worktree: s.worktree || '',
    branch: s.branch || '',
    baseBranch: s.baseBranch || '',
    worktreeState: s.worktreeState || '',
    // The commit holding what was uncommitted when archiving deleted the folder.
    archiveCommit: s.archiveCommit || '',
  };
}

// Tracked entries, minus any path outside the session's repo. Older snapshots
// recorded the agent's scratchpad (and anything else out of the work tree) as
// edits; those files can never be part of a commit, so they only ever inflated
// the session's file count. Dropping them on load retires them for good.
function inRepoEntries(pairs, repo) {
  const list = Array.isArray(pairs) ? pairs : [];
  return new Map(list.filter(([abs]) => isInsideRepo(repo, abs)));
}

// Rebuild an in-memory session entry from a snapshot. A restored session has no
// live Claude process yet (pty: null, suspended: true) — it resumes under the same
// id when the user selects/restores it — but its tracked-file state is intact, so
// it stays committable immediately.
function deserializeSession(obj) {
  const repo = obj.repo || '';
  return {
    pty: null,
    repo,
    edits: inRepoEntries(obj.edits, repo),
    fileOps: inRepoEntries(obj.fileOps, repo),
    preStatus: null,
    turnStatus: null,
    pendingEdits: new Map(),
    firstPrompt: obj.firstPrompt || '',
    name: obj.name || '',
    archived: !!obj.archived,
    prompted: !!obj.prompted,
    // A session saved on a since-retired Codex model resumes on its replacement.
    model: currentModelId(obj.model || ''),
    subagentModel: obj.subagentModel || '',
    // Snapshots written by a build that had `auto` (or none at all) carry a level this
    // ladder can't name. Resolve them here rather than at the badge: the record is what
    // the next spawn re-applies, so normalizing it is what makes the badge's answer
    // true. The cost is that such a session resumes at a stated level instead of the
    // CLI's unstated one — which is the point.
    effort: defaultEffortFor(modelFamily(obj.model), obj.effort),
    agentSessionId: obj.agentSessionId || '',
    transcript: obj.transcript || '',
    // A snapshot predating these fields has no timestamps; 0 means "unknown", which
    // a row renders as no time rather than as 1970.
    startedAt: obj.startedAt || 0,
    lastActiveAt: obj.lastActiveAt || 0,
    tool: null,
    // A restored session's process is gone, so a `working` state on disk reopens as
    // `interrupted`; a snapshot predating this field has no state and reopens idle.
    state: persistedState(obj.state),
    suspended: true,
    worktree: obj.worktree || '',
    branch: obj.branch || '',
    baseBranch: obj.baseBranch || '',
    // A snapshot caught mid-copy ('preparing') describes a half-seeded tree that
    // nothing is still writing to. It is not ready, and pretending otherwise would
    // run the session against a tree missing most of its dependencies — so it
    // reopens as 'missing' and the UI offers to rebuild or drop it.
    worktreeState: obj.worktreeState === 'preparing' ? 'missing' : (obj.worktreeState || ''),
    archiveCommit: obj.archiveCommit || '',
  };
}

// Whether a session is worth keeping across restarts. A session has something to
// restore only once it carries a conversation (`firstPrompt`, set on the first
// prompt) or tracked work (`edits`/`fileOps`). An "empty" session — created but
// never prompted — has no transcript on disk, so resuming it would run
// `claude --resume <id>` against a conversation that was never created and surface
// "No conversation found with session ID: <id>". Such husks are never written and
// are dropped on load, so they can't resurrect on the next launch. Accepts the live
// entry (Maps) or a snapshot (arrays) for edits/fileOps.
function sizeOf(x) {
  return x instanceof Map ? x.size : (Array.isArray(x) ? x.length : 0);
}
// A worktree session counts as persistable even with no prompt and no tracked
// edits: it owns a real directory and a real branch on disk. Dropping the record
// would orphan both, with nothing left to point at them. Likewise, a session that
// has already started a conversation (`state !== 'idle'` with a recorded
// `agentSessionId` or `transcript`) must survive even if `firstPrompt` hasn't
// been extracted yet (e.g. an Antigravity session closed mid-turn).
function isSessionPersistable(s) {
  return !!(s && (
    s.firstPrompt
    || s.worktree
    || sizeOf(s.edits)
    || sizeOf(s.fileOps)
    || s.prompted
    || ((s.agentSessionId || s.transcript) && s.state && s.state !== 'idle')
  ));
}

// Approximate on-disk footprint of one serialized session, in bytes.
function sessionBytes(serialized) {
  return Buffer.byteLength(JSON.stringify(serialized));
}

// Given serialized sessions oldest-first, drop the oldest *evictable* ones until
// the total fits maxBytes. A session with a live PTY (one the user is actively
// using) is not evictable, so an over-budget run never yanks a running session out
// from under the user — it evicts old, idle/archived ones first. Returns the ids
// to evict (callers remove them from memory, disk, and the UI).
function enforceLimit(entries, maxBytes = MAX_PERSIST_BYTES) {
  let total = entries.reduce((n, e) => n + e.bytes, 0);
  const evictedIds = [];
  for (const e of entries) {
    if (total <= maxBytes) break;
    if (!e.evictable) continue;
    evictedIds.push(e.id);
    total -= e.bytes;
  }
  return { evictedIds, totalBytes: total };
}

// Temp halves of an atomic session write (`<id>.json.tmp`, or
// `<id>.json.<pid>.<n>.tmp` for the async one), left behind by a crash. Another
// running instance shares the directory and may be mid-write, so only one far older
// than any write could take counts as abandoned.
const STALE_TEMP_MS = 60 * 60 * 1000;
function isStaleTempFile(name, mtimeMs, now = Date.now()) {
  return /\.json(\.\d+\.\d+)?\.tmp$/.test(name) && now - mtimeMs > STALE_TEMP_MS;
}

module.exports = { isStaleTempFile, MAX_PERSIST_BYTES, persistedState, serializeSession, deserializeSession, isSessionPersistable, sessionBytes, enforceLimit };
