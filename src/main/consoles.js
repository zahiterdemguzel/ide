const bridge = require('./remote-bridge');
const path = require('path');
const fs = require('fs');
const pty = require('@homebridge/node-pty-prebuilt-multiarch');
const crypto = require('crypto');
const { sendToRenderer, onBroadcast } = require('./window');
const { sharedDataDir } = require('./instance');
const { getRepoPath } = require('./repo');
const { cleanEnv } = require('./proc-env');
const { terminalEnv, PTY_TERM_NAME } = require('./terminal-env');
const { createPtyBatcher } = require('./pty-batch');
const keepAwake = require('./keep-awake');

// --- git-pane consoles: interactive shell PTYs in the repo dir, keyed by id.
// The renderer shows one tab per terminal. A terminal may run a launch config /
// task command, which is written into the freshly-spawned shell.
//
// Main is the source of truth for what's open: each entry carries the terminal's
// name and kind (the desktop renderer sends both, so naming has one owner), and
// every open/close pushes `terminals-changed`. That's what lets a phone list the
// terminals, tell which launch configs are running (kind 'config' names), and stop
// one — the desktop's own toolbar keeps deriving that from its local tab map.
const consoles = new Map(); // id -> { pty, name, kind, scroll }

// A plain shell (or the login terminal waiting on a person) is idle most of the
// time, so only terminals started to run a command keep the machine awake.
const COMMAND_KINDS = new Set(['config', 'run']);
function syncKeepAwake() {
  const anyCommandRunning = [...consoles.values()].some((c) => COMMAND_KINDS.has(c.kind));
  keepAwake.setReason('console-commands', anyCommandRunning);
}

// A phone that opens a terminal gets a fresh WebView with an empty xterm, so it
// needs the output that already scrolled by. Main keeps a bounded tail per
// terminal, stamped with a counter so the client can drop the live chunks that
// raced its snapshot request (same scheme as session scrollback).
//
// This is the ceiling on everything a phone can ever scroll back to: what main drops
// off the front, no client can ask for again. It's deliberately generous — a build or
// a dev server logs a lot, and the answer you came to read is usually the *first*
// error, not the last line. The phone's xterm keeps a matching row budget
// (`scrollback` in mobile/src/components/XtermWebView.tsx): raising either alone does
// nothing, since whichever is smaller is what actually truncates the output.
const SCROLL_MAX = 1_000_000;
const SCROLL_MAX_LOCAL = 64 * 1024;
const REMOTE_CHECK_TTL_MS = 30_000;
const remoteDevicesFile = path.join(sharedDataDir, 'remote-devices.json');
let remoteClients = 0;
// Assume paired until the file read says otherwise, so output arriving before the
// first (async) check never gets trimmed to the local cap by mistake.
let hasPairedDevices = true;
let pairedCheckedAt = 0;
let pairedCheckInFlight = false;

function refreshPairedDevices() {
  if (pairedCheckInFlight) return;
  pairedCheckInFlight = true;
  pairedCheckedAt = Date.now();
  fs.promises.readFile(remoteDevicesFile, 'utf8')
    .then((raw) => {
      const list = JSON.parse(raw);
      hasPairedDevices = Array.isArray(list) && list.length > 0;
    })
    .catch(() => { hasPairedDevices = false; })
    .finally(() => { pairedCheckInFlight = false; });
}

refreshPairedDevices();
onBroadcast((channel, payload) => {
  if (channel === 'remote-clients-changed') {
    remoteClients = Number(payload) || 0;
    pairedCheckedAt = 0;
    refreshPairedDevices();
  }
});

function scrollLimit() {
  if (remoteClients > 0) return SCROLL_MAX;
  if (Date.now() - pairedCheckedAt > REMOTE_CHECK_TTL_MS) refreshPairedDevices();
  return hasPairedDevices ? SCROLL_MAX : SCROLL_MAX_LOCAL;
}

const newScroll = () => ({ chunks: [], len: 0, seq: 0 });

function pushScroll(scroll, data) {
  scroll.seq++;
  scroll.chunks.push(data);
  scroll.len += data.length;
  const limit = scrollLimit();
  while (scroll.len > limit && scroll.chunks.length > 1) scroll.len -= scroll.chunks.shift().length;
}

// Coalesced like session PTY output (see pty-batch.js): a chatty build or dev
// server would otherwise cost one IPC message + renderer parse per tiny chunk.
const termBatch = createPtyBatcher((id, data) => {
  const entry = consoles.get(id);
  if (!entry) return; // killed while a flush was pending
  pushScroll(entry.scroll, data);
  sendToRenderer('term-data', { id, data, seq: entry.scroll.seq });
});

const terminalList = () =>
  [...consoles.entries()].map(([id, c]) => ({ id, name: c.name, kind: c.kind }));

function broadcastTerminals() { sendToRenderer('terminals-changed', terminalList()); }

// Kill a terminal and tell everyone. Unlike the pty's own onExit (which stays
// quiet for a terminal we replaced), this always pushes `term-exit`, so the
// desktop closes the tab even when the kill came from a phone.
function killConsole(id) {
  const c = consoles.get(id);
  if (!c) return;
  consoles.delete(id);
  syncKeepAwake();
  try { c.pty.kill(); } catch { /* already gone */ }
  sendToRenderer('term-exit', { id });
  broadcastTerminals();
}

// Stop a launch config: close the terminal(s) it started. A config "runs" for
// exactly as long as its terminal is open — the definition the desktop toolbar
// uses, and the one a phone derives from `terminals-changed`.
function stopConfigNamed(name) {
  for (const [id, c] of [...consoles]) {
    if (c.kind === 'config' && c.name === name) killConsole(id);
  }
}

// Shells the user can pick from the + menu. The `name` becomes the tab label.
function availableShells() {
  if (process.platform === 'win32') {
    return [
      { name: 'ps', path: 'powershell.exe' },
      { name: 'cmd', path: process.env.COMSPEC || 'cmd.exe' },
    ];
  }
  // Offer the user's login shell first, then the other common shells that are
  // actually installed — so a broken/misconfigured zsh isn't the only option.
  // $SHELL can be unset for a GUI-launched .app (Finder/Dock don't export it), so
  // we also probe the standard system paths plus Homebrew prefixes (Apple Silicon
  // /opt/homebrew, Intel /usr/local) where macOS users install modern shells.
  const candidates = [
    process.env.SHELL,
    '/bin/zsh', '/bin/bash', '/bin/sh',
    '/opt/homebrew/bin/zsh', '/opt/homebrew/bin/bash', '/opt/homebrew/bin/fish',
    '/usr/local/bin/zsh', '/usr/local/bin/bash', '/usr/local/bin/fish',
  ];
  const shells = [];
  const seen = new Set();
  for (const sh of candidates) {
    if (!sh || seen.has(sh) || !fs.existsSync(sh)) continue;
    seen.add(sh);
    shells.push({ name: path.basename(sh).replace(/\.exe$/i, ''), path: sh });
  }
  // Fall back to bash by name if nothing on disk matched (e.g. an exotic $SHELL).
  return shells.length ? shells : [{ name: 'bash', path: process.env.SHELL || '/bin/bash' }];
}

// Spawn a shell PTY under `id` (reused across restarts so term-data keeps routing
// to the same tab). The onExit guard ignores a pty we've already replaced, so a
// restart doesn't tear down its successor or report the tab as closed.
//
// `args` are passed straight to the shell as argv — the way to run a command
// *reliably*, by spawning e.g. `zsh -ilc '<cmd>'` rather than typing into an
// interactive prompt (which races the shell's line editor; see the setup gate). When
// `args` carry the command there is no `command` to type, so the deferred-write below
// stays inert.
function spawnConsole(id, { cols, rows, shell, args, command, cwd, env, name, kind } = {}) {
  const shPath = shell || availableShells()[0].path;
  let p;
  try {
    if (cwd && !fs.existsSync(cwd)) throw new Error(`Folder not found: ${cwd}`);
    p = pty.spawn(shPath, args || [], {
      name: PTY_TERM_NAME,
      cols: cols || 80,
      rows: rows || 24,
      // Home as the last resort: with no project open yet, a null cwd would crash the spawn.
      cwd: cwd || getRepoPath() || require('os').homedir(),
      // Scrub VS Code debugger/inspector pollution: a console may run the `claude` CLI
      // (the setup gate's install/auth terminal does), itself a Node process that would
      // otherwise boot debug-attached and fail — the reason the install died here but
      // worked in a clean Terminal. See src/main/proc-env.js.
      env: terminalEnv(env ? { ...cleanEnv(), ...env } : cleanEnv()),
    });
  } catch (e) {
    // A bad shell path / cwd / winpty hiccup must never take the app down: report the
    // tab as exited and hand the reason back to the caller.
    console.error('[console] spawn failed', e);
    consoles.delete(id);
    syncKeepAwake();
    sendToRenderer('term-exit', { id });
    broadcastTerminals();
    return { error: e.message };
  }
  // The renderer names the tab; main just records what it was told, so the two
  // never disagree about what a terminal is called. A restart reuses the id but
  // starts a fresh shell, so its scrollback starts over too.
  const entry = {
    pty: p,
    name: name || 'shell',
    kind: kind || 'shell',
    scroll: newScroll(),
  };
  consoles.set(id, entry);
  syncKeepAwake();
  // A restart reuses the id, so a phone already attached to this terminal keeps
  // listening — tell it the fresh PTY's dimensions (a no-op for a brand-new id).
  sendToRenderer('term-resized', { id, cols: p.cols, rows: p.rows });
  // Run `command` only once the shell is ready to accept it. Writing it the instant
  // the PTY spawns races the shell's startup: zsh in particular hasn't initialised
  // its line editor (ZLE) until it has sourced its rc files and printed its first
  // prompt, so an early write lands the text but drops the submitting Enter (\r) —
  // the command appears but never runs. Waiting for the shell's first output (its
  // prompt) means ZLE is up before we type. A timeout backstops a silent shell.
  let cmdSent = !command;
  const sendCommand = () => {
    if (cmdSent) return;
    cmdSent = true;
    // The pty can die between spawn and this deferred/onData write (process exits
    // immediately, conpty teardown races). A throw here lands in a setTimeout/onData
    // callback with no caller to catch it — exactly the kind of stray error that would
    // otherwise crash the whole app. Swallow it; onExit cleans up the tab.
    try { p.write(command + '\r'); } catch (e) { console.error('[console] command write failed', e); }
  };
  p.onData((data) => {
    termBatch.push(id, data);
    sendCommand();
  });
  p.onExit(() => {
    termBatch.flushId(id); // deliver the tail output before the tab closes
    if (consoles.get(id) !== entry) return; // replaced by a restart — stay quiet
    consoles.delete(id);
    syncKeepAwake();
    sendToRenderer('term-exit', { id });
    broadcastTerminals();
  });
  if (command) setTimeout(sendCommand, 2000);
  return {};
}

bridge.handle('term-shells', () => availableShells());
bridge.handle('term-create', (_e, opts = {}) => {
  const id = crypto.randomUUID();
  const { error } = spawnConsole(id, opts);
  if (error) return { error };
  broadcastTerminals();
  return { id };
});
// Relaunch a config into an existing tab: kill the old pty (its onExit is silenced
// by the guard above once we've removed it) and spawn a fresh one under the same id.
bridge.handle('term-restart', (_e, opts = {}) => {
  const old = consoles.get(opts.id);
  if (old) { consoles.delete(opts.id); syncKeepAwake(); try { old.pty.kill(); } catch { /* already gone */ } }
  const { error } = spawnConsole(opts.id, { ...opts, name: opts.name || (old && old.name), kind: opts.kind || (old && old.kind) });
  if (error) return { ok: false, error };
  broadcastTerminals();
  return { ok: true };
});
bridge.handle('term-list', () => terminalList());
// The output a terminal has produced so far, for a client attaching to one that's
// already running. `seq` is the counter of the last chunk included, so the client
// can drop live chunks it already has.
bridge.handle('term-scrollback', (_e, id) => {
  const c = consoles.get(id);
  if (!c) return { data: '', seq: 0, cols: 0, rows: 0 };
  // cols/rows ride along so a phone can mirror the PTY's geometry: the retained
  // bytes were painted for these dimensions, and replaying them into an xterm
  // fitted to phone width lands every cursor move in the wrong cell.
  return { data: c.scroll.chunks.join(''), seq: c.scroll.seq, cols: c.pty.cols, rows: c.pty.rows };
});
bridge.on('term-input', (_e, { id, data }) => {
  const c = consoles.get(id);
  if (c) try { c.pty.write(data); } catch { /* pty closed under us — drop the keystroke, don't crash */ }
});
bridge.on('term-resize', (_e, { id, cols, rows }) => {
  const c = consoles.get(id);
  if (!c) return;
  try { c.pty.resize(cols, rows); } catch { return; /* race on close */ }
  // An attached phone mirrors the PTY's geometry, so it must follow a desktop-side
  // resize or its rendering drifts back into misplaced cursor moves.
  sendToRenderer('term-resized', { id, cols, rows });
});
bridge.on('term-kill', (_e, { id }) => killConsole(id));

function killAllConsoles() {
  for (const c of consoles.values()) {
    try { c.pty.kill(); } catch { /* already gone */ }
  }
  consoles.clear();
  syncKeepAwake();
}

module.exports = { stopConfigNamed, killAllConsoles };
