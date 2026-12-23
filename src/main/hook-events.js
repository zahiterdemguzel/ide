// Pure (Electron-free) hook logic for the status dots: the event -> state mapping,
// the resume-downgrade rule, and the per-session settings JSON. The http server,
// sessions/IPC glue, and the live hookPort live in hook-server.js. Kept here so
// this — the heart of .claude/memory/status-detection.md — stays unit-tested
// (test/hook-events.test.js).

// The tools whose whole purpose is to block on the user: Claude asking a
// multiple-choice question. The question itself is read off this same payload by
// src/main/ask-lib.js.
const { isAskTool, ASK_TOOLS } = require('./ask-lib');
const { TEXT_EDIT_TOOLS } = require('./fs-track');

// Map a Claude Code hook payload to a session status, or null to leave it
// unchanged. PostToolUse sniffs the command for a `git push` so the dot can flip
// to "pushed"; everything else maps by event name.
function eventToState(payload) {
  // `agent_id` is present only when the hook fires inside a Task-tool subagent's
  // own context (Claude Code docs: "Use this to distinguish subagent hook calls
  // from main-thread calls"). A subagent's own Stop/UserPromptSubmit/etc. must
  // never drive the session dot or the completion chime — the wrapping Task
  // tool call already keeps the session "working" via its own PreToolUse/
  // PostToolUse, which fire without agent_id since the main thread invokes them.
  // This also guards against CLI versions where a subagent's stop is mis-routed
  // as `Stop` instead of `SubagentStop`.
  if (payload.agent_id) return null;
  switch (payload.hook_event_name) {
    case 'Stop': return 'completed';
    case 'StopFailure':
    case 'TurnInterrupted': return 'interrupted';
    // Claude Code fires Notification for two very different things: a permission
    // prompt ("Claude needs your permission to use Bash") and the generic idle
    // notice ("Claude is waiting for your input"), which follows *every* finished
    // turn once it sits unattended — including turns that merely end with a prose
    // question. Only the permission one actually blocks the session, so only it may
    // light the green "needs you" cue; agents end turns with questions all the
    // time, and needs-input is reserved for real blocking asks (this, the
    // PermissionRequest event, and the ask tool's PreToolUse below).
    case 'Notification':
      return /permission/i.test(String(payload.message || '')) ? 'needs-input' : null;
    case 'PermissionRequest': return 'needs-input';
    case 'PostToolUse': {
      // Codex may hand a shell tool's command over as an argv array; joined it
      // sniffs the same as Claude's single string.
      const raw = payload.tool_input && payload.tool_input.command;
      const c = Array.isArray(raw) ? raw.join(' ') : raw;
      if (c && /git\s+push/.test(c)) return 'pushed';
      return 'working';
    }
    // A session that has only just started has no work in flight yet — it sits
    // idle (gray) until the user submits the first prompt. Yellow ("working") is
    // reserved for an agent actively responding.
    case 'SessionStart': return 'idle';
    // Antigravity has no UserPromptSubmit; its PreInvocation (every planner step) is
    // the "agent is thinking" signal, tool-less turns included.
    case 'UserPromptSubmit': case 'PreInvocation': return 'working';
    // Claude asking the user a multiple-choice question is a *tool call* — so the
    // only hook it fires is an ordinary PreToolUse, and Claude Code sends no
    // Notification for it. Left as `working` the session would sit yellow with a
    // question on screen and nothing saying so, and the phone (which renders the
    // session as a chat and never sees the terminal) would never learn to ask it.
    case 'PreToolUse': return isAskTool(payload.tool_name) ? 'needs-input' : 'working';
    default: return null;
  }
}

// Whether a main-thread PreToolUse payload spawns a subagent. Claude Code has
// named the spawning tool `Task` historically and `Agent` on newer CLIs — both
// count. Each spawn is later balanced by exactly one subagent stop, so counting
// spawns against stops tells us how many agents are still in flight.
const SUBAGENT_TOOLS = new Set(['Task', 'Agent']);
function spawnsSubagent(payload) {
  return payload.hook_event_name === 'PreToolUse' && SUBAGENT_TOOLS.has(payload.tool_name);
}

// Whether a payload signals a subagent finishing. `SubagentStop` is the canonical
// event; some CLI versions instead mis-route it as a `Stop` fired in the
// subagent's own context (carrying its agent_id), so that shape must count as the
// same signal — otherwise the in-flight count never drains and the session hangs
// yellow forever.
function isSubagentStop(payload) {
  return payload.hook_event_name === 'SubagentStop'
    || (isStopEvent(payload.hook_event_name) && Boolean(payload.agent_id));
}

// Claude Code fires `StopFailure` *instead of* `Stop` when an API error (a usage
// limit, an auth failure, an overload) ends the turn. It ends the turn just the
// same, so it settles the session like a Stop — otherwise a session that hit its
// limit sat yellow forever — but as `interrupted`: the work was cut off, not done.
function isStopEvent(eventName) {
  return eventName === 'Stop' || eventName === 'StopFailure' || eventName === 'TurnInterrupted';
}

// Whether the main conversation's turn was just cut off by a usage limit. Such a
// session is told to carry on once it moves to another account (sessions.js).
function isUsageLimitStop(payload) {
  return payload.hook_event_name === 'StopFailure' && payload.error === 'rate_limit' && !payload.agent_id;
}

// The conversation a payload belongs to when the CLI reports no id of its own —
// i.e. an ordinary Claude session still running under the id we spawned it with.
const MAIN_ORIGIN = 'main';
// A conversation that hasn't fired a single hook in this long is not running.
// Every tool call refreshes its stamp, so only a truly abandoned origin ages out
// — which is the escape hatch for the one shape we can't observe directly: a
// `/fork` that *replaces* the conversation (the old id simply stops existing and
// never fires its `Stop`), as opposed to one that runs alongside it.
const ORIGIN_STALE_MS = 5 * 60 * 1000;

// Layer agent-aware gating over eventToState so the finish chime waits for the
// LAST agent in a session, not the first. Two different things can outlive the
// main agent's turn, and both must hold the session yellow:
//
//  - **Subagents** start and stop by `agent_id`. Older tool hooks can announce
//    a spawn without an id; the first event from that agent claims its slot.
//  - **Forked conversations** (`/fork`). These are not subagents at all — the CLI
//    runs each one as a *separate conversation with its own session_id*, so their
//    hooks carry no `agent_id` and, once `normalizeHookPayload` maps them back
//    onto our session, a fork's `Stop` looked exactly like the main agent
//    finishing. That's why a session with forks still working went green: the
//    first `Stop` from any of them settled the whole session. So instead of one
//    `mainStopped` boolean we track the *set of conversation ids currently in
//    flight* (`active`), keyed by the CLI's own session id (`opts.originId`,
//    which the hook server takes from normalizeHookPayload). Each conversation's
//    activity adds it, each conversation's `Stop` removes only itself.
//
// `tracking` is the caller-held per-session bookkeeping
// { subagents, agents, active, stopped, stoppedIds }. `opts` is { originId, now }.
// deriveStatus returns the state to apply (or null to leave the dot unchanged)
// alongside the next tracking. Pure and unit-tested (test/hook-events.test.js).
function deriveStatus(payload, tracking = {}, opts = {}) {
  const origin = opts.originId || MAIN_ORIGIN;
  const now = opts.now || 0;
  let subagents = tracking.subagents || 0;
  // Whether any conversation in this session has reported a `Stop` this turn. An
  // empty in-flight set means "nothing running" both before the first event and
  // after the last stop, so this is what tells the two apart — without it a stray
  // subagent stop arriving before any work would settle the session.
  let stopped = Boolean(tracking.stopped);
  // `now` of 0 means the caller isn't supplying a clock (tests, mostly) — then
  // nothing ages out and the set is driven purely by stops. The main conversation is
  // also kept while a tool of its is running: a long build fires no hook until it ends.
  const isRunningMain = (a) => a.id === MAIN_ORIGIN && a.tools > 0;
  let active = (tracking.active || []).filter((a) => !now || now - a.at < ORIGIN_STALE_MS || isRunningMain(a));
  // `toolDelta` counts the tools in flight; without one the count starts over, since a
  // new prompt means any tool still counted ended without telling us (denied, errored).
  const touchOrigin = (toolDelta = null) => {
    const previous = active.find((a) => a.id === origin);
    const tools = toolDelta === null ? 0 : Math.max(0, (previous?.tools || 0) + toolDelta);
    const entry = { id: origin, at: now };
    if (tools) entry.tools = tools;
    active = [...active.filter((a) => a.id !== origin), entry];
  };
  const dropOrigin = () => { active = active.filter((a) => a.id !== origin); };
  // Agent ids already counted as stopped this turn. A finishing subagent can
  // announce itself twice — a `SubagentStop` AND a mis-routed `Stop`, both with
  // its agent_id — and counting both drains the in-flight count for two agents,
  // settling the session (and ringing the chime) while another background agent
  // is still running. Only the first stop per agent_id may decrement.
  let stoppedIds = tracking.stoppedIds || [];
  // A confirmed subagent (at: null) stays live until its stop. A long model
  // response or shell command can go minutes without emitting another hook.
  // Context-only sightings can be forks with no matching stop, so those expire.
  let agents = (tracking.agents || []).filter((a) => a.at === null || !now || now - a.at < ORIGIN_STALE_MS);
  const failed = payload.hook_event_name === 'StopFailure';
  const ev = isStopEvent(payload.hook_event_name) ? 'Stop' : payload.hook_event_name;
  let interrupted = Boolean(tracking.interrupted);
  const subagentStopped = isSubagentStop(payload);
  // Set for an event fired inside an agent's own context: it updates the
  // bookkeeping but never maps to a state of its own.
  let agentContext = false;

  if (subagentStopped) {
    const id = payload.agent_id;
    if (id && stoppedIds.includes(id)) {
      // Duplicate stop for an agent already drained — ignore entirely.
      return { state: null, tracking };
    }
    // An agent we'd already seen claimed its spawn slot when it first appeared, so
    // it only leaves `agents`; one we never saw drains the unmatched-spawn count.
    if (id && agents.some((a) => a.id === id)) {
      stoppedIds = [...stoppedIds, id];
      agents = agents.filter((a) => a.id !== id);
    } else {
      if (id) stoppedIds = [...stoppedIds, id];
      subagents = Math.max(0, subagents - 1);
    }
    // Deliberately no touchOrigin(): a subagent finishing says nothing about
    // whether its parent conversation is still running.
  } else if (ev === 'SubagentStart' || payload.agent_id) {
    const started = ev === 'SubagentStart';
    const id = payload.agent_id;
    if (started) {
      // A resumed agent can start again under the same id. Its start says
      // nothing about whether the main chat is busy.
      stoppedIds = stoppedIds.filter((stoppedId) => stoppedId !== id);
      if (!id) subagents += 1;
      if (!active.length) stopped = true;
    }
    if (id && !stoppedIds.includes(id)) {
      const known = agents.find((a) => a.id === id);
      const claimsSpawn = !known && subagents > 0;
      if (claimsSpawn) subagents -= 1;
      const at = started || claimsSpawn || known?.at === null ? null : now;
      agents = [...agents.filter((a) => a.id !== id), { id, at }];
    }
    agentContext = !started;
  } else if (ev === 'UserPromptSubmit' || ev === 'PreInvocation') {
    // An unmatched legacy spawn may never have started (e.g. a denied tool).
    // An identified agent can still be working across several main turns.
    if (ev === 'UserPromptSubmit' && !active.length && !agents.length && origin === MAIN_ORIGIN) {
      subagents = 0; stoppedIds = [];
    }
    // The main turn is open again whatever still runs behind it, so an agent finishing
    // must not settle it on the strength of the previous turn's Stop.
    if (ev === 'UserPromptSubmit' && origin === MAIN_ORIGIN) stopped = false;
    if (origin === MAIN_ORIGIN || (!active.length && !agents.length && !subagents)) interrupted = false;
    touchOrigin();
  } else if (ev === 'PreToolUse' || ev === 'PostToolUse') {
    // Tool activity means this conversation is running (again) — e.g. a main
    // agent re-invoked to process a finished background task — so a stop
    // arriving mid-work must not settle the session out from under it.
    if (spawnsSubagent(payload)) subagents += 1;
    touchOrigin(ev === 'PreToolUse' ? 1 : -1);
  } else if (ev === 'Stop') {
    // Only the conversation that stopped leaves the in-flight set; a fork's Stop
    // must not stand in for the main agent's (or another fork's).
    dropOrigin();
    stopped = true;
    if (payload.hook_event_name === 'TurnInterrupted') interrupted = true;
  }

  const next = { subagents, agents, active, stopped, stoppedIds };
  if (interrupted) next.interrupted = true;
  // Every background agent in flight: ones counted from a spawn we saw, plus ones
  // we only know about because they've been firing events of their own.
  const inFlight = subagents + agents.length;

  // Whether the *main* conversation — the one the user types into — is itself
  // running. That's what the dot's colour answers: yellow means "the chat is busy,
  // you can't send anything", green means "it's yours". Background work (subagents,
  // and forks, which `/fork` runs as their own conversations) doesn't block the
  // chat, so it can't turn the dot yellow — it only keeps it *spinning*.
  const mainBusy = active.some((a) => a.id === MAIN_ORIGIN);
  // Work of any kind is still in flight, but not in the main conversation.
  const backgroundOnly = stopped && !mainBusy && (active.length > 0 || inFlight > 0);

  if (ev === 'SubagentStart') return { state: mainBusy ? 'working' : 'bg-agents', tracking: next };

  // An agent-context event never paints the chat, but it can reveal that background
  // work is running under a chat that already settled — which is exactly the green
  // spinner. Without this a `/fork` would leave the dot flat green until it stopped.
  if (agentContext) return { state: backgroundOnly ? 'bg-agents' : null, tracking: next };

  // A stop (conversation or subagent) settles the session to `completed` only once
  // every conversation has stopped AND no subagents remain; until then something is
  // still running, and which state that is depends only on whether the *main* chat
  // is the thing running.
  if (subagentStopped || ev === 'Stop') {
    if (backgroundOnly) return { state: 'bg-agents', tracking: next };
    if (!stopped || active.length || inFlight > 0) return { state: 'working', tracking: next };
    return { state: failed || interrupted ? 'interrupted' : 'completed', tracking: next };
  }
  // A background conversation's own activity mustn't paint the chat yellow either:
  // a fork churning away after the main agent stopped leaves the chat free, so it
  // reads as the green spinner. Its blocking asks (needs-input) still come through
  // — those are addressed to the user and outrank "merely running".
  const state = eventToState(payload);
  // A successful push is still a tool result inside a turn. Keep the session
  // busy until Stop; otherwise bulk cleanup can kill it while it is continuing.
  if (state === 'pushed' && active.length) return { state: backgroundOnly ? 'bg-agents' : 'working', tracking: next };
  if (state === 'working' && backgroundOnly) return { state: 'bg-agents', tracking: next };
  return { state, tracking: next };
}

// Whether a derived state should overwrite the current one. Resuming a saved
// session fires SessionStart -> idle, which must NOT wipe the meaningful colour
// (completed/pushed/interrupted) it was reopened with — so reject an idle that
// would downgrade an already-meaningful state. A brand-new session is already
// idle, so it is unaffected; any non-idle state always applies.
function shouldApplyState(next, current) {
  return !(next === 'idle' && current && current !== 'idle');
}

// The `claude --settings <json>` payload that wires every hook event to POST its
// raw stdin to our local server on `port`. One command for all events keeps this
// trivial; events Claude Code doesn't recognise simply never fire. When a
// `statusLineCommand` is given it's injected as the session's statusLine, so the
// per-session token/cost meter rides on the same settings flag as the hooks —
// the user's global settings are still never touched.
// `ideId` tags every hook with the IDE's own session id (`?ide=`), exactly as the
// Codex hooks do. Claude is spawned with `--session-id <our uuid>`, so its
// payloads normally already carry it — but the CLI *changes* its session id
// mid-run: `/fork` (and a forked agent's own turns) continue in a brand-new
// session with a new id and a new transcript file. Those payloads then named a
// session this app has never heard of, so recordSessionActivity dropped them on
// the floor and the fork's edits, status and chat were all invisible. The URL tag
// is the one thing the CLI can't rewrite, so normalizeHookPayload can always map
// the payload back onto our session. Quoted because Claude runs hook commands
// through the platform shell.
//
// `detailedToolHooks: false` (Settings → General → "Track every tool call" off)
// narrows the tool hooks to the few tools whose payloads drive something:
// subagent spawns (in-flight count), ask tools (needs-input + the phone's
// question card), text edits (the replayable op log), and — Post only — Bash, for
// the `git push` sniff and the bulk-VCS re-baseline. Every other tool call fires
// no hook at all, which is what makes a session with many subagents light: each
// hook is a `curl` process the tool waits on, and a Bash/MCP Pre/Post also costs a
// working-tree scan. The trade: Bash/MCP file changes are attributed by the
// turn-wide diff at each Stop/SubagentStop instead of per tool call, and the
// row's tool line only names the matched tools.
//
// `Read` and MCP tools keep their PostToolUse: those results are where the
// images the model is shown arrive (the "Seen by AI" panel, seen-images-lib.js).
// Post alone opens no working-tree snapshot, so it stays a cheap hook.
const IMAGE_RESULT_TOOLS = ['Read', 'mcp__.*'];

function lightToolMatchers() {
  const pre = [...ASK_TOOLS, ...SUBAGENT_TOOLS, ...TEXT_EDIT_TOOLS].join('|');
  return { PreToolUse: pre, PostToolUse: [pre, 'Bash', ...IMAGE_RESULT_TOOLS].join('|') };
}

const STATUS_LINE_REFRESH_SECONDS = 2;

// Where a session's statusLine script reports its live context-window fill.
// Tagged `?ide=` like the hook URLs, so a forked conversation still lands on
// our session.
function statusLineReportUrl(port, ideId) {
  return `http://127.0.0.1:${port}/statusline${ideId ? `?ide=${ideId}` : ''}`;
}

function hooksSettings(port, statusLineCommand, ideId, { detailedToolHooks = true } = {}) {
  const url = `http://127.0.0.1:${port}/hook${ideId ? `?ide=${ideId}` : ''}`;
  const cmd = `curl -s -X POST "${url}" -d @-`;
  const entry = (matcher) => [{ matcher, hooks: [{ type: 'command', command: cmd }] }];
  const events = ['SessionStart', 'UserPromptSubmit', 'PreToolUse',
    'PostToolUse', 'Notification', 'PermissionRequest', 'Stop', 'StopFailure', 'SubagentStart', 'SubagentStop'];
  const matchers = detailedToolHooks ? {} : lightToolMatchers();
  const hooks = {};
  for (const e of events) hooks[e] = entry(matchers[e] || '*');
  // Turn off agent view in every spawned session: this app already manages
  // sessions side by side, so Claude Code's own background-agent screen (opened
  // with `claude agents`) is redundant here. There is no CLI flag for it — the
  // only toggles are the `disableAgentView` setting and the
  // CLAUDE_CODE_DISABLE_AGENT_VIEW env var — so we set it on the same per-session
  // settings blob, leaving the user's global settings untouched.
  const settings = { hooks, disableAgentView: true };
  // padding: 0 removes Claude's own side padding so $COLUMNS matches the usable
  // width and the right-aligned cost reaches the edge without being clipped.
  // refreshInterval re-runs the command every N seconds on top of Claude's
  // event-driven refreshes, so the context gauge keeps moving mid-turn (e.g.
  // during a long Bash call or while subagents stream) instead of freezing
  // until the next message lands.
  // The report URL argument makes the script also POST the context gauge back
  // to the hook server, which feeds the session bar's context badge (renderer).
  if (statusLineCommand) {
    settings.statusLine = {
      type: 'command', command: `${statusLineCommand} "${statusLineReportUrl(port, ideId)}"`, padding: 0,
      refreshInterval: STATUS_LINE_REFRESH_SECONDS,
    };
  }
  return JSON.stringify(settings);
}

// Map a hook payload onto the IDE's own session id. Every hook URL carries ours
// as `?ide=<id>`, and this rewrite makes the payload speak our id everywhere
// downstream (status, tracking, chat) whenever the CLI's own id differs — Codex
// invents its session UUID (it has no --session-id), and Claude *replaces* the
// one we gave it whenever the conversation forks (`/fork`). Without the rewrite
// those payloads name a session the app doesn't know and are dropped entirely.
// The CLI's own id is returned as `agentSessionId`: it's what `codex resume`
// needs later, and for Claude it's the id of the conversation actually running.
// Payloads that already match pass through untouched.
function normalizeHookPayload(payload, ideId) {
  if (!ideId || !payload || payload.session_id === ideId) return { payload, agentSessionId: '' };
  return { payload: { ...payload, session_id: ideId }, agentSessionId: String(payload.session_id || '') };
}

// Codex's session UUID belongs to the main conversation even though it differs
// from the IDE's UUID; Claude's differing IDs can identify forked conversations.
function hookOriginId(family, agentSessionId) {
  return family === 'codex' || family === 'agy' ? '' : agentSessionId;
}

const isInterruptKey = (data) => data === '\x1b' || data === '\x03';
const canStartInterruptCheck = (family, state, hasTarget, hasPty) => (
  Boolean(hasPty && (hasTarget || family === 'agy') && ['working', 'needs-input'].includes(state))
);
const shouldKeepInterruptCheck = (family, state) => (
  ['working', 'needs-input', 'bg-agents'].includes(state)
  || ((family === 'agy' || family === 'codex') && state === 'completed')
);
const shouldSettleInterrupt = (family, state) => family === 'agy' && state === 'working';

module.exports = {
  eventToState, deriveStatus, shouldApplyState,
  hooksSettings, normalizeHookPayload, hookOriginId, isUsageLimitStop, ORIGIN_STALE_MS,
  isInterruptKey, canStartInterruptCheck, shouldKeepInterruptCheck, shouldSettleInterrupt,
};
