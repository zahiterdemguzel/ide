const http = require('http');
const { execFile } = require('child_process');
const execFileAsync = require('util').promisify(execFile);
const { open, stat } = require('fs/promises');
const { setTimeout: delay } = require('timers/promises');
const { sendToRenderer } = require('./window');
// Pure event->state mapping, resume-downgrade rule, and settings JSON live in the
// Electron-free sibling so they stay unit-tested (see test/hook-events.test.js).
const { deriveStatus, shouldApplyState, hooksSettings: buildHooksSettings, normalizeHookPayload, hookOriginId, isInterruptKey, canStartInterruptCheck, shouldKeepInterruptCheck, shouldSettleInterrupt } = require('./hook-events');
const { statusLineCommand } = require('./statusline');
const { sanitizeContextReport } = require('./statusline-lib');
const { seenImagesFromPayload } = require('./seen-images-lib');
const { recordSeenImage } = require('./seen-images');
const { modelFamily } = require('./agent-providers');
const { normalizeAgyPayload } = require('./agy-lib');
const { hasTranscriptInterrupt, isTranscriptTurnInterrupted, extractTranscriptContext } = require('./transcript-lib');
const { processListCommand, parseProcessList, hasClaudeToolShell } = require('./background-work-lib');
// Runtime-only seam: the request handler calls into sessions, and sessions calls
// hooksSettings()/getHookPort() here — both happen well after module load, so the
// circular require is safe. Access via the module object, never destructure at top.
const sessions = require('./sessions');

let hookPort = 0;
const getHookPort = () => hookPort;

// Status-dot debugging: append every hook event and the state it derived to a
// log so the live sequence can be read back. Opt-in via IDE_HOOK_DEBUG=1 — it
// was always on, and a stat + synchronous append per hook on the main thread
// added up fast in a session with many subagents.
// Truncated once it passes DEBUG_LOG_MAX: every hook event appends a line, and
// unbounded it had already grown to tens of MB in the user's temp folder.
const DEBUG_LOG_ENABLED = process.env.IDE_HOOK_DEBUG === '1';
const DEBUG_LOG_MAX = 4 * 1024 * 1024;
const debugLog = (line) => {
  try {
    const fs = require('fs');
    const file = require('path').join(require('os').tmpdir(), 'ide-hook-debug.log');
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size || 0) > DEBUG_LOG_MAX) fs.truncateSync(file, 0);
    fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
  } catch {}
};

const subagentTracking = new Map();
const getTracking = (id) => subagentTracking.get(id) || {};
const interruptTargets = new Map();
const interruptChecks = new Map();
// A session's PTY dying takes every agent in it down with it — drop the
// bookkeeping so a later resume (same session id) starts from a clean slate
// instead of inheriting a stale in-flight count.
function clearTracking(id) {
  subagentTracking.delete(id);
  pendingCompletions.delete(id);
  interruptTargets.delete(id);
  interruptChecks.delete(id);
  lastContextReport.delete(id);
  lastContextRead.delete(id);
}

function publishState(id, state) {
  if (state === sessions.getSessionState(id)) return;
  sendToRenderer('status', { id, state });
  sessions.setSessionState(id, state);
}

// Claude can stop its chat while a tool shell is still running. Hold completion
// until one process scan confirms the shell is gone, so we don't ring the chime
// before the release/build finishes. One scan serves all pending sessions.
const pendingCompletions = new Map();
const SHELL_CHECK_INTERVAL_MS = 2000;
const processOptions = { commandLine: true };
let shellCheckTimer;
let checkingShells = false;

function scheduleShellCheck(delay) {
  if (checkingShells || shellCheckTimer || !pendingCompletions.size) return;
  shellCheckTimer = setTimeout(checkShells, delay);
  shellCheckTimer.unref();
}

async function checkShells() {
  shellCheckTimer = null;
  if (!pendingCompletions.size) return;
  checkingShells = true;
  const pending = [...pendingCompletions];
  const { file, args } = processListCommand(process.platform, processOptions);
  let processes;
  try {
    const { stdout } = await execFileAsync(file, args, { windowsHide: true, timeout: 5000, maxBuffer: 16 * 1024 * 1024 });
    processes = parseProcessList(stdout, processOptions);
  } catch {
    // A failed listing cannot settle a shell we already observed running.
  }
  for (const [id, entry] of pending) {
    if (pendingCompletions.get(id) !== entry) continue;
    const session = sessions.sessions.get(id);
    if (session?.pty !== entry.pty || session.state !== entry.lastState) {
      pendingCompletions.delete(id);
      continue;
    }
    if (processes && hasClaudeToolShell(processes, entry.pty.pid)) {
      entry.running = true;
      entry.lastState = 'bg-agents';
      publishState(id, 'bg-agents');
    } else if (processes || !entry.running) {
      pendingCompletions.delete(id);
      publishState(id, 'completed');
    }
  }
  checkingShells = false;
  scheduleShellCheck(SHELL_CHECK_INTERVAL_MS);
}

function applyHookState(id, state) {
  const session = sessions.sessions.get(id);
  if (!session || !shouldApplyState(state, session.state)) return;
  const pty = session?.pty;
  if (state === 'completed' && Number.isInteger(pty?.pid) && !['codex', 'agy'].includes(modelFamily(session.model))) {
    const pending = pendingCompletions.get(id);
    if (pending?.pty !== pty || pending.lastState !== session.state) {
      pendingCompletions.set(id, { pty, running: false, lastState: session.state });
    }
    scheduleShellCheck(0);
    return;
  }
  pendingCompletions.delete(id);
  publishState(id, state);
}

function handleStatus(payload, originId) {
  const id = payload.session_id;
  const { state, tracking } = deriveStatus(payload, getTracking(id), { originId, now: Date.now() });
  subagentTracking.set(id, tracking);
  if (DEBUG_LOG_ENABLED) debugLog(`ev=${payload.hook_event_name} tool=${payload.tool_name || '-'} agent=${payload.agent_id || '-'} origin=${originId || '-'} state=${state} track=${JSON.stringify(tracking)}`);
  if (state) applyHookState(id, state);
}

function noteInterruptTarget(payload, originId, family) {
  const { session_id: id, hook_event_name: event, transcript_path: file, agent_id: agentId } = payload;
  if (agentId || event === 'SubagentStart' || event === 'SubagentStop') return;
  const target = interruptTargets.get(id);
  if (event === 'SessionStart' || event === 'UserPromptSubmit' || event === 'PreInvocation') {
    interruptChecks.delete(id);
    if (file) interruptTargets.set(id, { file, originId });
  } else if (!target && file) {
    interruptTargets.set(id, { file, originId });
  } else if (target?.originId === originId && (event === 'Stop' || event === 'StopFailure') && family !== 'agy' && family !== 'codex') {
    interruptChecks.delete(id);
  }
}

const INTERRUPT_CHECK_MS = 4000;
const AGY_INTERRUPT_SETTLE_MS = 600;
const INTERRUPT_POLL_MS = 200;
const INTERRUPT_TAIL_BYTES = 128 * 1024;
const CONTEXT_TAIL_BYTES = 512 * 1024;

async function readTranscriptTail(file, maxBytes = INTERRUPT_TAIL_BYTES) {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - maxBytes);
    const len = size - start;
    if (len <= 0) return '';
    const buffer = Buffer.allocUnsafe(len);
    const { bytesRead } = await handle.read(buffer, 0, len, start);
    const text = buffer.toString('utf8', 0, bytesRead);
    if (start > 0) {
      const nl = text.indexOf('\n');
      return nl >= 0 ? text.slice(nl + 1) : '';
    }
    return text;
  } finally {
    await handle.close();
  }
}

async function emitTurnInterrupted(id, originId) {
  const payload = { session_id: id, hook_event_name: 'TurnInterrupted' };
  handleStatus(payload, originId || '');
  const meta = await sessions.recordSessionActivity(payload);
  if (meta) sendToRenderer('session-meta', meta);
}

// Only poll briefly after a cancellation keystroke. This keeps transcript I/O
// off the normal desktop typing path and lets the CLI take time to log the abort.
async function checkInterruptInput(id, data) {
  if (!isInterruptKey(data)) return;
  const session = sessions.sessions.get(id);
  const family = modelFamily(session?.model);
  const target = interruptTargets.get(id);
  if (!canStartInterruptCheck(family, session?.state, Boolean(target), Boolean(session?.pty))) return;
  const { pty } = session;
  const existing = interruptChecks.get(id);
  const since = Date.now();
  const checkMs = family === 'agy' ? AGY_INTERRUPT_SETTLE_MS : INTERRUPT_CHECK_MS;
  if (existing?.pty === pty) {
    existing.until = since + checkMs;
    return;
  }
  const check = { pty, until: since + checkMs };
  interruptChecks.set(id, check);
  const isCurrent = () => interruptChecks.get(id) === check && session.pty === pty
    && shouldKeepInterruptCheck(family, session.state);
  try {
    while (isCurrent() && Date.now() < check.until) {
      await delay(INTERRUPT_POLL_MS);
      if (!isCurrent()) return;
      const text = target?.file ? await readTranscriptTail(target.file).catch(() => '') : '';
      if (!isCurrent()) return;
      if (!hasTranscriptInterrupt(text, family, since)) continue;
      await emitTurnInterrupted(id, target?.originId);
      return;
    }
    // agy writes no transcript entry and fires no Stop hook when canceled mid-response.
    if (isCurrent() && shouldSettleInterrupt(family, session.state)) {
      await emitTurnInterrupted(id, target?.originId);
    }
  } catch (err) {
    sessions.reportSessionError('tracking a session interruption', err);
  } finally {
    if (interruptChecks.get(id) === check) interruptChecks.delete(id);
  }
}

// --- hooks injected per session via `claude --settings <json>` ---
// Every event posts its raw stdin payload to our local server, which derives
// state from hook_event_name. Bound to the live server port at spawn time.
// User toggle (Settings → General → "Track every tool call"). The renderer
// pushes the saved value on startup and on change; default on. Off narrows the
// tool hooks of the next-spawned session (see hook-events.hooksSettings) — a live
// session keeps the hooks it spawned with.
let detailedToolHooks = true;
const setDetailedToolHooks = (on) => { detailedToolHooks = !!on; };
const hooksSettings = (ideId) => buildHooksSettings(hookPort, statusLineCommand(), ideId, { detailedToolHooks });

// An image file bigger than this is skipped rather than shipped over IPC: the model
// never sees one that size anyway (Claude Code downscales what Read returns).
const MAX_SEEN_FILE_BYTES = 20 * 1024 * 1024;

// Forward every image a tool call showed the model to the session's "Seen by AI"
// panel (renderer seen-images.js) as a data URL. Temp screenshots and files
// outside the repo are as common here as project files, so the bytes travel with
// the event instead of a path the repo-scoped file viewers would refuse.
async function forwardSeenImages(payload) {
  const seen = seenImagesFromPayload(payload);
  if (!seen) return;
  const fsp = require('fs').promises;
  for (const image of seen.images) {
    let base64 = image.base64;
    if (!base64) {
      const { size } = await fsp.stat(image.filePath);
      if (size > MAX_SEEN_FILE_BYTES) continue;
      base64 = (await fsp.readFile(image.filePath)).toString('base64');
    }
    const at = Date.now();
    recordSeenImage(payload.session_id, { tool: seen.tool, label: seen.label, at, mimeType: image.mimeType, base64 });
    sendToRenderer('session-image', {
      id: payload.session_id, tool: seen.tool, label: seen.label, at,
      src: `data:${image.mimeType};base64,${base64}`,
    });
  }
}

// Last context gauge forwarded per session, so the statusLine's 2-second refresh
// only costs an IPC message when the number actually moved.
const lastContextReport = new Map();
// Throttle agy/codex transcript context reads per session (skip if read <2s ago
// or if the file's mtimeMs & size haven't changed).
const CONTEXT_READ_THROTTLE_MS = 2000;
const lastContextRead = new Map(); // id -> { at, mtimeMs, size }

const MAX_BODY_BYTES = 32 * 1024 * 1024;
let hookServerInstance = null;

async function readContextReportThrottled(id, file, family, model) {
  const now = Date.now();
  const prev = lastContextRead.get(id);
  if (prev && prev.file === file && now - prev.at < CONTEXT_READ_THROTTLE_MS) return;
  let st;
  try { st = await stat(file); } catch { return; }
  if (prev && prev.file === file && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
    prev.at = now;
    return;
  }
  lastContextRead.set(id, { file, at: now, mtimeMs: st.mtimeMs, size: st.size });
  const text = await readTranscriptTail(file, CONTEXT_TAIL_BYTES);
  const report = extractTranscriptContext(text, family, model);
  if (report) emitContextReport(id, report);
}

// A session's statusLine script (or agy transcript reader) reporting its live
// context-window fill. Deduplicated and forwarded to the session bar's badge.
function emitContextReport(ideId, rawReport) {
  const report = sanitizeContextReport(rawReport);
  if (!ideId || !report) return;
  const key = JSON.stringify(report);
  if (lastContextReport.get(ideId) === key) return;
  lastContextReport.set(ideId, key);
  sendToRenderer('session-context', { id: ideId, ...report });
}

function handleContextReport(ideId, body) {
  let parsed;
  try { parsed = JSON.parse(body); } catch { return; }
  emitContextReport(ideId, parsed);
}

function startHookServer() {
  const server = http.createServer((req, res) => {
    const chunks = [];
    let totalBytes = 0;
    let tooLarge = false;
    req.on('data', (d) => {
      if (tooLarge) return;
      totalBytes += d.length;
      if (totalBytes > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(d);
    });
    req.on('end', async () => {
      if (tooLarge) {
        res.statusCode = 413;
        res.end('{}');
        return;
      }
      const body = Buffer.concat(chunks, totalBytes).toString('utf8');
      const url = new URL(req.url, 'http://localhost');
      const ideId = url.searchParams.get('ide');
      if (url.pathname === '/statusline') {
        handleContextReport(ideId, body);
        res.end('{}');
        return;
      }
      let payload;
      // The BOM strip is for Codex on Windows: its hooks run through PowerShell,
      // whose stdin piping prepends a UTF-8 BOM that JSON.parse rejects.
      try { payload = JSON.parse(body.replace(/^\uFEFF/, '')); } catch { res.end('{}'); return; } // ignore malformed
      try {
        // Every hook URL carries the IDE's own session id (`?ide=`); rewrite the
        // payload to speak it, and remember the id the CLI is really running under
        // — Codex invents one (the handle `codex resume` needs), and Claude mints a
        // new one whenever the conversation forks (see normalizeHookPayload).
        payload = normalizeAgyPayload(payload);
        if (!payload) { res.end('{}'); return; }
        const normalized = normalizeHookPayload(payload, ideId);
        payload = normalized.payload;
        if (normalized.agentSessionId) sessions.noteAgentSessionId(ideId, normalized.agentSessionId);
        let stopTail = null;
        let stopTailFile = '';
        if (payload.session_id) {
          // Codex generates its own ID even for the main conversation. It must
          // represent the main origin, not a Claude-style fork.
          const session = sessions.sessions.get(payload.session_id);
          const family = modelFamily(session?.model);
          const originId = hookOriginId(family, normalized.agentSessionId);
          if ((family === 'agy' || family === 'codex') && payload.hook_event_name === 'Stop') {
            const file = payload.transcript_path || session?.transcript;
            if (file) {
              stopTail = await readTranscriptTail(file, CONTEXT_TAIL_BYTES).catch(() => '');
              stopTailFile = file;
              if (isTranscriptTurnInterrupted(stopTail, family)) payload = { ...payload, hook_event_name: 'TurnInterrupted' };
            }
          }
          if (session) noteInterruptTarget(payload, originId, family);
          handleStatus(payload, originId);
        }
        // Await before answering the hook: on PreToolUse this snapshots the
        // working tree, and the command hook blocks the tool from running until
        // we respond — so the "before" snapshot is guaranteed to predate the
        // tool's filesystem changes (see recordSessionActivity). Fast for every
        // other event (no git call), so the added latency is bounded to file-
        // touching tools.
        const meta = await sessions.recordSessionActivity(payload);
        if (meta) sendToRenderer('session-meta', meta);
        // Not awaited: showing the image must never hold up the tool's hook reply.
        if (payload.session_id) forwardSeenImages(payload).catch((err) => console.error('[seen images]', err.message));
        // agy and codex have no statusLine script; read their latest token counts from the transcript.
        const ctxSession = payload.session_id && sessions.sessions.get(payload.session_id);
        const ctxFamily = ctxSession && modelFamily(ctxSession.model);
        const ctxFile = ctxSession && (payload.transcript_path || ctxSession.transcript);
        if ((ctxFamily === 'agy' || ctxFamily === 'codex') && ctxFile) {
          if (stopTail !== null && stopTailFile === ctxFile) {
            const report = extractTranscriptContext(stopTail, ctxFamily, ctxSession.model);
            if (report) emitContextReport(payload.session_id, report);
          } else {
            readContextReportThrottled(payload.session_id, ctxFile, ctxFamily, ctxSession.model).catch(() => {});
          }
        }
      } catch (err) {
        // Tracking this session's activity failed — surface it instead of silently
        // losing the session's edit/commit state (and never crash the hook server).
        sessions.reportSessionError('tracking session activity', err);
      }
      // The reply becomes the hook's stdout (curl echoes the response body), and
      // Codex parses a Stop hook's stdout as JSON — a bare "ok" fails its parse
      // and surfaces as "hook returned invalid stop hook JSON output" in the TUI.
      // `{}` (no directives) satisfies both CLIs.
      res.end('{}');
    });
  });
  hookServerInstance = server;
  server.listen(0, '127.0.0.1', () => { hookPort = server.address().port; });
}

function stopHookServer() {
  if (shellCheckTimer) {
    clearTimeout(shellCheckTimer);
    shellCheckTimer = null;
  }
  if (hookServerInstance) {
    try { hookServerInstance.close(); } catch { /* already closed */ }
    hookServerInstance = null;
  }
  hookPort = 0;
}

// Attach to the existing exports object instead of replacing it: hook-server is
// required before sessions (see main/index.js), so sessions captures this object
// mid-load. Reassigning module.exports here would swap in a new object sessions
// never sees, leaving hookServer.hooksSettings undefined at spawn time.
Object.assign(module.exports, { startHookServer, stopHookServer, getHookPort, hooksSettings, setDetailedToolHooks, clearTracking, checkInterruptInput });
