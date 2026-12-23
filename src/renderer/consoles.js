import { createTerminal, FitAddon, attachClipboard, trackTermTheme, untrackTermTheme, attachRenderer } from './shared/terminal.js';
import { registerTerminalLinks } from './terminal-links.js';
import { showError } from './shared/warn.js';
import { sessionNameForWorktree, worktreeRootForPath } from './sessions.js';

// --- git-pane consoles: multiple interactive shell terminals as tabs ---
// Each tab owns one xterm + PTY. Manual tabs are named after their shell (cmd/ps);
// tabs opened by a launch config / task take the config name. Relaunching a config
// reuses its existing tab (matched by name AND tree) with a fresh shell.
const consoles = new Map(); // id -> { id, term, fit, host, tab, label, name, kind, cwd }
let activeConsole = null;
let consoleVisible = true;
let shellList = [];

const CONSOLE_BUFFER_CHARS = 200_000;
const consoleIdleFlushIds = new Set();
let consoleIdleFlushScheduled = false;

function queueConsoleOutput(id, c, data) {
  if (!c.pendingOut) { c.pendingOut = []; c.pendingChars = 0; }
  c.pendingOut.push(data);
  c.pendingChars += data.length;
  while (c.pendingChars > CONSOLE_BUFFER_CHARS && c.pendingOut.length > 1) {
    c.pendingChars -= c.pendingOut.shift().length;
    c.pendingOverflow = true;
  }
  consoleIdleFlushIds.add(id);
  scheduleConsoleIdleFlush();
}

function flushConsolePending(c) {
  consoleIdleFlushIds.delete(c.id);
  if (!c.pendingOut || !c.pendingOut.length) return;
  const data = c.pendingOut.join('');
  c.pendingOut = [];
  c.pendingChars = 0;
  const overflowed = c.pendingOverflow;
  c.pendingOverflow = false;
  if (overflowed) c.term.reset();
  c.term.write(data);
}

function scheduleConsoleIdleFlush() {
  if (consoleIdleFlushScheduled) return;
  consoleIdleFlushScheduled = true;
  requestIdleCallback((deadline) => {
    consoleIdleFlushScheduled = false;
    for (const id of [...consoleIdleFlushIds]) {
      const c = consoles.get(id);
      if (c) flushConsolePending(c); else consoleIdleFlushIds.delete(id);
      if (deadline.timeRemaining() < 4) break;
    }
    if (consoleIdleFlushIds.size) scheduleConsoleIdleFlush();
  }, { timeout: 1000 });
}

export function setConsoleVisible(visible) {
  const next = !!visible;
  if (next === consoleVisible) return;
  consoleVisible = next;
  const c = activeConsole && consoles.get(activeConsole);
  if (!c) return;
  if (!consoleVisible) {
    if (c.renderer) { c.renderer.dispose(); c.renderer = null; }
  } else {
    flushConsolePending(c);
    if (!c.renderer) c.renderer = attachRenderer(c.term);
    fitConsole();
    c.term.scrollToBottom();
  }
}

// Listeners notified whenever a console is opened or closed, so the run toolbar
// can flip a launch button between play (idle) and restart (its terminal alive).
const consolesChangedCbs = new Set();
export function onConsolesChanged(cb) { consolesChangedCbs.add(cb); return () => consolesChangedCbs.delete(cb); }
function notifyConsolesChanged() { for (const cb of consolesChangedCbs) cb(); }

// Names of the .vscode config terminals (kind 'config') still alive — a launch
// config "runs" exactly as long as the terminal it started is open (the user's
// definition). The toolbar reads this to decide play vs restart per button.
export function runningConfigNames() {
  const names = new Set();
  for (const c of consoles.values()) if (c.kind === 'config' && c.treeRoot === scopeTree) names.add(c.name);
  return names;
}

// The tree the toolbar is showing ('' for the project root). "Is this config
// running?" and "stop it" are questions about the tree in front of the user: the
// same config can legitimately be running in the project and in two worktrees,
// and the play/stop button must speak for the one selected -- otherwise stopping
// the worktree's dev server would also kill the project's.
let scopeTree = '';
export function setConsoleScope(dir) {
  const next = dir || '';
  if (next === scopeTree) return;
  scopeTree = next;
  notifyConsolesChanged();
}

// Stop the launch config's terminal(s): close every still-open config terminal
// named `name`. Killing the shell is what ends the "running" state the toolbar's
// Stop button reflects. (A compound stops each of its member config names.)
export function stopConfig(name) {
  for (const [id, c] of [...consoles]) {
    if (c.kind === 'config' && c.name === name && c.treeRoot === scopeTree) closeConsole(id);
  }
}

const consoleHosts = document.getElementById('console-hosts');
const termTabs = document.getElementById('term-tabs');

// The tab strip scrolls horizontally when there are more tabs than fit, but its
// scrollbar is hidden. Translate a plain vertical mouse wheel into horizontal
// scroll so the bar is navigable without a trackpad or Shift+wheel.
termTabs.addEventListener('wheel', (e) => {
  if (e.deltaX !== 0) return; // trackpad/horizontal intent already handled natively
  if (termTabs.scrollWidth <= termTabs.clientWidth) return; // nothing to scroll
  e.preventDefault();
  termTabs.scrollLeft += e.deltaY;
}, { passive: false });

function truncName(s, n = 16) { return s.length > n ? s.slice(0, n - 1) + '…' : s; }
function baseName(p) { const parts = p.split('\\').join('/').split('/').filter(Boolean); return parts[parts.length - 1] || p; }

export function fitConsole() {
  if (!consoleVisible) return;
  const c = activeConsole && consoles.get(activeConsole);
  if (!c) return;
  try {
    c.fit.fit();
    const { cols, rows } = c.term;
    if (cols === c.lastCols && rows === c.lastRows) return;
    c.lastCols = cols;
    c.lastRows = rows;
    window.api.termResize(activeConsole, cols, rows);
  } catch { /* host hidden / zero-size */ }
}

function selectConsole(id) {
  if (!consoles.has(id)) return;
  activeConsole = id;
  // Only the visible console keeps a GPU renderer; release the others so live
  // WebGL contexts stay well under Chromium's cap (see attachRenderer).
  for (const [cid, cc] of consoles) {
    const on = cid === id;
    cc.host.style.display = on ? 'block' : 'none';
    cc.tab.classList.toggle('active', on);
    if (on) {
      flushConsolePending(cc);
      if (consoleVisible && !cc.renderer) cc.renderer = attachRenderer(cc.term);
    } else if (cc.renderer) {
      cc.renderer.dispose();
      cc.renderer = null;
    }
  }
  fitConsole();
  // A hidden xterm keeps a stale scroll position until new output forces a
  // refresh; on reveal, snap to the bottom so the latest output is visible
  // immediately. The reveal + fit only take effect next frame, so snap there too.
  const { term } = consoles.get(id);
  term.scrollToBottom();
  requestAnimationFrame(() => { const c = consoles.get(id); if (c) c.term.scrollToBottom(); });
  term.focus();
}

// Tear down a terminal's pty, xterm, and DOM without any "keep one open" or
// tab-selection follow-up — the shared teardown for closeConsole/resetConsoles.
function disposeConsole(id, c) {
  window.api.termKill(id);
  consoleIdleFlushIds.delete(id);
  c.pendingOut = null;
  c.pendingChars = 0;
  if (c.renderer) c.renderer.dispose();
  untrackTermTheme(c.term);
  c.term.dispose();
  c.host.remove();
  c.tab.remove();
  consoles.delete(id);
}

function closeConsole(id) {
  const c = consoles.get(id);
  if (!c) return;
  disposeConsole(id, c);
  notifyConsolesChanged();
  if (activeConsole === id) {
    activeConsole = null;
    const next = [...consoles.keys()].pop();
    if (next) selectConsole(next);
    else createConsole({ shell: shellList[0] }); // always keep one terminal open
  }
}

// Close every terminal and open a single fresh shell. Called when the workspace
// changes: terminals spawn in the repo dir (see main/consoles spawnConsole) and
// never follow a folder switch, so the old ones are stale — reset them all so the
// new terminal opens in the new folder.
export function resetConsoles() {
  for (const [id, c] of [...consoles]) disposeConsole(id, c);
  activeConsole = null;
  notifyConsolesChanged();
  createConsole({ shell: shellList[0] });
}

// Build a tab + xterm + PTY. opts: { shell:{name,path}, command, cwd, env, name, kind }.
async function createConsole(opts = {}) {
  const term = createTerminal();
  trackTermTheme(term);
  const fit = new FitAddon();
  term.loadAddon(fit);
  const host = document.createElement('div');
  host.className = 'console-host';
  consoleHosts.appendChild(host);
  term.open(host);
  attachClipboard(term);
  registerTerminalLinks(term, opts.cwd);
  try { fit.fit(); } catch { /* pane hidden */ }

  // Main records the name/kind too: it's what lets a paired phone list the open
  // terminals and tell which launch configs are running. The renderer stays the one
  // place a terminal is named.
  const name = opts.name || (opts.shell && opts.shell.name) || 'shell';
  const kind = opts.kind || 'shell';
  // Which tree this terminal runs in. The root path is the identity (it outlives
  // renaming); the session's title is what the tab shows. Both empty for the
  // project root, so ordinary terminals look exactly as they always did.
  const treeRoot = worktreeRootForPath(opts.cwd || '');
  const tree = treeRoot ? (sessionNameForWorktree(treeRoot) || baseName(treeRoot)) : '';
  const { id, error } = await window.api.termCreate({
    cols: term.cols, rows: term.rows,
    shell: opts.shell && opts.shell.path,
    command: opts.command, cwd: opts.cwd, env: opts.env,
    name, kind,
  });
  if (error) {
    untrackTermTheme(term);
    term.dispose();
    host.remove();
    showError(error, `Can't open terminal "${name}"`, { mono: false });
    return null;
  }
  term.onData((d) => window.api.termInput(id, d));

  const tab = document.createElement('div');
  tab.className = 'term-tab';
  tab.title = tree ? `${name} - ${tree}` : name;
  const label = document.createElement('span');
  label.className = 'term-tab-label';
  label.textContent = truncName(name);
  // Same config, two trees, two tabs: without this they read identically and the
  // only way to tell which one is the worktree's dev server is to squint at its
  // output.
  let treeTag = null;
  if (tree) {
    treeTag = document.createElement('span');
    treeTag.className = 'term-tab-tree';
    treeTag.textContent = truncName(tree, 12);
    tab.classList.add('on-worktree');
  }
  const close = document.createElement('button');
  close.className = 'term-tab-close';
  close.textContent = '×';
  close.title = 'Close terminal';
  close.onclick = (e) => { e.stopPropagation(); closeConsole(id); };
  tab.append(label);
  if (treeTag) tab.append(treeTag);
  tab.append(close);
  tab.onclick = () => selectConsole(id);
  tab.onauxclick = (e) => { if (e.button === 1) { e.preventDefault(); closeConsole(id); } };
  termTabs.appendChild(tab);

  consoles.set(id, { id, term, fit, host, tab, label, name, kind, cwd: opts.cwd || '', treeRoot, renderer: null, lastCols: term.cols, lastRows: term.rows });
  notifyConsolesChanged();
  selectConsole(id); // attaches the GPU renderer to this now-visible console
  return id;
}

// Run a launch/task/run-file spec: reuse a same-named tab of the same kind if one
// is still open (fresh shell, same tab), otherwise open a new one. Either way it
// gets focus. `spec.kind` distinguishes a .vscode config ('config', the default)
// from an editor "run this file" ('run'), so the two never collide on a tab.
// A task's VS Code `presentation`: `panel: "new"` always opens its own terminal
// instead of reusing the same-named one, and `reveal: "never"` (or `focus: false`
// with reveal unset) leaves the current tab selected. `clear` is what we already
// do on reuse. The rest (`echo`, `close`, `revealProblems`, `group`) needs
// terminal lifecycle/diagnostics we don't model.
const wantsOwnTab = (p) => !!p && p.panel === 'new';
const wantsFocus = (p) => !p || p.reveal !== 'never';

export async function runSpecInConsole(spec) {
  const kind = spec.kind || 'config';
  const p = spec.presentation;
  const reveal = (id) => { if (wantsFocus(p)) selectConsole(id); };
  if (!wantsOwnTab(p)) {
    for (const [id, c] of consoles) {
      // The cwd is part of the identity. Running "dev" in a worktree must not
      // restart the project's "dev" in place -- running both at once is the whole
      // point of a worktree session.
      if (c.kind === kind && c.name === spec.name && c.treeRoot === worktreeRootForPath(spec.cwd || '')) {
        consoleIdleFlushIds.delete(id);
        c.pendingOut = null;
        c.pendingChars = 0;
        c.pendingOverflow = false;
        c.lastCols = 0;
        c.lastRows = 0;
        c.term.reset();
        c.serverReady = serverReadyWatcher(spec);
        c.readyTail = '';
        const restarted = await window.api.termRestart({
          id, cols: c.term.cols, rows: c.term.rows,
          command: spec.command, cwd: spec.cwd, env: spec.env,
          name: spec.name, kind,
        });
        // Main reported the tab as exited, which closes it.
        if (restarted && restarted.error) { showError(restarted.error, `Can't run "${spec.name}"`, { mono: false }); return null; }
        reveal(id);
        return id;
      }
    }
  }
  const previous = activeConsole; // createConsole always selects the new tab
  const id = await createConsole({ command: spec.command, cwd: spec.cwd, env: spec.env, name: spec.name, kind });
  if (!id) return null;
  const c = consoles.get(id);
  if (c) c.serverReady = serverReadyWatcher(spec);
  if (!wantsFocus(p) && previous && previous !== id && consoles.has(previous)) selectConsole(previous);
  return id;
}

// A launch config's `serverReadyAction`: watch the terminal output for the
// pattern the program prints when its server is up, then open the URI. VS Code
// would attach a browser debugger for the debugWithChrome/Edge actions; with no
// debugger we do what we can and just open it. Fires once per run.
function serverReadyWatcher(spec) {
  if (!spec.serverReady) return null;
  try {
    const { pattern, uriFormat, debugName } = spec.serverReady;
    return { re: new RegExp(pattern), uriFormat, debugName, fired: false };
  } catch { return null; } // a pattern we can't compile: skip rather than break the run
}

let shellMenuDismiss = null;
function closeShellMenu() {
  const m = document.getElementById('shell-menu');
  if (m) m.remove();
  if (shellMenuDismiss) { document.removeEventListener('pointerdown', shellMenuDismiss); shellMenuDismiss = null; }
}
function openShellMenu(anchor) {
  closeShellMenu();
  const menu = document.createElement('div');
  menu.id = 'shell-menu';
  for (const sh of shellList) {
    const item = document.createElement('button');
    item.className = 'shell-menu-item';
    item.textContent = sh.name;
    item.onclick = () => { closeShellMenu(); createConsole({ shell: sh }); };
    menu.appendChild(item);
  }
  document.body.appendChild(menu);
  const r = anchor.getBoundingClientRect();
  menu.style.left = Math.max(8, Math.min(r.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8)) + 'px';
  menu.style.top = (r.bottom + 2) + 'px';
  shellMenuDismiss = (e) => { if (!e.target.closest('#shell-menu') && e.target !== anchor) closeShellMenu(); };
  setTimeout(() => document.addEventListener('pointerdown', shellMenuDismiss), 0);
}

window.api.onTermData(({ id, data }) => {
  const c = consoles.get(id);
  if (!c) return;
  if (consoleVisible && id === activeConsole) c.term.write(data);
  else queueConsoleOutput(id, c, data);
  checkServerReady(c, data);
});

// serverReadyAction `startDebugging`: the toolbar registers how to start a
// config under the debugger (it owns the ${input:…} prompts).
let serverReadyDebugHandler = null;
export function setServerReadyDebugHandler(fn) { serverReadyDebugHandler = fn; }

// Match a `serverReadyAction` pattern against the terminal output and open the
// resulting URI. The output arrives in arbitrary chunks, so we keep a small tail
// of it — otherwise a URL split across two writes would never match.
function checkServerReady(c, data) {
  const w = c.serverReady;
  if (!w || w.fired) return;
  c.readyTail = ((c.readyTail || '') + data).slice(-2048);
  const m = w.re.exec(c.readyTail);
  if (!m) return;
  w.fired = true;
  c.readyTail = '';
  if (w.debugName) { if (serverReadyDebugHandler) serverReadyDebugHandler(w.debugName); return; }
  window.api.openExternal(w.uriFormat.replace('%s', m[1] != null ? m[1] : m[0]));
}
window.api.onTermExit(({ id }) => closeConsole(id)); // shell exited (e.g. user typed `exit`)

export async function initConsoles() {
  shellList = await window.api.termShells();
  const add = document.getElementById('term-add');
  add.onclick = () => {
    if (shellList.length <= 1) createConsole({ shell: shellList[0] });
    else openShellMenu(add);
  };
  document.getElementById('term-clear').onclick = () => {
    const c = activeConsole && consoles.get(activeConsole);
    if (c) { c.term.clear(); c.term.focus(); }
  };
  await createConsole({ shell: shellList[0] });
}
