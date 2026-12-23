import { createTerminal, FitAddon, attachClipboard, trackTermTheme, untrackTermTheme, attachRenderer } from './shared/terminal.js';
import { hideAllOverlays, isOverlayOpen } from './viewer/center.js';
import { renderDiffInto, renderDiffSplitInto } from './viewer/diff.js';
import { registerTerminalLinks } from './terminal-links.js';
import { refreshGit } from './git-pane.js';
import { confirmDialog, noticeDialog } from './shared/confirm.js';
import { openDialog } from './shared/dialog.js';
import { showArmHint, hideArmHint } from './shared/arm-hint.js';
import { showWarning } from './shared/warn.js';
import { ensureClaude, ensureCodex } from './claude-setup.js';
import { ensureSignedInAccount } from './accounts.js';
import { isCompletionTransition, playNotification } from './shared/notify.js';
import { compileQuery, matchesTerms } from './shared/name-match.js';
import { nextSessionId } from './shared/session-cycle.js';
import { reconcileArchived } from './shared/session-archive.js';
import { canSplitSession, splitAfterClick, splitPartner, splitStillValid } from './shared/session-split.js';
import { nothingToMerge } from './shared/worktree-mark.js';
import { BROADCAST_KINDS, DEFAULT_BROADCAST_KINDS, countByKind, broadcastTargetIds } from './shared/session-broadcast.js';
import {
  getSessionModel, getSubagentModel, setSessionModel, getSessionEffort, setSessionEffort,
  getMergedModels, getOllamaModels, gptModelId, modelLabel, modelFamily, switchableModels,
  effortsFor, effortName, DEFAULT_EFFORT,
} from './settings.js';
import { QUICK_EFFORTS, stepEffort } from './shared/effort-levels.js';
import { contextBadge, cleanContextBadgeMode } from './shared/context-gauge.js';
import {
  DEFAULT_QUICK_MODELS, normalizeQuickModels, parseQuickModels, quickModelButtonLabel, initQuickModelGestures,
} from './shared/quick-models.js';
import { t } from '../i18n/index.js';
import { isWorktreeMode, openProgressDialog, prepareWorktree } from './worktrees.js';
import { initHoldToTalk, startRowDictation, toggleSessionDictation, stopSessionDictation } from './voice.js';
import { showSeenImagesFor, clearSeenImages } from './seen-images.js';
import { showQuickPromptsFor } from './quick-prompts.js';
import { promptTypingDelay, promptSubmitDelay, TUI_READY_MS } from './shared/prompt-timing.js';

// Each session owns its own xterm.js Terminal in a hidden container div;
// switching sessions toggles which container is visible, preserving scrollback.
const sessions = new Map(); // id -> session state, terminal, and sidebar row
let activeId = null;
let pendingDictation = null;

// Double session: [leftId, rightId] when two terminals share the center (Shift+click
// a second row), else null. activeId is always one of the pair -- the focused pane
// that the session bar, model badge and keyboard act on.
let splitIds = null;
const isSplittableId = (id) => canSplitSession(sessions.get(id));
const isPaneSession = (id) => id === activeId || (!!splitIds && splitIds.includes(id));
const isOnScreen = (id) => isPaneSession(id) && !isOverlayOpen();

// Anything else taking over the center (a file, the browser, the diagram) ends
// the double session; closing it comes back to the focused session alone.
export function endSplit() { splitIds = null; }

// Release GPU renderers (WebGL/Canvas) for all sessions when terminals are hidden
// behind a center overlay or when no sessions are visible.
export function detachVisibleRenderers() {
  for (const [, o] of sessions) {
    if (o.renderer) { o.renderer.dispose(); o.renderer = null; }
  }
}

// Double session can be switched off in settings (on by default); off, a
// Shift+click on a row is just a click. Persists in localStorage.
const DOUBLE_SESSION_STORE = 'ide.doubleSession';
let doubleSessionEnabled = localStorage.getItem(DOUBLE_SESSION_STORE) !== 'false';

export function isDoubleSessionEnabled() { return doubleSessionEnabled; }
export function setDoubleSessionEnabled(on) {
  doubleSessionEnabled = !!on;
  localStorage.setItem(DOUBLE_SESSION_STORE, doubleSessionEnabled ? 'true' : 'false');
  if (!doubleSessionEnabled && splitIds) {
    splitIds = null;
    if (activeId) selectSession(activeId);
  }
}

// Name of the session that owns a tree path, for the explorer's active-tree chip
// and for terminal tabs -- 'sess-9f1c2b3a' means nothing to the user, the
// session's title does. A path INSIDE the worktree counts too: a task's
// `options.cwd` can point at a subdirectory of it.
export function sessionNameForWorktree(dir) {
  const root = worktreeRootForPath(dir);
  if (!root) return '';
  for (const s of sessions.values()) {
    if (s.worktree === root) return s.name || (s.firstPrompt && s.firstPrompt.split('\n')[0]) || '';
  }
  return '';
}

// The worktree a path belongs to, or '' for the project root. Identity for
// anything that must survive the session being renamed -- a terminal keeps
// running while Haiku titles its session, so tabs are grouped by this, not by
// the name shown on them.
export function worktreeRootForPath(dir) {
  if (!dir) return '';
  for (const s of sessions.values()) {
    if (!s.worktree) continue;
    if (s.worktree === dir || dir.startsWith(s.worktree + '/') || dir.startsWith(s.worktree + '\\')) return s.worktree;
  }
  return '';
}

// Which worktree the git pane, the file explorer and the run toolbar are pointed
// at right now, and the standing highlight on the row that owns it. This is a
// different fact from "selected": the explorer's tree chip can send the panels
// back to the project while that session stays selected, so one mark can't carry
// both. Rows are built once and only reordered, so the class survives a re-sort.
let scopedWorktree = null;

export function setSessionScope(dir) {
  scopedWorktree = dir || null;
  for (const s of sessions.values()) applyScope(s);
}

function applyScope(s) {
  if (s && s.li) s.li.classList.toggle('scoped', !!scopedWorktree && s.worktree === scopedWorktree);
}

// Which sessions the list shows: 'active' (default) hides archived, 'archived'
// shows only archived, 'all' shows everything.
let currentTab = 'active';

let sessionTerms = [];
let sessionSearchTimer;

// Sessions are scoped to the project folder they were created in: only the open
// folder's sessions are shown. Switching folders (setSessionsRepo) re-filters the
// list without tearing down the other projects' live terminals.
// undefined = not resolved yet (startup window, no filter); null = resolved to
// "no project open" (hide every project-bound session); string = the open folder.
let currentRepo;

// Optional per-row "+added -removed" diff badge in the sessions list. Off by
// default; toggled from settings. Persists in localStorage.
const SESS_DIFF_BADGE_STORE = 'ide.sessionDiffBadge';
let sessionDiffBadge = localStorage.getItem(SESS_DIFF_BADGE_STORE) === 'true';

export function isSessionDiffBadgeEnabled() { return sessionDiffBadge; }
export function setSessionDiffBadge(on) {
  sessionDiffBadge = !!on;
  localStorage.setItem(SESS_DIFF_BADGE_STORE, sessionDiffBadge ? 'true' : 'false');
  for (const [, s] of sessions) renderRowDiff(s);
}

// Session-bar context badge (beside the effort badge): the active session's live
// context-window fill. On by default; toggled from Settings → Sessions → Context
// & usage. The numbers come from the session's statusLine script (session-context
// push), so a session spawned with the status line meter off has none to show.
const CONTEXT_BADGE_STORE = 'ide.sessionContextBadge';
let contextBadgeEnabled = localStorage.getItem(CONTEXT_BADGE_STORE) !== 'false';

export function isContextBadgeEnabled() { return contextBadgeEnabled; }
export function setContextBadgeEnabled(on) {
  contextBadgeEnabled = !!on;
  localStorage.setItem(CONTEXT_BADGE_STORE, contextBadgeEnabled ? 'true' : 'false');
  renderContextBadge(sessions.get(activeId));
}

// What the badge text shows: 'tokens' (default), 'percent' or 'both'.
const CONTEXT_BADGE_MODE_STORE = 'ide.sessionContextBadgeMode';
let contextBadgeMode = cleanContextBadgeMode(localStorage.getItem(CONTEXT_BADGE_MODE_STORE));

export function getContextBadgeMode() { return contextBadgeMode; }
export function setContextBadgeMode(mode) {
  contextBadgeMode = cleanContextBadgeMode(mode);
  localStorage.setItem(CONTEXT_BADGE_MODE_STORE, contextBadgeMode);
  renderContextBadge(sessions.get(activeId));
}

function renderContextBadge(s) {
  const badge = contextBadgeEnabled && s ? contextBadge(s.context, contextBadgeMode) : null;
  sessionContextBadge.hidden = !badge;
  if (!badge) return;
  sessionContextLabel.textContent = badge.text;
  sessionContextBadge.dataset.level = badge.level;
  const percent = Number.isFinite(s.context.percent) ? Math.min(Math.max(s.context.percent, 0), 100) : 0;
  sessionContextRing.setAttribute('stroke-dasharray', `${percent} 100`);
  sessionContextBadge.title = t('session.contextTitle').replace('{detail}', badge.detail);
}

// Optional OS-level desktop notification on the same working -> completed
// transition that triggers the chime (see celebrateFinish). Off by default —
// stealing window focus is more intrusive than a chime, so it's opt-in.
const OS_NOTIFY_STORE = 'ide.osNotifications';
let osNotifyEnabled = localStorage.getItem(OS_NOTIFY_STORE) === 'true';

export function isOsNotificationsEnabled() { return osNotifyEnabled; }
export function setOsNotificationsEnabled(on) {
  osNotifyEnabled = !!on;
  localStorage.setItem(OS_NOTIFY_STORE, osNotifyEnabled ? 'true' : 'false');
}

const listEl = document.getElementById('session-list');
const sessionTabs = document.getElementById('session-tabs');
const sessionSearch = document.getElementById('session-search');
const sessionSearchEmpty = document.getElementById('session-search-empty');
const hostEl = document.getElementById('terminal-host');
const emptyHint = document.getElementById('empty-hint');
const sessionBar = document.getElementById('session-bar');
const sessionTitle = document.getElementById('session-title');
const sessionCommitBtn = document.getElementById('session-commit');
const sessionMergeBtn = document.getElementById('session-merge');
const sessionMergeLabel = document.getElementById('session-merge-label');
const sessionRevertBtn = document.getElementById('session-revert');
const sessionArchiveBtn = document.getElementById('session-archive');
const sessionCommitMsg = document.getElementById('session-commit-msg');
const sessionModelBtn = document.getElementById('session-model');
const sessionModelLabel = document.getElementById('session-model-label');
const sessionModelMenu = document.getElementById('session-model-badge-menu');
const sessionEffortBtn = document.getElementById('session-effort');
const sessionEffortLabel = document.getElementById('session-effort-label');
const sessionEffortMenu = document.getElementById('session-effort-badge-menu');
const sessionEffortDownBtn = document.getElementById('session-effort-down');
const sessionEffortUpBtn = document.getElementById('session-effort-up');
const sessionContextBadge = document.getElementById('session-context');
const sessionContextLabel = document.getElementById('session-context-label');
const sessionContextRing = document.getElementById('session-context-ring');
const sessionDiffBtn = document.getElementById('session-diff');
const sessionDiffAdd = document.getElementById('session-diff-add');
const sessionDiffDel = document.getElementById('session-diff-del');
const diffOverlay = document.getElementById('session-diff-overlay');
const diffPanel = document.getElementById('session-diff-panel');
const diffDialogStat = document.getElementById('session-diff-stat');
const diffDialogBody = document.getElementById('session-diff-body');
const diffModeUnifiedBtn = document.getElementById('sdiff-mode-unified');
const diffModeSplitBtn = document.getElementById('sdiff-mode-split');
const diffModeStoryBtn = document.getElementById('sdiff-mode-story');

// Lucide "archive" icon — used both on the session-bar archive button and on
// each sidebar row's archive/close button.
// Lucide git-branch, matching the git pane header's branch button.
const BRANCH_ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="6" x2="6" y1="3" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>';
const ARCHIVE_ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/></svg>';
sessionArchiveBtn.innerHTML = ARCHIVE_ICON;

// Lucide "trash-2" icon — the permanent-delete button shown only on archived rows.
const TRASH_ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg>';

const STATE_LABEL = {
  idle: 'Idle',
  working: 'Working',
  completed: 'Completed',
  'bg-agents': 'Ready — background work in progress',
  pushed: 'Committed / pushed',
  interrupted: 'Interrupted',
};

function renderSessionState(s) {
  s.dot.className = 'dot ' + s.state;
  s.dot.title = STATE_LABEL[s.state] || '';
  s.attention.hidden = s.state !== 'needs-input';
}

function setState(id, state) {
  const s = sessions.get(id);
  if (!s) return;
  const prev = s.state;
  s.state = state;
  renderSessionState(s);
  // A session that was working has just finished — pull the user's eye back with a
  // one-shot row/dot animation and a chime, since the result is likely off-screen.
  if (isCompletionTransition(prev, state)) celebrateFinish(s);
  if (affectsHeadButtons(prev, state)) updateSessionHeadButtons();
  // A worktree session's badge can't ride on session-meta: it has no tracked-file
  // list, because its filesystem tracking is off (the tree IS the attribution).
  // Its status dot moving is the reliable "it did something" signal, and the stat
  // call behind this is debounced and limited.
  if (s.worktree && prev !== state) refreshDiffStat(id);
}

// Replays the "just finished" flash on the row + dot. A re-add of the class can't
// restart a CSS animation while it's still applied, so the class is cleared first
// (reflow) before re-adding — and removed again once the longest animation ends.
function celebrateFinish(s) {
  for (const el of [s.li, s.dot]) {
    el.classList.remove('just-finished');
    void el.offsetWidth; // force reflow so a back-to-back finish re-triggers
    el.classList.add('just-finished');
  }
  clearTimeout(s.finishAnim);
  s.finishAnim = setTimeout(() => {
    s.li.classList.remove('just-finished');
    s.dot.classList.remove('just-finished');
  }, 1300);
  // The animation always plays; the chime is the user's chosen sound, and is
  // silent when they've picked "None" in settings.
  playNotification();
  // The OS notification is opt-in (it can pull focus away from whatever the user
  // is doing) and asks main to show it, since only main can raise/focus the window.
  if (osNotifyEnabled) {
    const name = s.name || (s.firstPrompt && s.firstPrompt.split('\n')[0]) || t('session.unnamed');
    window.api.notifySessionFinished({ id: s.id, title: t('notify.sessionFinishedTitle'), body: name });
  }
}

// Selecting a session re-points the git pane, the run toolbar's launch configs and
// tasks, and the file explorer at the tree that session runs in. Trailing debounce:
// arrow-keying down a list of twenty sessions should cost one switch, not twenty
// (main also ignores a switch to the tree it is already on).
let focusTimer = null;
function requestRepoFocus(id) {
  clearTimeout(focusTimer);
  focusTimer = setTimeout(() => {
    window.api.focusSessionRepo(id).catch((err) => console.error('[focus session repo]', err));
  }, 150);
}

function selectSession(id) {
  const s = sessions.get(id);
  if (!s || !hideAllOverlays()) return;
  requestRepoFocus(id);
  closeDiffDialog(); // the dialog belongs to whichever session was showing
  if (pendingDictation?.id !== id) pendingDictation = null;
  activeId = id;
  emptyHint.style.display = 'none';
  if (!splitStillValid(splitIds, id, isSplittableId)) splitIds = null;
  hostEl.classList.toggle('split', !!splitIds);
  // Only on-screen terminals keep a GPU renderer (see attachRenderer): release
  // every other session's so live WebGL contexts stay well under Chromium's cap.
  for (const [, o] of sessions) {
    const pane = splitIds ? splitIds.indexOf(o.id) : -1;
    const shown = o === s || pane !== -1;
    o.container.style.display = shown ? 'block' : 'none';
    o.container.style.order = pane === -1 ? '' : String(pane);
    o.container.classList.toggle('split-focused', !!splitIds && o === s);
    if (!shown && o.renderer) { o.renderer.dispose(); o.renderer = null; }
  }
  for (const o of listEl.children) {
    o.classList.toggle('active', o.dataset.id === id);
    o.classList.toggle('split-pane', o.dataset.id !== id && isOnScreen(o.dataset.id));
  }
  updateSessionBar();
  const partner = sessions.get(splitPartner(splitIds, id));
  if (partner) revealTerminal(partner, id);
  if (revealTerminal(s, id)) s.term.focus();
  return s.resuming;
}

// Bring an on-screen session's terminal up to date. `focusId` is the session
// being selected; the deferred work is skipped if the selection moved on since.
// Returns false when there's no terminal to show yet.
function revealTerminal(s, focusId) {
  if (s.resuming) return false;
  if (!s.term) {
    // A non-archived session with no terminal was restored from disk on startup:
    // bring its Claude process back the moment the user looks at it, then re-select
    // to fit and focus the rebuilt terminal. Archived sessions wait for an explicit
    // restore (their placeholder stays put).
    if (s.suspended && !s.archived) {
      resumeSessionUI(s).then(() => {
        if (activeId === focusId) selectSession(focusId);
      }).catch((err) => showWarning(err.message, t('session.unnamed')));
    }
    return false;
  }
  // Catch the terminal up on the output buffered while it was hidden, and
  // re-validate its diff badge (background rows only refresh on their own edits).
  flushPendingOutput(s);
  if (!s.archived && (s.worktree || s.fileCount || (s.diffStat && s.diffStat.files))) refreshDiffStat(s.id);
  fit(s);
  if (!s.renderer) s.renderer = attachRenderer(s.term);
  // A hidden xterm can't render its viewport; on reveal it keeps a stale scroll
  // position until new output forces a refresh. Snap to the bottom so the latest
  // output is visible immediately rather than only after the first keystroke.
  // The reveal + fit only take effect on the next frame, so snap there too —
  // a synchronous scrollToBottom here runs against the still-stale viewport.
  // Re-fit there as well: the synchronous fit can run before the freshly revealed
  // container and the just-attached renderer have measured cells, which leaves a
  // new session stuck at xterm's default 80x24 until something resizes it.
  s.term.scrollToBottom();
  requestAnimationFrame(() => {
    if (!s.term || activeId !== focusId || !isOnScreen(s.id)) return;
    fit(s);
    s.term.scrollToBottom();
  });
  return true;
}

function sessionInTab(s) {
  if (currentTab === 'all') return true;
  if (currentTab === 'archived') return s.archived;
  return !s.archived; // 'active'
}

function sessionInProject(s) {
  return currentRepo === undefined || s.repo === currentRepo;
}

function sessionInView(s) {
  return sessionInProject(s) && sessionInTab(s);
}

function matchesSessionSearch(s) {
  if (!sessionTerms.length) return true;
  const text = `${s.name || ''} ${s.firstPrompt || ''}`.trim() || t('session.unnamed');
  return matchesTerms(sessionTerms, text);
}

// Show/hide rows for the current tab + project and keep each row's archived
// styling/title in sync with its state. The archived tab lists newest-first
// (reverse creation order) so the most recently archived session is on top.
function applyTabFilter() {
  const rows = [...sessions.values()];
  if (currentTab === 'archived') rows.reverse();
  for (const s of rows) {
    s.li.style.display = sessionInView(s) && matchesSessionSearch(s) ? '' : 'none';
    s.li.classList.toggle('archived', s.archived);
  }
  sessionSearchEmpty.hidden = !sessionTerms.length || rows.some((s) => s.li.style.display !== 'none');
  // Re-order the rows to match the active tab's sort — but only when the order
  // actually changed: this runs on every sessions-changed broadcast, and O(N)
  // unconditional appendChild reflows were a per-event tax with many sessions.
  const inOrder = rows.length === listEl.children.length
    && rows.every((s, i) => listEl.children[i] === s.li);
  if (!inOrder) for (const s of rows) listEl.appendChild(s.li);
  updateSessionHeadButtons();
}

// When the selected session leaves the current tab (archived/restored/closed),
// fall back to the first still-visible row, or the empty hint if none remain.
function selectFirstVisible() {
  for (const o of listEl.children) {
    if (o.style.display !== 'none') { selectSession(o.dataset.id); return; }
  }
  activeId = null;
  splitIds = null;
  hostEl.classList.remove('split');
  for (const [, o] of sessions) o.container.style.display = 'none';
  detachVisibleRenderers();
  // A file (or other overlay) opened over the session stays on screen; the
  // welcome only fills an otherwise empty center, or it draws on top of it.
  // Closing that overlay later falls through to the welcome (closeOverlay).
  if (!isOverlayOpen()) emptyHint.style.display = 'flex';
  updateSessionBar();
}

function clearSessionSearch() {
  clearTimeout(sessionSearchTimer);
  sessionSearch.value = '';
  sessionTerms = [];
}

function setTab(tab, revealId) {
  const target = sessions.get(revealId);
  if (currentTab !== tab || (target && !matchesSessionSearch(target))) clearSessionSearch();
  currentTab = tab;
  for (const btn of sessionTabs.children) btn.classList.toggle('active', btn.dataset.tab === tab);
  sessionSearch.hidden = tab === 'all';
  applyTabFilter();
  if (target) {
    selectSession(revealId);
    target.li.scrollIntoView({ block: 'nearest' });
    return;
  }
  // The selected session may not belong to the new tab anymore.
  const s = sessions.get(activeId);
  if (!s || !sessionInView(s)) selectFirstVisible();
}

export function selectNextWaitingSession() {
  const isWaiting = (s) => s?.state === 'needs-input' && !s.archived && sessionInProject(s);
  // Include the active row as the starting point even if it is not waiting.
  const candidates = [...sessions.values()].filter((s) => s.id === activeId || isWaiting(s));
  const next = nextSessionId(candidates.map((s) => s.id), activeId);
  const target = next ?? (isWaiting(sessions.get(activeId)) ? activeId : null);
  if (target !== null) {
    setTab('active', target);
    return;
  }
  openDialog({
    title: t('command.nextWaitingSession'),
    body: t('sessions.noneWaiting'),
    buttons: [{ label: t('warn.ok'), value: true, variant: 'primary' }],
  });
}

// Re-point the list at a different project folder: re-filter and fall back to the
// new folder's first session (or the empty hint) when the selection moved away.
export function setSessionsRepo(repo) {
  if (currentRepo !== repo) clearSessionSearch();
  currentRepo = repo;
  applyTabFilter();
  const s = sessions.get(activeId);
  if (!s || !sessionInView(s)) selectFirstVisible();
}

// Archive a row immediately in the UI; main is told in the same tick. The
// pending flag holds this choice against stale list pushes until main echoes it
// back (see reconcileArchived). Main is told directly rather than through
// suspendSessionUI: a row restored from disk is already `suspended` (it has no
// PTY yet), so that call returns early — and archiving it used to change only
// this window while main, and so the phone, kept it active.
function markArchived(s) {
  s.pendingArchived = true;
  window.api.suspendSession(s.id);
  suspendSessionUI(s, { notifyMain: false });
  s.archived = true;
}

async function setArchived(id, archived) {
  const s = sessions.get(id);
  if (!s) return;
  if (archived) { markArchived(s); collapseSplitWithout(id); }
  else {
    s.pendingArchived = false;
    const r = await resumeSessionUI(s);
    if (r?.restoreFailed) { applyTabFilter(); return; }
    s.archived = false;
  }
  applyTabFilter();
  if (activeId === id && !sessionInView(s)) selectFirstVisible();
  else if (!archived && activeId === id) selectSession(id); // re-fit the rebuilt terminal
  // Unarchiving reveals the badge — its stat was skipped while archived, so pull
  // it now (no-op when it has no tracked work).
  if (!archived && (s.worktree || s.fileCount)) refreshDiffStat(id);
}

// Closing an overlay returns here: show the active session if there is one.
export function showActiveSession() {
  if (!activeId) return false;
  selectSession(activeId);
  return true;
}

// Top toolbar: active session's name (its first prompt) + scoped-commit button.
function updateSessionBar() {
  const s = sessions.get(activeId);
  showSeenImagesFor(s ? activeId : null);
  showQuickPromptsFor(s);
  window.dispatchEvent(new CustomEvent('active-session-changed', {
    detail: { model: s ? (s.model || '') : null },
  }));
  if (!s) { sessionBar.style.display = 'none'; return; }
  sessionBar.style.display = 'flex';
  if (sessionRevertBtn.classList.contains('armed') || sessionMergeBtn.classList.contains('armed')) hideArmHint();
  sessionRevertBtn.classList.remove('armed');
  sessionRevertBtn.textContent = 'Revert';
  sessionMergeBtn.classList.remove('armed');
  sessionArchiveBtn.style.display = s.archived ? 'none' : '';
  const name = s.name || (s.firstPrompt && s.firstPrompt.split('\n')[0]) || t('session.unnamed');
  sessionTitle.textContent = name;
  sessionTitle.title = name;
  renderModelBadge(s);
  renderEffortBadge(s);
  renderContextBadge(s);
  // A worktree session owns its whole checkout, so there are no other sessions'
  // hunks to leave behind: Commit (this session's hunks only) and Revert (undo
  // this session's edits) are both meaningless there, and Merge replaces them.
  const wt = !!s.worktree;
  sessionCommitBtn.hidden = wt;
  sessionRevertBtn.hidden = wt;
  sessionMergeBtn.hidden = !wt;
  if (wt) renderMergeButton(s);
  else { renderCommitButton(s); renderRevertButton(s); }
  renderDiffButton(s);
  // The notice is now only for failures / revert results, kept per-session so
  // switching sessions never carries a stale message over from another.
  sessionCommitMsg.textContent = s.commitMsg || '';
  sessionCommitMsg.className = 'git-msg ' + (s.commitMsgClass || '');
}

// --- per-session model: badge in the session bar + model dropdown ---
// A session's model is stored on its record (persisted, re-applied on resume) and
// can be changed live: choosing one drives the CLI's `/model` command in the running
// session (see main's set-session-model), and a `/model <id>` typed straight into the
// terminal is mirrored back onto the badge (see onSessionModel). An empty/absent
// value means the CLI default, shown as "Default".
function modelId(s) {
  return s?.model || 'default';
}
// The pill keeps the "Default (inherit)" wording short — it's just "Default" here.
function modelBadgeText(id) {
  return id === 'default' ? 'Default' : modelLabel(id);
}
// An installed Ollama model's fit level (from the shared cache), keyed by id.
function ollamaFit(id) {
  const row = getOllamaModels().find((m) => m.id === id);
  return row ? row.fit : null;
}
// A red/yellow warning sign for a model that likely won't run here — same look and
// tooltip as the Custom Models section (see custom-models.js).
function modelFitWarning(id) {
  const fit = ollamaFit(id);
  if (!fit || fit.level === 'ok' || fit.level === 'unknown') return null;
  const span = document.createElement('span');
  span.className = `cm-warn cm-warn-${fit.level}`;
  span.textContent = ' ⚠';
  span.title = fit.level === 'fail'
    ? 'This model might not work on your system'
    : 'This model may run slowly on your system';
  return span;
}
// Build the picker items shared by the session-bar badge menu and the New-session
// caret menu: every concrete model (Claude then installed local ones), the current
// one marked, a "Local" divider before the first custom model, and a fit warning on
// any custom model that won't fit this machine.
// `models` narrows the rows (the session-bar badge passes the session's
// switchable family; the New-session caret lists everything).
function buildModelMenuItems(container, current, onPick, itemClass, models = getMergedModels()) {
  container.replaceChildren();
  let ollamaHeaderDone = false;
  let codexHeaderDone = false;
  let agyHeaderDone = false;
  let evrenHeaderDone = false;
  let deepseekHeaderDone = false;
  let chatgptHeaderDone = false;
  for (const m of models) {
    if (m.id === 'default') continue; // inherit sentinel isn't a picker choice
    const isOllama = m.id.startsWith('ollama:');
    if (isOllama && !ollamaHeaderDone) {
      ollamaHeaderDone = true;
      const div = document.createElement('div');
      div.className = 'model-menu-divider';
      div.textContent = t('models.localDivider');
      container.appendChild(div);
    }
    // A "Codex" divider before the first codex row — but only when the menu mixes
    // families; a codex session's own badge menu is codex-only and needs no label.
    if (m.id.startsWith('agy:') && !agyHeaderDone && models.some((x) => !x.id.startsWith('agy:'))) {
      agyHeaderDone = true;
      const div = document.createElement('div');
      div.className = 'model-menu-divider';
      div.textContent = t('models.agyDivider');
      container.appendChild(div);
    }
    if (m.id.startsWith('codex:') && !codexHeaderDone && models.some((x) => !x.id.startsWith('codex:'))) {
      codexHeaderDone = true;
      const div = document.createElement('div');
      div.className = 'model-menu-divider';
      div.textContent = t('models.codexDivider');
      container.appendChild(div);
    }
    // An "Evren" divider before the first Evren row, same rule as Codex above.
    if (m.id.startsWith('evren:') && !evrenHeaderDone && models.some((x) => !x.id.startsWith('evren:'))) {
      evrenHeaderDone = true;
      const div = document.createElement('div');
      div.className = 'model-menu-divider';
      div.textContent = t('models.evrenDivider');
      container.appendChild(div);
    }
    if (m.id.startsWith('deepseek:') && !deepseekHeaderDone && models.some((x) => !x.id.startsWith('deepseek:'))) {
      deepseekHeaderDone = true;
      const div = document.createElement('div');
      div.className = 'model-menu-divider';
      div.textContent = t('models.deepseekDivider');
      container.appendChild(div);
    }
    if (m.id.startsWith('chatgpt:') && !chatgptHeaderDone && models.some((x) => !x.id.startsWith('chatgpt:'))) {
      chatgptHeaderDone = true;
      const div = document.createElement('div');
      div.className = 'model-menu-divider';
      div.textContent = t('models.chatgptDivider');
      container.appendChild(div);
    }
    const item = document.createElement('button');
    item.className = itemClass + (m.id === current ? ' current' : '');
    const label = document.createElement('span');
    label.textContent = modelLabel(m.id);
    item.append(label);
    const warn = isOllama ? modelFitWarning(m.id) : null;
    if (warn) item.appendChild(warn);
    item.onclick = () => onPick(m.id);
    container.appendChild(item);
  }
}

function renderModelBadge(s) {
  sessionModelLabel.textContent = modelBadgeText(modelId(s));
}

// The installed-Ollama list loads/refreshes asynchronously (startup, install,
// uninstall). Re-render the active session's badge when it lands so a session on a
// custom model shows its real name once the list is known, not "Default".
window.addEventListener('ollama-models-updated', () => {
  const s = sessions.get(activeId);
  if (s) renderModelBadge(s);
});

function closeModelBadgeMenu() {
  if (sessionModelMenu.hidden) return;
  sessionModelMenu.classList.remove('open');
  sessionModelBtn.setAttribute('aria-expanded', 'false');
  sessionModelMenu.addEventListener('transitionend', () => { sessionModelMenu.hidden = true; }, { once: true });
}
function openModelBadgeMenu() {
  const s = sessions.get(activeId);
  if (!s) return;
  const current = modelId(s);
  // The badge menu offers only what this session can actually switch to: its own
  // family (a local model offers nothing — it's fixed for life). Main enforces
  // the same rule (set-session-model), so a stale menu can't sneak one through.
  const rows = switchableModels(s.model);
  if (!rows.length) return; // nothing to switch to: don't open an empty menu
  buildModelMenuItems(sessionModelMenu, current, (id) => { closeModelBadgeMenu(); chooseModel(id); }, 'effort-menu-item model-item', rows);
  sessionModelMenu.hidden = false;
  sessionModelBtn.setAttribute('aria-expanded', 'true');
  requestAnimationFrame(() => sessionModelMenu.classList.add('open'));
}

// Apply a chosen model to the active session: update its record + badge, remember it
// as the default for the next session, and tell main to switch the live session.
function chooseModel(model) {
  const s = sessions.get(activeId);
  if (!s) return;
  s.model = model;
  renderModelBadge(s);
  setSessionModel(model);
  window.api.setSessionModel(activeId, model);
}

sessionModelBtn.onclick = (e) => {
  e.stopPropagation();
  if (sessionModelMenu.hidden) openModelBadgeMenu(); else closeModelBadgeMenu();
};
document.addEventListener('click', (e) => {
  if (!sessionModelMenu.hidden && !sessionModelMenu.contains(e.target) && !sessionModelBtn.contains(e.target)) closeModelBadgeMenu();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModelBadgeMenu(); });

// --- per-session reasoning effort: badge in the session bar + effort dropdown ---
// The model badge's twin, and deliberately its mirror image: the record is persisted and
// re-applied on every spawn, choosing a level drives the running session (main's
// set-session-effort), and a change made anywhere else — an `/effort <level>` typed into
// the terminal, or a switch made on a paired phone — comes back as a session-effort push
// that redraws the badge (see onSessionEffort) — including the sticky default: choosing a
// level here remembers it (setSessionEffort) so the next session starts on it, exactly as
// the model badge does.
//
// The badge always names a real level: main resolves every record to one at creation and
// on load, so there is no "unset" state left for it to render.
function effortId(s) {
  const v = s && s.effort;
  // A level from the other family's ladder (a record written before a Codex respawn
  // moved families) isn't offerable here — fall back to the one the menu can show.
  return effortsFor(s && s.model).some((e) => e.id === v) ? v : DEFAULT_EFFORT;
}

function renderEffortBadge(s) {
  sessionEffortLabel.textContent = effortName(effortId(s), s.model);
  sessionEffortDownBtn.disabled = stepEffort(effortId(s), modelFamily(s.model), -1) === null;
  sessionEffortUpBtn.disabled = stepEffort(effortId(s), modelFamily(s.model), 1) === null;
}

function closeEffortBadgeMenu() {
  if (sessionEffortMenu.hidden) return;
  sessionEffortMenu.classList.remove('open');
  sessionEffortBtn.setAttribute('aria-expanded', 'false');
  sessionEffortMenu.addEventListener('transitionend', () => { sessionEffortMenu.hidden = true; }, { once: true });
}
function openEffortBadgeMenu() {
  const s = sessions.get(activeId);
  if (!s) return;
  const current = effortId(s);
  sessionEffortMenu.replaceChildren();
  for (const e of effortsFor(s.model)) {
    const item = document.createElement('button');
    item.className = 'effort-menu-item effort-item' + (e.id === current ? ' current' : '');
    item.title = e.hint;
    const label = document.createElement('span');
    label.textContent = e.name;
    item.append(label);
    item.onclick = () => { closeEffortBadgeMenu(); chooseEffort(e.id); };
    sessionEffortMenu.appendChild(item);
  }
  sessionEffortMenu.hidden = false;
  sessionEffortBtn.setAttribute('aria-expanded', 'true');
  requestAnimationFrame(() => sessionEffortMenu.classList.add('open'));
}

function chooseEffort(effort) {
  const s = sessions.get(activeId);
  if (!s) return;
  s.effort = effort;
  setSessionEffort(effort);
  renderEffortBadge(s);
  window.api.setSessionEffort(activeId, effort);
}

// − / + move the active session one level along its family's ladder.
function stepActiveEffort(delta) {
  const s = sessions.get(activeId);
  if (!s) return;
  const next = stepEffort(effortId(s), modelFamily(s.model), delta);
  if (next) chooseEffort(next);
}
sessionEffortDownBtn.onclick = () => stepActiveEffort(-1);
sessionEffortUpBtn.onclick = () => stepActiveEffort(1);

const EFFORT_STEP_STORE = 'ide.effortStepButtons';
// On unless the user switched it off.
export function isEffortStepButtonsEnabled() {
  return localStorage.getItem(EFFORT_STEP_STORE) !== 'false';
}
export function setEffortStepButtons(on) {
  localStorage.setItem(EFFORT_STEP_STORE, on ? 'true' : 'false');
  sessionEffortBtn.parentElement.classList.toggle('has-steps', !!on);
}
setEffortStepButtons(isEffortStepButtonsEnabled());

sessionEffortBtn.onclick = (e) => {
  e.stopPropagation();
  if (sessionEffortMenu.hidden) openEffortBadgeMenu(); else closeEffortBadgeMenu();
};
document.addEventListener('click', (e) => {
  if (!sessionEffortMenu.hidden && !sessionEffortMenu.contains(e.target) && !sessionEffortBtn.contains(e.target)) closeEffortBadgeMenu();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeEffortBadgeMenu(); });

// The commit button reports commit state: live "Commit N files" while edits
// remain, disabled "Nothing to commit" once empty. A successful commit forgets
// those files (main re-pushes session-meta), so the same button works repeatedly
// across a session — it re-enables as soon as the session edits again.
//
// The count must match what a commit would ACTUALLY commit, not every file the
// session ever touched: `s.fileCount` (trackedFiles) includes empty-patch files —
// ones whose net change vs HEAD is now nothing (already committed elsewhere, or
// edited-then-reverted) — which commit-session drops. `s.diffStat.files` is that
// real committable count (same sessionEntries filter the commit uses), so prefer
// it; fall back to the raw tracked count only until the first stat arrives.
function renderCommitButton(s) {
  // While a commit is in flight (snapshot + the Haiku message call, up to ~30s),
  // this session's button shows a spinner and stays disabled — only this button,
  // so the rest of the app (other sessions, the git pane) is never blocked.
  // `s.committing` lives on the session so switching away and back keeps it.
  if (s.committing) {
    sessionCommitBtn.disabled = true;
    sessionCommitBtn.textContent = 'Writing commit message…';
    return;
  }
  const n = s.diffStat ? s.diffStat.files : s.fileCount;
  sessionCommitBtn.disabled = n === 0;
  sessionCommitBtn.textContent = n ? `Commit ${n} file${n > 1 ? 's' : ''}` : 'Nothing to commit';
}

// A worktree session's button. The count is the session's whole diff against its
// base branch (main computes it with plain git — there is no attribution to do),
// and merging is worth offering even at zero commits ahead only when there is
// something uncommitted, so both cases fold into the same "nothing to merge".
function renderMergeButton(s) {
  if (s.merging) {
    sessionMergeBtn.disabled = true;
    sessionMergeLabel.textContent = t('worktree.merging');
    return;
  }
  if (s.worktreeState === 'missing' || s.worktreeState === 'removed') {
    sessionMergeBtn.disabled = true;
    sessionMergeLabel.textContent = t('worktree.merge');
    sessionMergeBtn.title = t(s.worktreeState === 'removed' ? 'worktree.removed' : 'worktree.missing');
    return;
  }
  const changed = s.diffStat ? s.diffStat.files : s.fileCount;
  const n = nothingToMerge(s) ? 0 : changed;
  sessionMergeBtn.disabled = n === 0;
  sessionMergeLabel.textContent = n
    ? t('worktree.mergeN').replace('{n}', String(n))
    : t('worktree.nothingToMerge');
  sessionMergeBtn.title = s.branch ? t('worktree.mergeBranch').replace('{branch}', s.branch) : '';
}

// Revert de-applies this session's edits, so it enables on the same condition as
// commit: the real committable count (`s.diffStat.files`, falling back to the raw
// tracked count until the first stat arrives). It also stays disabled while a
// commit is in flight, since that snapshot is mid-change.
function renderRevertButton(s) {
  const n = s.diffStat ? s.diffStat.files : s.fileCount;
  sessionRevertBtn.disabled = s.committing || n === 0;
}

// The Diff button shows this session's net change as a green +added / red
// -removed badge and is disabled when the session changed nothing. The counts
// come from `s.diffStat` (computed by main); until that first arrives we fall
// back to the tracked-file count so the button still enables when there is work.
function renderDiffButton(s) {
  const ds = s.diffStat;
  const hasChange = ds ? ds.files > 0 : s.fileCount > 0;
  sessionDiffBtn.disabled = !hasChange;
  if (ds && ds.files > 0) {
    sessionDiffAdd.textContent = '+' + ds.additions;
    sessionDiffDel.textContent = '-' + ds.deletions;
    sessionDiffAdd.style.display = '';
    sessionDiffDel.style.display = '';
  } else {
    sessionDiffAdd.style.display = 'none';
    sessionDiffDel.style.display = 'none';
  }
}

// Mirror a session's diff stat onto its sidebar row as a small green/red badge,
// when the setting is on and the session has net changes — otherwise hide it.
function renderRowDiff(s) {
  applyScope(s); // rows built after a scope was set still need the highlight
  if (s.wtMark) {
    s.wtMark.style.display = s.worktree ? '' : 'none';
    const settled = nothingToMerge(s);
    s.wtMark.classList.toggle('settled', settled);
    s.wtMark.title = [s.branch, settled && t('worktree.nothingToMerge')].filter(Boolean).join(' · ');
  }
  const el = s.diffBadge;
  if (!el) return;
  const ds = s.diffStat;
  if (sessionDiffBadge && ds && ds.files > 0) {
    el.innerHTML = `<span class="sess-diff-add">+${ds.additions}</span><span class="sess-diff-del">-${ds.deletions}</span>`;
    el.style.display = '';
  } else {
    el.style.display = 'none';
  }
}

// Pull this session's diff stat from main and re-render its button. Debounced per
// session so a burst of edits (or a background session churning) doesn't spawn a
// git diff per keystroke. Driven off every session-meta — which main pushes for
// the active AND background sessions — so a session working out of view keeps its
// badge current; also on restore and select.
const diffStatTimers = new Map();
function refreshDiffStat(id) {
  if (diffStatTimers.has(id)) clearTimeout(diffStatTimers.get(id));
  diffStatTimers.set(id, setTimeout(async () => {
    diffStatTimers.delete(id);
    const s = sessions.get(id);
    if (!s) return;
    try { s.diffStat = await window.api.sessionDiffStat(id); } catch { return; }
    renderRowDiff(s); // every session: keep out-of-view rows' badges current
    if (id === activeId) {
      if (s.worktree) renderMergeButton(s);
      else { renderCommitButton(s); renderRevertButton(s); }
      renderDiffButton(s);
    }
  }, 350));
}

// Re-validate every session's diff stat. A session's count is computed against
// HEAD, so it goes stale whenever HEAD moves underneath it — a commit from the
// main git pane, a commit from another session, or a file changed on disk — none
// of which fire that session's own session-meta. The git pane calls this from
// refreshGit() (the choke point hit after any commit, on the poll, and on focus)
// whenever the working-tree state actually changed, so a button reading
// "Commit 2 files" corrects to "Nothing to commit" without the user opening the
// diff to force it. Each per-session refresh is debounced, so duplicate triggers
// (this plus a concurrent session-meta) coalesce.
export function refreshAllDiffStats() {
  // Only the ACTIVE session re-validates here. A stat spawns several git
  // processes, so fanning out to every row on the 3s poll is what buried main
  // under a git-process queue with tens of sessions (archived rows already
  // learned this lesson — hundreds fanning out on launch made the app crawl).
  // A background row stays current through its own session-meta (its edits) and
  // re-validates against a moved HEAD when it's selected (selectSession).
  const s = sessions.get(activeId);
  if (!s || s.archived) return;
  if (s.worktree || s.fileCount || (s.diffStat && s.diffStat.files)) refreshDiffStat(s.id);
}

export function fit(s) {
  if (!s || !s.fit || !s.term) return; // suspended sessions have no terminal
  try {
    s.fit.fit();
    const { cols, rows } = s.term;
    if (cols === s.lastCols && rows === s.lastRows) return;
    s.lastCols = cols;
    s.lastRows = rows;
    window.api.resize(s.id, cols, rows);
  } catch { /* container hidden / closing */ }
}

// Reflow the on-screen terminal(s) (used by the window-resize + pane drags).
export function fitActive() {
  if (!activeId) return;
  fit(sessions.get(activeId));
  const partner = splitPartner(splitIds, activeId);
  if (partner) fit(sessions.get(partner));
}

// One pane of a double session is going away (archived or closed): the other
// pane takes the whole center and the focus.
function collapseSplitWithout(id) {
  const partner = splitPartner(splitIds, id);
  if (!partner) return;
  splitIds = null;
  selectSession(partner);
}

// Row click. Shift+click opens the clicked session beside the active one (see
// session-split.js for the rules); a plain click shows it alone.
function onRowClick(id, e) {
  const shift = e.shiftKey && doubleSessionEnabled;
  splitIds = splitAfterClick({ split: splitIds, activeId, clickedId: id, shift, eligible: isSplittableId });
  selectSession(id);
}

function sessionForDictation(target) {
  if (!(target instanceof Element) || target.closest('button')) return null;
  const row = target.closest('#session-list > li[data-id]');
  const pane = target.closest('.term-container');
  const s = sessions.get(row?.dataset.id || pane?.dataset.sessionId);
  return s && !s.archived ? s : null;
}

let forceClickedRow = null;
window.addEventListener('pointerdown', () => { forceClickedRow = null; }, true);

function dictateIntoSession(s, target, forceClick = false) {
  if (s.li.contains(target)) {
    if (forceClick) forceClickedRow = s.li;
    startRowDictation(s.id, s.li);
    return;
  }
  if (pendingDictation?.id === s.id) {
    pendingDictation = null;
    return;
  }
  const resuming = selectSession(s.id);
  if (!resuming) {
    toggleSessionDictation(s.id);
    return;
  }
  // Selecting a saved row starts its PTY. A later selection or blur cancels the
  // pending gesture so a slow resume can't open the mic after the user moves on.
  const request = { id: s.id };
  pendingDictation = request;
  resuming.then((result) => {
    if (pendingDictation === request && result?.ok && !s.archived) toggleSessionDictation(s.id);
  }).catch(() => {}).finally(() => {
    if (pendingDictation === request) pendingDictation = null;
  });
}

if (navigator.platform.toLowerCase().startsWith('win')) {
  // Win session gestures take priority over xterm's right-click paste.
  document.addEventListener('contextmenu', (e) => {
    if (e.button !== 2) return;
    const s = sessionForDictation(e.target);
    if (!s) return;
    e.preventDefault();
    e.stopPropagation();
    dictateIntoSession(s, e.target);
  }, true);
}
window.api.onSessionForceClick(({ x, y }) => {
  const target = document.elementFromPoint(x, y);
  const s = sessionForDictation(target);
  if (s) dictateIntoSession(s, target, true);
});
window.addEventListener('blur', () => { pendingDictation = null; });

// Send raw input to the active session (used by explorer drag-drop and "add to chat").
export function sendToActiveSession(text) {
  if (!activeId) return;
  const s = sessions.get(activeId);
  if (!s || !s.term) return; // archived session: nothing to send input to
  window.api.sendInput(activeId, text);
  s.term.focus();
}

// Type a whole prompt into the active session and submit it (the quick-prompts
// picker). Text and Enter go in two steps, like a queued first message, so a long
// prompt is ingested before it's submitted.
export function submitToActiveSession(text) {
  const s = sessions.get(activeId);
  if (!s || !s.term) return false;
  typePromptAfter(activeId, text, 0);
  s.term.focus();
  return true;
}

// The one place a session's terminal pane is created. Single site on purpose: the
// pane carries `data-session-id` for gesture hit testing and voice focus tracking.
function createTermContainer(id) {
  const container = document.createElement('div');
  container.className = 'term-container';
  container.dataset.sessionId = id;
  // Clicking into the unfocused pane of a double session makes it the active one.
  container.addEventListener('focusin', () => { if (id !== activeId && isOnScreen(id)) selectSession(id); });
  hostEl.appendChild(container);
  return container;
}

// Create an xterm.js terminal inside an existing container and wire its
// input/links. Split out from buildTerminal so a suspended session can rebuild
// its terminal into the same container on restore.
function attachTerminal(id, container, repo) {
  const term = createTerminal();
  trackTermTheme(term);
  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  term.open(container);
  attachClipboard(term, { formatImagePath: (p) => `@${p} ` });
  term.onData((data) => window.api.sendInput(id, data));
  registerTerminalLinks(term, repo);
  return { term, fit: fitAddon };
}

// Build the xterm.js terminal (in its own hidden container) for a session id.
// Used for a fresh session; resuming a suspended one reuses the container via
// attachTerminal — the row, dot, and tracked-file state outlive the terminal.
function buildTerminal(id, repo) {
  const container = createTermContainer(id);
  const { term, fit } = attachTerminal(id, container, repo);
  return { container, term, fit };
}

// Archive a live session: tell main to kill the Claude process (it keeps the
// session entry and all its uncommitted tracked-file state for a later resume)
// and dispose the renderer terminal to free its memory. s.fileCount is untouched, so
// the work stays committable and the tracking history survives the archive.
// `notifyMain: false` when the archive originated elsewhere (a paired phone): main
// has already killed the PTY, so re-sending suspend-session would be a no-op echo.
function suspendSessionUI(s, { notifyMain = true } = {}) {
  if (s.suspended) return;
  if (pendingDictation?.id === s.id) pendingDictation = null;
  stopSessionDictation(s.id);
  s.suspended = true;
  if (notifyMain) window.api.suspendSession(s.id);
  s.pendingOut = null;
  s.pendingChars = 0;
  s.pendingOverflow = false;
  idleFlushIds.delete(s.id);
  if (s.term) {
    if (s.renderer) { s.renderer.dispose(); s.renderer = null; }
    untrackTermTheme(s.term);
    s.term.dispose();
    s.term = null;
    s.fit = null;
  }
  showSuspendedHint(s.container, 'Session archived to free resources — restore it to continue.');
}

// Restore an archived session: respawn its Claude conversation under the same id
// (`--resume`, so main keeps accumulating tracked edits against the same entry)
// and rebuild the terminal in place. The terminal must exist before resume so the
// first pty-data the resumed process emits has somewhere to render.
// Swap the "archived" placeholder for a live terminal. Split out of resumeSessionUI
// because a session restored from a phone is already respawned by the time the
// desktop hears about it: it needs the terminal rebuilt but not a second resume.
function rebuildTerminalUI(s) {
  s.suspended = false;
  s.container.classList.remove('suspended');
  s.container.replaceChildren();
  const { term, fit } = attachTerminal(s.id, s.container, s.repo);
  s.term = term;
  s.fit = fit;
  s.lastCols = 0;
  s.lastRows = 0;
  s.renderer = null; // re-attached by selectSession when this session is shown
  return term;
}

function resumeSessionUI(s) {
  if (s.resuming || !s.suspended) return s.resuming;
  s.resuming = resumeSignedIn(s).finally(() => { s.resuming = null; });
  return s.resuming;
}

// A resumed session runs as an account too: with none signed in, ask first and leave
// the archived placeholder in place if the user backs out.
async function resumeSignedIn(s) {
  if (modelFamily(s.model) !== 'ollama' && !(await ensureSignedInAccount(s.model))) return { ok: false };
  const term = rebuildTerminalUI(s);
  // Archiving deleted this session's worktree, so main rebuilds it first.
  const closeProgress = s.worktreeState === 'removed' ? openProgressDialog(s.id) : null;
  let r;
  try { r = await window.api.resumeSession(s.id, { cols: term.cols || 80, rows: term.rows || 24 }); }
  finally { closeProgress?.(); }
  if (r?.restoreFailed) { // main put it back in the archive
    s.archived = true;
    suspendSessionUI(s, { notifyMain: false });
  }
  return r;
}

// Build the sidebar row (dot + label + restore/close buttons) and wire its
// handlers. Shared by a fresh session and a session restored from disk on startup.
function makeRow(id) {
  const li = document.createElement('li');
  li.dataset.id = id;
  const indicator = document.createElement('span');
  indicator.className = 'sess-indicator';
  const dot = document.createElement('span');
  dot.className = 'dot idle';
  dot.title = STATE_LABEL.idle;
  indicator.appendChild(dot);
  const rowText = document.createElement('span');
  rowText.className = 'sess-row-text';
  const label = document.createElement('span');
  label.className = 'sess-label';
  label.textContent = t('session.unnamed');
  const attention = document.createElement('span');
  attention.className = 'sess-attention';
  attention.dataset.i18n = 'session.stateNeedsInput';
  attention.textContent = t(attention.dataset.i18n);
  attention.hidden = true;
  rowText.append(label, attention);
  const diffBadge = document.createElement('span');
  diffBadge.className = 'sess-diff';
  diffBadge.style.display = 'none';
  // Marks a session that runs in its own worktree. Shown before the diff badge so
  // the "is this isolated" answer sits next to the "how much did it change" one.
  const wtMark = document.createElement('span');
  wtMark.className = 'sess-wt';
  wtMark.innerHTML = BRANCH_ICON;
  wtMark.style.display = 'none';
  const restore = document.createElement('button');
  restore.className = 'sess-restore';
  restore.title = 'Restore session';
  restore.textContent = '↩';
  restore.onclick = (e) => { e.stopPropagation(); setArchived(id, false); };
  const close = document.createElement('button');
  close.className = 'sess-close';
  close.title = 'Archive session';
  close.innerHTML = ARCHIVE_ICON;
  // The archive button only ever archives; archived rows hide it (CSS) and expose
  // the trash button below for permanent deletion. Middle-clicking a live row also
  // archives it (matching the git-pane terminal tabs).
  const archiveOrDelete = () => {
    const s = sessions.get(id);
    if (s && s.archived) closeSession(id);
    else setArchived(id, true);
  };
  close.onclick = (e) => { e.stopPropagation(); setArchived(id, true); };
  const del = document.createElement('button');
  del.className = 'sess-delete';
  del.title = 'Delete session permanently';
  del.innerHTML = TRASH_ICON;
  // Permanent deletion can't be undone, so it arms on the first click (the comic
  // bubble prompts the confirm) and only deletes on the second — the same two-click
  // pattern as the git pane's discard/revert buttons.
  del.onclick = (e) => {
    e.stopPropagation();
    if (!del.classList.contains('armed')) {
      del.classList.add('armed');
      del.title = t('armHint.deleteSession');
      showArmHint(del);
      return;
    }
    hideArmHint();
    closeSession(id);
  };
  li.append(indicator, rowText, wtMark, diffBadge, restore, del, close);
  li.onclick = (e) => {
    if (forceClickedRow === li) { forceClickedRow = null; return; }
    onRowClick(id, e);
  };
  // Shift+click would otherwise extend a text selection across the rows.
  li.onmousedown = (e) => { if (e.shiftKey && doubleSessionEnabled) e.preventDefault(); };
  li.onauxclick = (e) => { if (e.button === 1) { e.preventDefault(); archiveOrDelete(); } };
  listEl.appendChild(li);
  return { li, dot, label, attention, diffBadge, wtMark, closeBtn: close };
}

// Replace a container's contents with the "archived, restore to continue" hint
// shown when a session has no live terminal. Shared by archive and startup-restore.
function showSuspendedHint(container, text) {
  container.classList.add('suspended');
  const hint = document.createElement('div');
  hint.className = 'term-suspended-hint';
  hint.textContent = text;
  container.replaceChildren(hint);
}

// `opts.model` / `opts.subagentModel` override the saved settings defaults for
// this one session (the per-session picker passes them); omitted means use the
// defaults. `opts.select === false` builds the row without switching to it (a voice
// hold boots its session in the background). Resolves to the new id, or undefined. The chosen models ride to main, which turns them into the CLI's
// ANTHROPIC_MODEL / CLAUDE_CODE_SUBAGENT_MODEL env (see src/main/agent-models.js).
export async function newSession(opts = {}) {
  // Don't spawn a session if the Claude Code CLI is missing — guide the user to
  // install it first (the gate re-checks and shows the setup dialog if needed).
  if (!(await ensureClaude())) return;
  const model = opts.model || getSessionModel();
  // A codex: model needs the Codex CLI too — its gate is optional: closing the
  // wizard means "not now", and the session simply isn't created (the user picks
  // another model instead).
  if ((modelFamily(model) === 'codex' || modelFamily(model) === 'chatgpt') && !(await ensureCodex())) return;
  if (modelFamily(model) === 'agy' && !(await window.api.checkAgy()).installed) {
    openDialog({ title: 'Antigravity', body: t('agy.notInstalled'), buttons: [{ label: t('warn.ok'), value: true, variant: 'primary' }] });
    return;
  }
  // Every provider but local models needs a signed-in account (or a saved key): with
  // none, the add-account or add-key dialog opens first, and closing it means "not now".
  if (modelFamily(model) !== 'ollama' && !(await ensureSignedInAccount(model))) return;
  const subagentModel = opts.subagentModel || getSubagentModel();
  // Worktree mode: ask what to copy (first time in a project only), then keep a
  // progress dialog up for the whole copy. `forceMainTree` is how the
  // merge-conflict hand-off (and anything else that must run against the project
  // itself) opts out.
  const wt = isWorktreeMode() && !opts.forceMainTree ? await prepareWorktree() : null;
  if (isWorktreeMode() && !opts.forceMainTree && !wt) return; // backed out of the copy choice
  // probe a size from a temporary fit after open
  let res;
  try {
    res = await window.api.newSession({
      cols: 80, rows: 24, model, subagentModel, effort: opts.effort || getSessionEffort(),
      forceMainTree: !!opts.forceMainTree,
    });
  } finally {
    wt?.done();
  }
  // Cancelling the copy is a deliberate act, not a failure: main has already rolled
  // the half-built tree back, so there is nothing to report. (`canceled` is the
  // session being closed mid-copy; `code === 'canceled'` is the dialog's Cancel.)
  if (res && (res.canceled || res.code === 'canceled')) return;
  // Main refuses a session whose provider has no account (a sign-in elsewhere was undone meanwhile).
  if (res && res.code === 'noAccount') {
    await noticeDialog({ title: t('accounts.noAccountTitle'), message: t('accounts.noAccountBody') });
    return;
  }
  if (res && res.error && !res.id) {
    await noticeDialog({ title: t('worktree.createFailedTitle'), message: res.error });
    return;
  }
  // A failed spawn already raised a session-error dialog from main; bail rather
  // than build a broken row around a missing id.
  if (!res || !res.id) return;
  const id = res.id;
  if (res.repo) currentRepo = res.repo;
  const repo = res.repo || currentRepo;

  // The sessions-changed push racing this call may have adopted the row already
  // (both paths build the same live row) — reuse it rather than duplicating it.
  if (!sessions.has(id)) {
    const { container, term, fit: fitAddon } = buildTerminal(id, repo);
    const row = makeRow(id);
    sessions.set(id, { id, repo, term, fit: fitAddon, container, ...row, state: 'idle', firstPrompt: '', name: '', fileCount: 0, archived: false, suspended: false, model: res.model || model, effort: res.effort || '', worktree: res.worktree || '', branch: res.branch || '', worktreeState: res.worktreeState || '' });
    if (opts.select === false) applyTabFilter();
  }
  if (opts.select !== false) setTab('active', id);
  return id;
}

// Spawn a fresh session and pre-type a message into it (e.g. the git pane handing
// off a merge/conflict resolution). Claude's input box isn't ready the instant the
// PTY spawns, so the message waits for the TUI (see shared/prompt-timing.js). The
// text and the Enter are sent in two steps so the TUI registers the input before
// submit.
const pendingPrompts = new Map(); // id → text waiting for the session's first output
const firstOutputAt = new Map();  // id → when the session first printed
export async function newSessionWithPrompt(text, opts = {}) {
  const id = await newSession(opts);
  if (id) submitPromptWhenReady(id, text);
}

function typePromptAfter(id, text, delay) {
  setTimeout(() => window.api.sendInput(id, text), delay);
  setTimeout(() => window.api.sendInput(id, '\r'), delay + promptSubmitDelay(text));
}

function submitPromptWhenReady(id, text) {
  const delay = promptTypingDelay(firstOutputAt.get(id), Date.now());
  if (delay === null) pendingPrompts.set(id, text);
  else typePromptAfter(id, text, delay);
}

// A session for a voice hold, booted the moment the hold becomes a recording, so
// the agent starts up while the user is still talking. Releasing reveals it at once
// and the transcript is typed in as soon as it's decoded; a cancelled or empty hold
// closes it. Worktree mode opens dialogs (the first-time copy choice, the copy
// progress), and those can't come up under a held button, so there the session is made on submit.
export function startVoiceDraft(opts = {}) {
  const background = isWorktreeMode() ? null : newSession({ ...opts, select: false }).catch(() => undefined);
  let discarded = false;
  return {
    async reveal() {
      const id = await background;
      if (id && !discarded && sessions.has(id)) setTab('active', id);
    },
    async submit(text) {
      const id = await background;
      if (id && sessions.has(id)) {
        setTab('active', id);
        submitPromptWhenReady(id, text);
      } else {
        await newSessionWithPrompt(text, opts);
      }
    },
    async discard() {
      discarded = true;
      const id = await background;
      if (id) closeSession(id);
    },
  };
}

// Rebuild a row for a session restored from disk on startup. It has no live
// terminal yet (the Claude process can't outlive the app); the placeholder invites
// the user to resume it, which selectSession does on demand. Its tracked-file list
// is intact, so the commit button works against it before it's even resumed.
function restoreSessionRow(meta) {
  const { id, repo, firstPrompt, name, archived, fileCount, state, model, effort, worktree, branch, worktreeState } = meta;
  const container = createTermContainer(id);
  showSuspendedHint(container, archived
    ? 'Session archived — restore it to continue.'
    : 'Session restored — select to resume.');
  const row = makeRow(id);
  const shown = name || (firstPrompt && firstPrompt.split('\n')[0]);
  if (shown) row.label.textContent = shown;
  // Carry the persisted status dot across the restart: finished stays green,
  // committed stays purple, an untouched session stays gray, and only a session
  // that was actively running reopens red (interrupted). Selecting it resumes the
  // Claude process, which then drives the dot live again.
  const s = { id, repo: repo || '', term: null, fit: null, container, ...row, state: state || 'idle', firstPrompt: firstPrompt || '', name: name || '', fileCount: fileCount || 0, archived, suspended: true, model: model || '', effort: effort || '', worktree: worktree || '', branch: branch || '', worktreeState: worktreeState || '' };
  sessions.set(id, s);
  renderSessionState(s);
  renderRowDiff(s);
}

// On startup, pull the persisted sessions from main and rebuild the list, then
// surface the first active one (selecting it resumes its Claude process).
export async function restoreSessions() {
  // Resolve the open PROJECT first so the restored list is filtered to it from the
  // start (a session belongs to the project it was created in — a worktree session
  // included, whose own tree is not what the list filters on).
  try { currentRepo = await window.api.getMainRepoPath(); } catch {}
  let list = [];
  try { list = await window.api.getSessions(); } catch { return; }
  if (!Array.isArray(list) || !list.length) return;
  for (const meta of list) restoreSessionRow(meta);
  setTab('active');
  selectFirstVisible();
  // Populate the Diff badges for sessions that left uncommitted work; main has no
  // push trigger for a restored (idle) session, so pull each one's stat once.
  // Active sessions only (refreshAllDiffStats skips archived ones): each stat
  // spawns several git processes, and most restored sessions sit archived and
  // unseen — computing all of them here is what used to make the app crawl on
  // launch. An archived row keeps its tracked-file-count fallback and gets a real
  // stat only when it's unarchived.
  refreshAllDiffStats();
  // The branch glyph's color needs a stat for every live worktree row, not just the
  // selected one. Once per launch; main limits how many run at a time.
  for (const s of sessions.values()) if (s.worktree && !s.archived) refreshDiffStat(s.id);
}

// Build a live row for a session that was created on another client (a paired
// phone): its Claude process is already running in main, so it gets a real terminal
// straight away — pty-data is broadcast to every client, so both screens show the
// same conversation.
function adoptSession(meta) {
  const repo = meta.repo || currentRepo || '';
  const { container, term, fit } = buildTerminal(meta.id, repo);
  const row = makeRow(meta.id);
  const shown = meta.name || (meta.firstPrompt && meta.firstPrompt.split('\n')[0]);
  if (shown) row.label.textContent = shown;
  const s = {
    id: meta.id, repo, term, fit, container, ...row, state: meta.state || 'idle',
    firstPrompt: meta.firstPrompt || '', name: meta.name || '', fileCount: meta.fileCount || 0,
    archived: false, suspended: false, model: meta.model || '', effort: meta.effort || '',
    worktree: meta.worktree || '', branch: meta.branch || '', worktreeState: meta.worktreeState || '',
  };
  sessions.set(meta.id, s);
  renderSessionState(s);
  renderRowDiff(s);
}

// Main owns the session set and pushes the whole list whenever it changes, so a
// session created/archived/restored/deleted on a paired phone lands here and the
// desktop list follows it (and vice versa — our own changes arrive back as an echo
// that reconciles to a no-op, since the UI already matches).
function syncSessions(list) {
  if (!Array.isArray(list)) return;
  const seen = new Set();
  for (const meta of list) {
    seen.add(meta.id);
    const s = sessions.get(meta.id);
    if (!s) {
      // A running session needs a terminal to render into; a stopped one gets the
      // usual "restore me" placeholder.
      if (meta.live) adoptSession(meta);
      else restoreSessionRow(meta);
    } else {
      // Worktree facts can move under an existing row: a worktree finishes seeding,
      // or its directory goes missing between runs. The Merge button and the row's
      // branch mark both read these, so keep them fresh on every list push.
      if (meta.worktree !== s.worktree || meta.worktreeState !== s.worktreeState) {
        s.worktree = meta.worktree || '';
        s.branch = meta.branch || '';
        s.worktreeState = meta.worktreeState || '';
        renderRowDiff(s);
        if (s.worktree && !s.archived) refreshDiffStat(s.id);
        if (activeId === s.id) updateSessionBar();
      }
      const next = reconcileArchived(s.archived, s.pendingArchived, meta.archived);
      s.pendingArchived = next.pending;
      if (next.archived !== s.archived) {
        s.archived = next.archived;
        // Main has already killed the PTY, so mirror it in the UI only.
        if (next.archived) suspendSessionUI(s, { notifyMain: false });
      }
      // A session can come alive without its archived flag moving at all: a phone
      // opening one that was restored from disk resumes it in main, and this row is
      // still the startup placeholder (archived was false the whole time). So key the
      // rebuild off the PTY being live rather than off an archive→active edge, or the
      // desktop sits on "select to resume" while the session is already running.
      // An archived row never rebuilds: a `live` flag on it is a push from before
      // main handled our archive, and the PTY is about to be killed.
      if (meta.live && s.suspended && !s.archived) rebuildTerminalUI(s);
    }
  }
  for (const id of [...sessions.keys()]) if (!seen.has(id)) removeSessionUI(id);
  applyTabFilter();
  const cur = sessions.get(activeId);
  if (!cur || !sessionInView(cur)) selectFirstVisible();
}

// Tear down a session's UI without telling main to kill it (used both for an
// explicit close and when main evicts an old session past the storage budget).
function removeSessionUI(id) {
  const s = sessions.get(id);
  if (!s) return;
  if (pendingDictation?.id === id) pendingDictation = null;
  stopSessionDictation(id);
  collapseSplitWithout(id);
  clearTimeout(s.finishAnim);
  if (diffStatTimers.has(id)) { clearTimeout(diffStatTimers.get(id)); diffStatTimers.delete(id); }
  s.pendingOut = null;
  s.pendingChars = 0;
  idleFlushIds.delete(id);
  clearSeenImages(id);
  if (s.term) { if (s.renderer) s.renderer.dispose(); untrackTermTheme(s.term); s.term.dispose(); }
  s.container.remove();
  s.li.remove();
  sessions.delete(id);
  pendingPrompts.delete(id);
  firstOutputAt.delete(id);
  if (activeId === id) {
    activeId = null;
    selectFirstVisible();
  }
}

// Closing a worktree session decides the fate of its checkout. Main answers
// 'unmerged' when the branch still holds work the project doesn't have (or the
// tree is dirty) and touches NOTHING until the user says what to do — so the
// default outcome of a stray click can never be "your work is gone".
async function closeSession(id) {
  const s = sessions.get(id);
  if (!s) return;
  if (!s.worktree) { window.api.killSession(id); removeSessionUI(id); return; }
  const r = await window.api.closeSession(id);
  if (r && r.ok) { removeSessionUI(id); return; }
  if (!r || r.code !== 'unmerged') { removeSessionUI(id); return; }
  const lost = [
    r.unmerged ? t('worktree.lostCommits').replace('{n}', String(r.unmerged)) : '',
    r.dirtyFiles ? t('worktree.lostFiles').replace('{n}', String(r.dirtyFiles)) : '',
  ].filter(Boolean).join(', ');
  const choice = await openDialog({
    title: t('worktree.closeUnmergedTitle'),
    body: t('worktree.closeUnmergedBody').replace('{branch}', r.branch || '').replace('{lost}', lost),
    cancelValue: null,
    buttons: [
      { label: t('worktree.cancel'), value: null, variant: 'secondary' },
      { label: t(r.exists ? 'worktree.keepWorktree' : 'worktree.keepBranch'), value: 'keep', variant: 'primary' },
      { label: t('worktree.deleteAnyway'), value: 'delete', variant: 'danger' },
    ],
  });
  if (!choice) return; // session stays exactly as it was
  await window.api.closeSession(id, choice);
  removeSessionUI(id);
}

// --- session-bar buttons: commit / revert just this session's work ---
sessionCommitBtn.onclick = async () => {
  if (!activeId) return;
  const s = sessions.get(activeId);
  if (s.committing) return; // a commit is already in flight for this session
  // The session is still working (yellow); its file set may be mid-change, so
  // confirm before committing a moving target.
  if ((s.state === 'working' || s.state === 'bg-agents') && !(await confirmDialog({
    title: 'Commit while running?',
    message: 'This session is still running. Its files may still be changing. Commit now anyway?',
    ok: 'Commit',
  }))) return;
  s.committing = true; // spinner + blocks re-clicks until the message is authored and the commit lands
  s.commitMsg = '';
  updateSessionBar();
  let r;
  try { r = await window.api.commitSession(s.id); }
  finally { s.committing = false; }
  if (r.ok) setState(s.id, 'pushed'); // the file list (→ button) is refreshed by the session-meta main re-pushes
  else { s.commitMsg = r.stderr || 'Commit failed'; s.commitMsgClass = 'err'; }
  if (activeId === s.id) updateSessionBar();
  refreshGit();};

// Two-click revert: first click arms, second de-applies just this session's edits.
sessionRevertBtn.onclick = async () => {
  if (!activeId) return;
  if (!sessionRevertBtn.classList.contains('armed')) {
    sessionRevertBtn.classList.add('armed');
    sessionRevertBtn.textContent = 'Sure?';
    showArmHint(sessionRevertBtn);
    return;
  }
  hideArmHint();
  sessionRevertBtn.classList.remove('armed');
  sessionRevertBtn.textContent = 'Revert';
  const s = sessions.get(activeId);
  s.commitMsg = '';
  updateSessionBar();
  const r = await window.api.revertSession(s.id);
  const skipped = r.skipped && r.skipped.length;
  s.commitMsg = !r.ok ? (r.stderr || 'Revert failed')
    : skipped ? `Reverted; ${skipped} file${skipped > 1 ? 's' : ''} skipped (also edited by another session)`
    : 'Reverted';
  s.commitMsgClass = r.ok && !skipped ? 'ok' : 'err';
  if (activeId === s.id) updateSessionBar();
  refreshGit();};

// Type a prompt into a live session and submit it. The Enter is a SEPARATE write
// after a settle that scales with the text: bundling a carriage return with a multi-line paste
// submits before Claude's TUI has finished ingesting it, so the prompt fires
// half-typed.
function typePrompt(id, text) {
  window.api.sendInput(id, text);
  setTimeout(() => window.api.sendInput(id, '\r'), Math.min(3000, 400 + text.length / 4));
}

// Two-click merge: it lands commits on the project's branch, so it arms like
// Revert rather than firing on a single click.
sessionMergeBtn.onclick = async () => {
  if (!activeId) return;
  const s = sessions.get(activeId);
  if (!s || s.merging) return;
  if (!sessionMergeBtn.classList.contains('armed')) {
    sessionMergeBtn.classList.add('armed');
    sessionMergeLabel.textContent = t('worktree.mergeSure');
    showArmHint(sessionMergeBtn);
    return;
  }
  hideArmHint();
  sessionMergeBtn.classList.remove('armed');
  if ((s.state === 'working' || s.state === 'bg-agents') && !(await confirmDialog({
    title: t('worktree.mergeRunningTitle'),
    message: t('worktree.mergeRunningBody'),
    ok: t('worktree.merge'),
  }))) { updateSessionBar(); return; }
  s.merging = true;
  s.commitMsg = '';
  updateSessionBar();
  let r;
  try { r = await window.api.mergeSession(s.id); }
  finally { s.merging = false; }
  if (r.ok) {
    s.commitMsg = r.noop ? t('worktree.mergeNoop') : t('worktree.merged').replace('{base}', r.base || '');
    s.commitMsgClass = 'ok';
    setState(s.id, 'pushed');
  } else if (r.needsMerge) {
    // The base branch moved somewhere that conflicts. The worktree was left clean
    // (main aborted the merge), and the session that wrote the code is the one
    // best placed to resolve it — so the offer goes to THIS session's terminal.
    s.commitMsg = t('worktree.mergeConflict');
    s.commitMsgClass = 'err';
    updateSessionBar();
    if (await confirmDialog({ title: t('worktree.conflictTitle'), message: t('worktree.conflictBody'), ok: t('git.letClaude') })) {
      const where = t('worktree.conflictPrompt').replace('{base}', r.base || '').replace('{branch}', r.branch || '');
      typePrompt(s.id, [t('git.mergePrompt'), where, r.stderr || ''].filter(Boolean).join('\n\n'));
    }
  } else {
    s.commitMsg = MERGE_ERRORS[r.code] ? t(MERGE_ERRORS[r.code]) : (r.stderr || t('worktree.mergeFailed'));
    s.commitMsgClass = 'err';
  }
  if (activeId === s.id) updateSessionBar();
  refreshGit();
};

// Refusals the merge reports as a code rather than raw git output, because each
// has a specific thing the user has to do first.
const MERGE_ERRORS = {
  'detached-main': 'worktree.errDetachedMain',
  'dirty-main': 'worktree.errDirtyMain',
  'not-ready': 'worktree.errNotReady',
  'not-a-worktree': 'worktree.errNotWorktree',
};

sessionArchiveBtn.onclick = () => { if (activeId) setArchived(activeId, true); };

// Sidebar "clear": main archives every idle session of the open project (the same
// handler the phone's clean button calls, so both clean the same set) and pushes
// the list once; syncSessions mirrors the archive and re-selects a visible row.
// Nothing is archived optimistically here — main checks for background work first.
document.getElementById('sessions-clear').onclick = async (e) => {
  e.currentTarget.disabled = true;
  await window.api.archiveIdleSessions().catch(() => null);
  updateSessionHeadButtons();
};

// Sidebar "delete archived": permanently removes every archived session of the open
// project, but only after the user approves a confirm dialog that names the count.
// Main keeps worktree sessions that still hold unmerged work; syncSessions mirrors
// the removals from its single push.
document.getElementById('sessions-delete-archived').onclick = async (e) => {
  const count = [...sessions.values()].filter((s) => s.archived && s.repo === currentRepo).length;
  if (!count) return;
  const approved = await openDialog({
    title: t('sessions.deleteArchivedTitle'),
    body: t('sessions.deleteArchivedBody').replace('{n}', String(count)),
    cancelValue: false,
    buttons: [
      { label: t('sessions.cancel'), value: false, variant: 'secondary' },
      { label: t('sessions.deleteArchivedConfirm').replace('{n}', String(count)), value: true, variant: 'danger' },
    ],
  });
  if (!approved) return;
  e.currentTarget.disabled = true;
  await window.api.deleteArchivedSessions().catch(() => null);
  updateSessionHeadButtons();
};

// Sidebar "continue": main types "continue" into every interrupted (red) session
// of the open project, resuming the ones restored from disk first.
document.getElementById('sessions-continue').onclick = async (e) => {
  e.currentTarget.disabled = true;
  await window.api.continueInterruptedSessions().catch(() => null);
  updateSessionHeadButtons();
};

// Sidebar "send": one prompt typed into every active session of the open project
// whose state group is ticked. The text field holds focus throughout (ticking a box
// hands it back), so typing and Enter alone send it. The ticks persist per app run.
let broadcastKinds = DEFAULT_BROADCAST_KINDS;

function sessionRows() {
  return [...sessions].map(([id, s]) => ({ id, repo: s.repo, archived: s.archived, state: s.state }));
}

document.getElementById('sessions-broadcast').onclick = async () => {
  const counts = countByKind(sessionRows(), currentRepo);
  const list = document.createElement('div');
  list.className = 'broadcast-list';
  const boxes = BROADCAST_KINDS.map((kind) => {
    const row = document.createElement('label');
    row.className = 'broadcast-row';
    row.classList.toggle('is-empty', !counts[kind]);
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = broadcastKinds.includes(kind);
    box.dataset.kind = kind;
    const name = document.createElement('span');
    name.className = 'broadcast-name';
    name.textContent = t(`sessions.broadcastKind.${kind}`);
    const count = document.createElement('span');
    count.className = 'broadcast-count';
    count.textContent = String(counts[kind]);
    row.append(box, name, count);
    list.append(row);
    return box;
  });
  const tickedKinds = () => boxes.filter((b) => b.checked).map((b) => b.dataset.kind);

  const text = await openDialog({
    title: t('sessions.broadcastTitle'),
    content: list,
    input: { placeholder: t('sessions.broadcastPlaceholder') },
    buttons: [
      { label: t('sessions.cancel'), value: null },
      { label: t('sessions.broadcastSend'), value: (typed) => typed, variant: 'primary' },
    ],
    onOpen: ({ dlg }) => {
      const input = dlg.querySelector('.dlg-input');
      const send = dlg.querySelector('.dlg-btn-primary');
      // The Send button names how many sessions it reaches, and is off while that
      // is none or nothing is typed (Enter clicks it, so Enter is off too).
      const refresh = () => {
        const n = broadcastTargetIds(sessionRows(), currentRepo, tickedKinds()).length;
        send.textContent = t('sessions.broadcastSendN').replace('{n}', String(n));
        send.disabled = !n || !input.value.trim();
      };
      input.addEventListener('input', refresh);
      for (const box of boxes) box.addEventListener('change', () => { refresh(); input.focus(); });
      refresh();
    },
  });
  broadcastKinds = tickedKinds();
  if (!text) return;
  const ids = broadcastTargetIds(sessionRows(), currentRepo, broadcastKinds);
  if (ids.length) await window.api.sendPromptToSessions(ids, text).catch(() => null);
};

// Mirrors main's BUSY_STATES (session-query-lib.js): sessions a bulk clean leaves alone.
const CLEAN_SKIPS_STATES = new Set(['working', 'bg-agents', 'needs-input']);

// Only a move into/out of a busy or interrupted state can change either button.
function affectsHeadButtons(prev, state) {
  return CLEAN_SKIPS_STATES.has(prev) !== CLEAN_SKIPS_STATES.has(state)
    || (prev === 'interrupted') !== (state === 'interrupted');
}

// "send" is enabled while the open project has any active session, "clear" while
// it has one that isn't busy (main may still skip one with background work), and
// "continue" while it has an interrupted one. Looked up on use: applyTabFilter can
// run before this part of the module has.
function updateSessionHeadButtons() {
  let anyActive = false;
  let anyIdle = false;
  let anyInterrupted = false;
  let anyArchived = false;
  for (const [, s] of sessions) {
    if (currentRepo !== undefined && s.repo !== currentRepo) continue;
    if (s.archived) { anyArchived = true; continue; }
    anyActive = true;
    if (!CLEAN_SKIPS_STATES.has(s.state)) anyIdle = true;
    if (s.state === 'interrupted') anyInterrupted = true;
  }
  document.getElementById('sessions-broadcast').disabled = !anyActive;
  document.getElementById('sessions-clear').disabled = !anyIdle;
  document.getElementById('sessions-continue').disabled = !anyInterrupted;
  document.getElementById('sessions-delete-archived').disabled = !anyArchived;
}

// --- per-session Diff dialog: floats over the live terminal (kept alive behind
// it, so the user doesn't lose track of which session it is). Closes on the ×, on
// any click outside the panel (so they can go straight to committing), on Escape,
// and when the session changes.
let diffDialogId = null;
let diffTextMode = 'unified'; // 'unified' (single column) | 'split' (side-by-side); persists across opens
let diffMode = diffTextMode;  // diffTextMode, or 'story' (the animated replay) for this open only
let diffPatchText = null;   // the open dialog's patch, kept so the mode toggle re-renders without re-fetching
let storyPlayer = null;     // the Story mode's player, alive while that mode is showing

function destroyStoryPlayer() {
  storyPlayer?.destroy();
  storyPlayer = null;
}

function closeDiffDialog() {
  if (diffDialogId === null) return;
  diffDialogId = null;
  diffPatchText = null;
  destroyStoryPlayer();
  diffOverlay.hidden = true;
  diffDialogBody.innerHTML = '';
  document.removeEventListener('mousedown', onDiffOutside, true);
  document.removeEventListener('keydown', onDiffKey, true);
}

// Render the held patch in the active mode and reflect it on the toggle buttons.
function renderDiffDialog() {
  diffModeUnifiedBtn.classList.toggle('active', diffMode === 'unified');
  diffModeSplitBtn.classList.toggle('active', diffMode === 'split');
  diffModeStoryBtn.classList.toggle('active', diffMode === 'story');
  diffPanel.classList.toggle('split', diffMode === 'split');
  diffPanel.classList.toggle('story', diffMode === 'story');
  if (diffMode === 'story') { showStory(diffDialogId); return; }
  destroyStoryPlayer();
  if (diffPatchText == null) return;
  if (diffMode === 'split') renderDiffSplitInto(diffDialogBody, diffPatchText, null);
  else renderDiffInto(diffDialogBody, diffPatchText, null, true);
}

function setDiffMode(mode) {
  if (diffMode === mode) return;
  diffMode = mode;
  if (mode !== 'story') diffTextMode = mode;
  renderDiffDialog();
}

// Story mode: the session's change replayed as an animated diagram. The player
// can step through every agent that changed something, one after another, and
// jump to whichever agent it is showing.
function storyAgents() {
  return [...sessions.values()]
    .filter((s) => !s.archived && s.diffStat && s.diffStat.files > 0)
    .map((s) => ({ id: s.id, name: s.name || s.label?.textContent || s.id, additions: s.diffStat.additions, deletions: s.diffStat.deletions }));
}

async function showStory(id) {
  if (storyPlayer) { if (storyPlayer.agentId !== id) storyPlayer.show(id); return; }
  diffDialogBody.innerHTML = '';
  const { createStoryPlayer } = await import('./change-story/player.js');
  if (diffMode !== 'story' || diffDialogId === null || storyPlayer) return;
  storyPlayer = createStoryPlayer(diffDialogBody, {
    agents: storyAgents,
    loadStory: (sid) => window.api.sessionChangeStory(sid),
    goToAgent: (sid) => { closeDiffDialog(); selectSession(sid); },
    openFile: async (file, line) => {
      closeDiffDialog();
      const { openFromTree } = await import('./viewer/center.js');
      openFromTree(file, { line });
    },
  });
  storyPlayer.show(id);
}

function onDiffOutside(e) {
  if (diffPanel.contains(e.target) || sessionDiffBtn.contains(e.target)) return;
  closeDiffDialog();
}
function onDiffKey(e) { if (e.key === 'Escape') { e.stopPropagation(); closeDiffDialog(); } }

async function openDiffDialog({ story = false } = {}) {
  const id = activeId;
  const s = sessions.get(id);
  if (!s) return;
  diffDialogId = id;
  diffMode = story ? 'story' : diffTextMode;
  if (story) { diffOverlay.hidden = false; renderDiffDialog(); }
  diffOverlay.hidden = false;
  diffDialogStat.textContent = '';
  diffDialogBody.innerHTML = '<div class="editor-notice">…</div>';
  document.addEventListener('mousedown', onDiffOutside, true);
  document.addEventListener('keydown', onDiffKey, true);
  let r = null;
  try { r = await window.api.sessionDiff(id); } catch { /* gone */ }
  if (diffDialogId !== id) return; // closed or switched while the diff was computing
  // Keep the button's badge in agreement with what the dialog actually shows.
  if (r) { s.diffStat = { additions: r.additions, deletions: r.deletions, files: r.files }; renderCommitButton(s); renderRevertButton(s); renderDiffButton(s); renderRowDiff(s); }
  if (diffMode === 'story') {
    diffDialogStat.innerHTML = r && r.files ? `<span class="sdiff-add">+${r.additions}</span><span class="sdiff-del">-${r.deletions}</span>` : '';
    diffPatchText = r && r.ok ? r.patch : null;
    return;
  }
  if (!r || !r.ok || !r.files) {
    diffPatchText = null;
    diffDialogStat.textContent = '';
    diffDialogBody.innerHTML = '';
    const notice = document.createElement('div');
    notice.className = 'editor-notice';
    notice.textContent = t('session.diffEmpty');
    diffDialogBody.appendChild(notice);
    return;
  }
  diffDialogStat.innerHTML = `<span class="sdiff-add">+${r.additions}</span><span class="sdiff-del">-${r.deletions}</span>`;
  diffPatchText = r.patch;
  renderDiffDialog();
}

sessionDiffBtn.onclick = () => { if (diffDialogId === null) openDiffDialog(); else closeDiffDialog(); };
document.getElementById('session-diff-close').onclick = closeDiffDialog;
diffModeUnifiedBtn.onclick = () => setDiffMode('unified');
diffModeSplitBtn.onclick = () => setDiffMode('split');
diffModeStoryBtn.onclick = () => setDiffMode('story');

// Right-click (or Force Click on macOS) on Diff plays the change as a story.
function openDiffStory() {
  if (sessionDiffBtn.disabled) return;
  if (diffDialogId === null) openDiffDialog({ story: true });
  else setDiffMode('story');
}
sessionDiffBtn.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  e.stopPropagation();
  openDiffStory();
});
window.api.onSessionForceClick(({ x, y }) => {
  if (sessionDiffBtn.contains(document.elementFromPoint(x, y))) openDiffStory();
});

document.getElementById('new-session').onclick = () => newSession();
// Holding it instead records the task by voice (see voice.js).
initHoldToTalk(document.getElementById('new-session'), () => startVoiceDraft());

// Right-clicking New session or a Low/Mid/High button opens a message box above the
// button and boots the session behind it right away (same draft as a voice hold), so
// the agent is up by the time Enter sends the message. Shift+Enter adds a line; Esc
// closes the unused session again.
const centerBody = document.getElementById('center-body');
let closeDraftBox = null;
function openDraftBox(opts) {
  closeDraftBox?.();
  const draft = startVoiceDraft(opts);
  draft.reveal();

  const box = document.createElement('div');
  box.className = 'draft-box';
  const input = document.createElement('textarea');
  input.className = 'draft-box-input';
  input.rows = 3;
  input.placeholder = t('sessions.draftPlaceholder');
  box.appendChild(input);
  centerBody.appendChild(box);
  input.focus();
  // Selecting the booting session (now and again once its terminal is revealed) hands
  // focus to the terminal; take it back for as long as the box is open.
  function keepFocus(e) {
    if (e.target.classList?.contains('xterm-helper-textarea')) input.focus();
  }
  document.addEventListener('focusin', keepFocus, true);

  function close() {
    box.remove();
    document.removeEventListener('mousedown', onOutside, true);
    document.removeEventListener('focusin', keepFocus, true);
    closeDraftBox = null;
  }
  // A click elsewhere keeps a half-written message; only an empty box is dismissed.
  function onOutside(e) {
    if (box.contains(e.target) || input.value.trim()) return;
    close();
    draft.discard();
  }
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); close(); draft.discard(); return; }
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    close();
    draft.submit(text);
  });
  document.addEventListener('mousedown', onOutside, true);
  closeDraftBox = close;
}
function onDraftContextMenu(button, getOpts) {
  button.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    openDraftBox(getOpts());
  });
}
onDraftContextMenu(document.getElementById('new-session'), () => ({}));

// New-session caret menu: the split-button caret opens a dropdown of every model —
// Claude, then Codex, then installed local models, each group under its divider. A row
// spawns a session on that model at the remembered effort and becomes the next session's
// default. The menu pops up above the button and mirrors the recent-folders menu's
// open/close handling.
const modelMenu = document.getElementById('session-model-menu');
const newSessionOptsBtn = document.getElementById('new-session-opts');
function closeModelMenu() {
  if (modelMenu.hidden) return;
  modelMenu.classList.remove('open');
  newSessionOptsBtn.setAttribute('aria-expanded', 'false');
  // Wait for the collapse animation before hiding so it actually plays.
  modelMenu.addEventListener('transitionend', () => { modelMenu.hidden = true; }, { once: true });
}
function openModelMenu() {
  // buildModelMenuItems skips the inherit/default model — the plain New session button already uses it.
  buildModelMenuItems(modelMenu, getSessionModel(), (model) => {
    closeModelMenu();
    setSessionModel(model);
    newSession({ model });
  }, 'model-menu-item');
  modelMenu.hidden = false;
  newSessionOptsBtn.setAttribute('aria-expanded', 'true');
  // Next frame so the un-hidden element transitions from the collapsed state.
  requestAnimationFrame(() => modelMenu.classList.add('open'));
}
newSessionOptsBtn.onclick = (e) => {
  e.stopPropagation();
  if (modelMenu.hidden) openModelMenu(); else closeModelMenu();
};
document.addEventListener('click', (e) => {
  if (!modelMenu.hidden && !modelMenu.contains(e.target) && !newSessionOptsBtn.contains(e.target)) closeModelMenu();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModelMenu(); });

// Optional Low/Mid/High buttons beside New session (Settings → General, off by default):
// one click spawns a session at that effort on the default model. They don't change the
// remembered effort, so the plain New session button keeps its default.
const QUICK_EFFORT_STORE = 'ide.quickEffortButtons';
const quickEffortEl = document.getElementById('new-session-quick');
for (const level of QUICK_EFFORTS) {
  const btn = document.createElement('button');
  btn.className = 'quick-effort-btn';
  btn.dataset.effort = level.id;
  btn.textContent = level.label;
  // Read at click/hold time, so a model picked from the caret menu since is picked up.
  const quickSessionOpts = () => ({ model: getSessionModel(), effort: level.id });
  btn.onclick = () => newSession(quickSessionOpts());
  onDraftContextMenu(btn, quickSessionOpts);
  // Holding it records the task by voice, like New session, at this button's effort.
  initHoldToTalk(btn, () => startVoiceDraft(quickSessionOpts()));
  // Built on hover so the tooltip follows a language change made after startup.
  btn.onmouseenter = () => {
    btn.title = `${t('sessions.newWithEffort').replace('{level}', level.label)} — ${t('voice.holdHint')}`;
  };
  quickEffortEl.appendChild(btn);
}

const quickModelsEl = document.getElementById('new-session-quick-models');
const QUICK_MODEL_STORE = 'ide.quickModelButtons';
const QUICK_MODEL_LIST_STORE = 'ide.quickModels';
export function isQuickModelButtonsEnabled() {
  return localStorage.getItem(QUICK_MODEL_STORE) === 'true';
}
export function getQuickModels() {
  const stored = localStorage.getItem(QUICK_MODEL_LIST_STORE);
  return stored === null ? [...DEFAULT_QUICK_MODELS] : parseQuickModels(stored);
}
export function setQuickModels(ids) {
  localStorage.setItem(QUICK_MODEL_LIST_STORE, JSON.stringify(normalizeQuickModels(ids)));
  renderQuickModelButtons();
}
function renderQuickModelButtons() {
  const buttons = getQuickModels().map((id) => {
    const btn = document.createElement('button');
    btn.className = 'quick-model-btn';
    btn.dataset.model = id;
    btn.setAttribute('aria-keyshortcuts', 'Alt+ArrowUp Alt+ArrowDown');
    btn.textContent = quickModelButtonLabel(modelLabel(gptModelId(id)));
    onDraftContextMenu(btn, () => ({ model: gptModelId(id) }));
    btn.onmouseenter = btn.onfocus = () => {
      const name = modelLabel(gptModelId(id));
      btn.title = `${t('sessions.newWithModelName').replace('{model}', name)} — ${t('sessions.quickModelEffortHint')}`;
    };
    return btn;
  });
  quickModelsListEl.replaceChildren(...buttons);
  quickModelsEl.hidden = !isQuickModelButtonsEnabled() || !buttons.length;
}
const quickModelsListEl = document.getElementById('quick-models-list');
renderQuickModelButtons();
// Installed local models and the GPT route change what a label resolves to.
window.addEventListener('ollama-models-updated', renderQuickModelButtons);
initQuickModelGestures(quickModelsEl, {
  launch: (button, effort) => newSession({ model: gptModelId(button.dataset.model), effort }),
  preview: (button, effort) => {
    if (effort) button.dataset.effortPreview = QUICK_EFFORTS.find((level) => level.id === effort).label;
    else delete button.dataset.effortPreview;
    for (const effortButton of quickEffortEl.children) {
      effortButton.classList.toggle('effort-preview', effortButton.dataset.effort === effort);
    }
  },
});
export function setQuickModelButtons(on) {
  localStorage.setItem(QUICK_MODEL_STORE, on ? 'true' : 'false');
  quickModelsEl.hidden = !on || !getQuickModels().length;
}
setQuickModelButtons(isQuickModelButtonsEnabled());
export function isQuickEffortButtonsEnabled() {
  return localStorage.getItem(QUICK_EFFORT_STORE) === 'true';
}
export function setQuickEffortButtons(on) {
  localStorage.setItem(QUICK_EFFORT_STORE, on ? 'true' : 'false');
  quickEffortEl.hidden = !on;
  quickEffortEl.parentElement.classList.toggle('has-quick', !!on);
}
setQuickEffortButtons(isQuickEffortButtonsEnabled());

for (const btn of sessionTabs.children) btn.onclick = () => setTab(btn.dataset.tab);

// Session keyboard shortcuts, in the capture phase so they win over the focused
// terminal: Shift+↓/↑ cycle to the next/previous visible session (list order,
// wrapping at both ends), and Ctrl/⌘+N opens a new session. The terminal's input
// is an xterm <textarea>, so allow the shortcuts from there (the common case);
// only bail when focus is in a real editable surface (file editor, search box).
window.addEventListener('keydown', (e) => {
  const ae = document.activeElement;
  const inTerminal = ae?.classList.contains('xterm-helper-textarea');
  const typing = !inTerminal && (/^(INPUT|TEXTAREA|SELECT)$/.test(ae?.tagName || '')
    || ae?.isContentEditable);
  if (typing) return;

  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 'n' || e.key === 'N')) {
    e.preventDefault();
    newSession();
    return;
  }
  if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey
    && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    const visibleIds = [...listEl.children]
      .filter((o) => o.style.display !== 'none')
      .map((o) => o.dataset.id);
    const next = nextSessionId(visibleIds, activeId, e.key === 'ArrowDown' ? 1 : -1);
    if (!next) return;
    e.preventDefault();
    selectSession(next);
  }
}, true);

// Update row visibility after typing settles, without moving the active terminal.
sessionSearch.oninput = () => {
  sessionTerms = compileQuery(sessionSearch.value);
  clearTimeout(sessionSearchTimer);
  sessionSearchTimer = setTimeout(applyTabFilter, 150);
};

// Accept file drops into the active session. Two sources:
//   - the explorer tree, which puts an "@<rel>" mention on text/plain;
//   - the OS (Explorer/Finder), which puts File objects on dataTransfer.files
//     with no text/plain — resolve each to an absolute path and send it as an
//     "@<abs>" mention so Claude can read it.
hostEl.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
hostEl.addEventListener('drop', (e) => {
  e.preventDefault();
  const text = e.dataTransfer.getData('text/plain');
  if (text) { sendToActiveSession(text); return; }
  const paths = [...e.dataTransfer.files].map(f => window.api.pathForFile(f)).filter(Boolean);
  if (paths.length) sendToActiveSession(paths.map(p => `@${p} `).join(''));
});

// --- IPC streams from the per-session PTYs / hook server ---
// A hidden xterm pays the full VT-parse cost for every write even though nothing
// renders (only the visible terminal holds a GPU renderer). With tens of working
// sessions, that parsing — all on the renderer main thread — is what made typing
// lag. So only the ACTIVE session's terminal is written live; a hidden session's
// output queues in a capped buffer and is fed to its terminal during idle time,
// or in one write when the session is selected. On overflow the oldest chunks
// drop and the terminal is reset before the tail replays — a cut can land
// mid-escape-sequence, but Claude's TUI fully redraws, clearing any smear (same
// tolerance as main's scrollback trim).
const HIDDEN_BUFFER_CHARS = 200_000;
const idleFlushIds = new Set();
let idleFlushScheduled = false;

function queueHiddenOutput(s, data) {
  if (!s.pendingOut) { s.pendingOut = []; s.pendingChars = 0; }
  s.pendingOut.push(data);
  s.pendingChars += data.length;
  while (s.pendingChars > HIDDEN_BUFFER_CHARS && s.pendingOut.length > 1) {
    s.pendingChars -= s.pendingOut.shift().length;
    s.pendingOverflow = true;
  }
  idleFlushIds.add(s.id);
  scheduleIdleFlush();
}

function flushPendingOutput(s) {
  idleFlushIds.delete(s.id);
  if (!s.pendingOut || !s.pendingOut.length) return;
  const data = s.pendingOut.join('');
  s.pendingOut = [];
  s.pendingChars = 0;
  const overflowed = s.pendingOverflow;
  s.pendingOverflow = false;
  if (!s.term) return;
  if (overflowed) s.term.reset();
  s.term.write(data);
}

function scheduleIdleFlush() {
  if (idleFlushScheduled) return;
  idleFlushScheduled = true;
  requestIdleCallback((deadline) => {
    idleFlushScheduled = false;
    for (const id of [...idleFlushIds]) {
      const s = sessions.get(id);
      if (s) flushPendingOutput(s); else idleFlushIds.delete(id);
      if (deadline.timeRemaining() < 4) break;
    }
    if (idleFlushIds.size) scheduleIdleFlush();
  }, { timeout: 1000 });
}

window.api.onPtyData(({ id, data }) => {
  const s = sessions.get(id);
  if (s && s.term) {
    // isPaneSession, not isOnScreen: this runs per output chunk, and the overlay
    // check forces a style recalc. A pane session covered by an overlay is still
    // written live so its scrollback can't overflow the hidden buffer and reset.
    if (isPaneSession(id)) s.term.write(data);
    else queueHiddenOutput(s, data);
  }
  // First output means Claude's TUI is painting — give it a beat to ready its
  // input box, then drop in any queued message (see newSessionWithPrompt).
  if (!firstOutputAt.has(id)) firstOutputAt.set(id, Date.now());
  if (pendingPrompts.has(id)) {
    const text = pendingPrompts.get(id);
    pendingPrompts.delete(id);
    typePromptAfter(id, text, TUI_READY_MS);
  }
});
window.api.onStatus(({ id, state }) => setState(id, state));
// Clicking the OS notification asks main to raise the window; this is main
// telling the renderer which session that notification was about.
window.api.onSelectSession((id) => selectSession(id));
window.api.onSessionMeta(({ id, firstPrompt, files }) => {
  const s = sessions.get(id);
  if (!s) return;
  const promptChanged = s.firstPrompt !== firstPrompt;
  s.firstPrompt = firstPrompt;
  s.fileCount = files.length;
  if (promptChanged && sessionTerms.length) applyTabFilter();
  if (id === activeId) updateSessionBar();
  // session-meta fires for background sessions too, so refreshing the diff stat
  // here keeps an out-of-view session's badge current.
  refreshDiffStat(id);
  // A session just touched the working tree, so the shared git pane is now stale.
  // Refresh it immediately (debounced) instead of waiting up to 3s for the poll,
  // so the Changes list always reflects what the agent just did.
  scheduleGitRefresh();
});

// Coalesce the git-pane refreshes a burst of edits would trigger into one shortly
// after activity settles — the pane reads the whole repo, so per-edit refreshes
// would be wasteful, but the user still sees changes appear within a beat.
let gitRefreshTimer = null;
function scheduleGitRefresh() {
  if (gitRefreshTimer) clearTimeout(gitRefreshTimer);
  gitRefreshTimer = setTimeout(() => { gitRefreshTimer = null; refreshGit(); }, 400);
}
window.api.onSessionName(({ id, name }) => {
  const s = sessions.get(id);
  if (!s) return;
  s.name = name;
  s.label.textContent = name;
  if (sessionTerms.length) applyTabFilter();
  if (id === activeId) updateSessionBar();
});
// The session's model changed under us — mirror it onto the badge. Two origins reach
// here: a `/model <id>` the user typed straight into the terminal (`typed`), and a
// switch made on a paired phone's chat. Only the typed one also becomes the default for
// the next new session: a phone picking a model for one session isn't choosing what this
// machine's next session runs.
window.api.onSessionModel(({ id, model, typed }) => {
  const s = sessions.get(id);
  if (!s) return;
  s.model = model;
  if (typed) setSessionModel(model);
  if (id === activeId) renderModelBadge(s);
});
// The session's effort changed under us — the model badge's story exactly, minus the
// `typed` flag: an effort is never a default for the next session, so no origin here
// has to be told apart. Origins: an `/effort <level>` typed into the terminal (main
// reads it off the input stream — see session-cmd-parse.js), and a switch made on a
// paired phone's chat.
window.api.onSessionEffort(({ id, effort }) => {
  const s = sessions.get(id);
  if (!s) return;
  s.effort = effort;
  if (id === activeId) renderEffortBadge(s);
});
// A session's statusLine reported a new context-window fill (main dedupes, so
// this fires only when the number moved). Kept on the record so switching to the
// session shows its last reading straight away.
window.api.onSessionContext(({ id, usedTokens, windowSize, percent }) => {
  const s = sessions.get(id);
  if (!s) return;
  s.context = { usedTokens, windowSize, percent };
  if (id === activeId) renderContextBadge(s);
});
// Main evicted the oldest sessions to stay under the persisted-storage budget;
// drop their rows so the UI matches what survives on disk.
window.api.onSessionEvicted(({ ids }) => { for (const id of ids) removeSessionUI(id); });
window.api.onSessionsChanged(syncSessions);
// A session failed in main (saving/retrieving/committing/…). Rather than crash or
// vanish into the console, surface it as a dismissable warning with the error text.
window.api.onSessionError(({ context, message }) => {
  const detail = context ? `${t('warn.session')} (${context}):\n\n${message}` : message;
  showWarning(detail, t('warn.session'));
});
