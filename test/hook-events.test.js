const { test } = require('node:test');
const assert = require('node:assert/strict');
const { eventToState, deriveStatus, shouldApplyState, hooksSettings, normalizeHookPayload, hookOriginId, isUsageLimitStop, ORIGIN_STALE_MS } = require('../src/main/hook-events');

test('eventToState: Stop -> completed', () => {
  assert.equal(eventToState({ hook_event_name: 'Stop' }), 'completed');
});

test('eventToState: only blocking asks -> needs-input', () => {
  assert.equal(eventToState({ hook_event_name: 'PermissionRequest' }), 'needs-input');
  // A permission-flavoured Notification is a blocking ask too (older CLIs announce
  // permissions only this way)...
  assert.equal(
    eventToState({ hook_event_name: 'Notification', message: 'Claude needs your permission to use Bash' }),
    'needs-input',
  );
  // ...but the idle "waiting for your input" notice follows every unattended turn —
  // including ones that merely end with a prose question — and must not flip the dot.
  assert.equal(
    eventToState({ hook_event_name: 'Notification', message: 'Claude is waiting for your input' }),
    null,
  );
  assert.equal(eventToState({ hook_event_name: 'Notification' }), null);
});

test('eventToState: SessionStart -> idle (gray until first prompt)', () => {
  assert.equal(eventToState({ hook_event_name: 'SessionStart' }), 'idle');
});

test('eventToState: UserPromptSubmit and PreToolUse -> working', () => {
  assert.equal(eventToState({ hook_event_name: 'UserPromptSubmit' }), 'working');
  assert.equal(eventToState({ hook_event_name: 'PreToolUse' }), 'working');
});

test('eventToState: the tool that asks the user a question -> needs-input', () => {
  // Claude asking a multiple-choice question is a tool call, and Claude Code fires no
  // Notification for it — so this PreToolUse is the only word we get that the session
  // has stopped and is waiting on a menu. Called `working`, it would sit yellow with a
  // question on screen and nothing to say so, and the phone would never be asked at all.
  assert.equal(eventToState({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion' }), 'needs-input');
  // and it goes back to working the moment the answer comes in
  assert.equal(eventToState({ hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion' }), 'working');
  // a subagent's own question never drives the session's dot
  assert.equal(
    eventToState({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', agent_id: 'sub-1' }),
    null,
  );
});

test('deriveStatus: a question blocks the session, its answer releases it', () => {
  let tracking;
  let r = deriveStatus({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion' }, tracking);
  assert.equal(r.state, 'needs-input');
  r = deriveStatus({ hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion' }, r.tracking);
  assert.equal(r.state, 'working');
});

test('eventToState: PostToolUse without a command -> working', () => {
  assert.equal(eventToState({ hook_event_name: 'PostToolUse' }), 'working');
  assert.equal(eventToState({ hook_event_name: 'PostToolUse', tool_input: {} }), 'working');
});

test('eventToState: PostToolUse running git push -> pushed', () => {
  assert.equal(
    eventToState({ hook_event_name: 'PostToolUse', tool_input: { command: 'git push origin master' } }),
    'pushed',
  );
  // tolerant of extra whitespace between git and push
  assert.equal(
    eventToState({ hook_event_name: 'PostToolUse', tool_input: { command: 'git   push' } }),
    'pushed',
  );
});

test('eventToState: a non-push command on PostToolUse stays working', () => {
  assert.equal(
    eventToState({ hook_event_name: 'PostToolUse', tool_input: { command: 'git pull' } }),
    'working',
  );
  // "push" inside an unrelated word is not a git push
  assert.equal(
    eventToState({ hook_event_name: 'PostToolUse', tool_input: { command: 'echo pushup' } }),
    'working',
  );
});

test('eventToState: unknown / missing events map to null (left unchanged)', () => {
  assert.equal(eventToState({ hook_event_name: 'SomethingElse' }), null);
  assert.equal(eventToState({}), null);
});

test('eventToState: any event carrying agent_id (a Task-tool subagent context) is ignored', () => {
  // agent_id is only present when the hook fires inside a subagent's own
  // context, never for the main thread's Task tool call itself.
  assert.equal(eventToState({ hook_event_name: 'Stop', agent_id: 'sub-1' }), null);
  assert.equal(eventToState({ hook_event_name: 'UserPromptSubmit', agent_id: 'sub-1' }), null);
  assert.equal(eventToState({ hook_event_name: 'PreToolUse', agent_id: 'sub-1' }), null);
  assert.equal(
    eventToState({ hook_event_name: 'PostToolUse', agent_id: 'sub-1', tool_input: { command: 'git push' } }),
    null,
  );
});

// deriveStatus: subagent-aware gating of the completed state / finish chime.
// Threads its returned tracking through a sequence of events like the hook server.
// Each payload may carry a non-standard `origin` (the CLI session id it came
// from, as the hook server supplies it) and `at` (the clock reading).
function runEvents(payloads) {
  let tracking = {};
  const states = [];
  for (const { origin, at, ...p } of payloads) {
    const r = deriveStatus(p, tracking, { originId: origin, now: at });
    tracking = r.tracking;
    states.push(r.state);
  }
  return { states, tracking };
}

test('deriveStatus: no subagents — main Stop completes immediately (unchanged behavior)', () => {
  const { states } = runEvents([
    { hook_event_name: 'UserPromptSubmit' },
    { hook_event_name: 'PreToolUse', tool_name: 'Edit' },
    { hook_event_name: 'Stop' },
  ]);
  assert.deepEqual(states, ['working', 'working', 'completed']);
});

test('deriveStatus: a turn ended by an API error (StopFailure) settles as interrupted', () => {
  const { states, tracking } = runEvents([
    { hook_event_name: 'UserPromptSubmit' },
    { hook_event_name: 'PreToolUse', tool_name: 'Edit' },
    { hook_event_name: 'StopFailure', error: 'rate_limit' },
  ]);
  assert.deepEqual(states, ['working', 'working', 'interrupted']);
  assert.equal(tracking.stopped, true);
  assert.equal(eventToState({ hook_event_name: 'StopFailure' }), 'interrupted');
});

test('isUsageLimitStop: only a main-thread StopFailure for a rate limit', () => {
  assert.equal(isUsageLimitStop({ hook_event_name: 'StopFailure', error: 'rate_limit' }), true);
  assert.equal(isUsageLimitStop({ hook_event_name: 'StopFailure', error: 'overloaded' }), false);
  assert.equal(isUsageLimitStop({ hook_event_name: 'StopFailure', error: 'rate_limit', agent_id: 'a' }), false);
  assert.equal(isUsageLimitStop({ hook_event_name: 'Stop' }), false);
});

test('deriveStatus: a blocking subagent that finishes before main still completes on Stop', () => {
  const { states } = runEvents([
    { hook_event_name: 'PreToolUse', tool_name: 'Task' },
    { hook_event_name: 'SubagentStop' },
    { hook_event_name: 'Stop' },
  ]);
  // SubagentStop before main Stop keeps it working; the final Stop completes it.
  assert.deepEqual(states, ['working', 'working', 'completed']);
});

test('deriveStatus: a background subagent outliving main Stop holds completed until it finishes', () => {
  const { states } = runEvents([
    { hook_event_name: 'PreToolUse', tool_name: 'Task' },
    { hook_event_name: 'Stop' }, // main done (chat free) but subagent still running
    { hook_event_name: 'SubagentStop' }, // last agent finishes -> now complete
  ]);
  assert.deepEqual(states, ['working', 'bg-agents', 'completed']);
});

test('deriveStatus: completed fires only once the LAST of several subagents finishes', () => {
  const { states } = runEvents([
    { hook_event_name: 'PreToolUse', tool_name: 'Task' },
    { hook_event_name: 'PreToolUse', tool_name: 'Task' },
    { hook_event_name: 'Stop' },
    { hook_event_name: 'SubagentStop' },
    { hook_event_name: 'SubagentStop' },
  ]);
  assert.deepEqual(states, ['working', 'working', 'bg-agents', 'bg-agents', 'completed']);
});

test('deriveStatus: bg-agents is about the MAIN chat being free, not about what runs', () => {
  // Both kinds of background work — a fork and a subagent — outlive the main Stop
  // here, and the dot stays green-spinning until the last of them is out.
  const { states } = runEvents([
    { hook_event_name: 'PreToolUse', tool_name: 'Task' },
    { hook_event_name: 'UserPromptSubmit', origin: 'fork-1' },
    { hook_event_name: 'Stop' },                    // main out; fork + subagent run on
    { hook_event_name: 'Stop', origin: 'fork-1' },  // fork out; subagent still in flight
    { hook_event_name: 'SubagentStop' },
  ]);
  assert.deepEqual(states, ['working', 'working', 'bg-agents', 'bg-agents', 'completed']);
});

test('deriveStatus: a fork working past the main Stop leaves the chat free (green spinner)', () => {
  // `/fork` runs as its own conversation and does NOT block the chat, so the dot
  // must not read yellow ("busy") — it reads green and spinning ("yours, but work
  // is still running"). This also covers the fork whose events only start arriving
  // after the main Stop: its activity must un-settle the dot, not leave it green.
  const { states } = runEvents([
    { hook_event_name: 'UserPromptSubmit' },
    { hook_event_name: 'Stop' },                                 // main out, nothing else yet
    { hook_event_name: 'UserPromptSubmit', origin: 'fork-1' },   // the fork starts up
    { hook_event_name: 'PreToolUse', tool_name: 'Edit', origin: 'fork-1' },
    { hook_event_name: 'Stop', origin: 'fork-1' },
  ]);
  assert.deepEqual(states, ['working', 'completed', 'bg-agents', 'bg-agents', 'completed']);
});

test('deriveStatus: a forks blocking ask still outranks the green spinner', () => {
  const { states } = runEvents([
    { hook_event_name: 'UserPromptSubmit' },
    { hook_event_name: 'Stop' },
    { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', origin: 'fork-1' },
  ]);
  assert.deepEqual(states, ['working', 'completed', 'needs-input']);
});

test('deriveStatus: a new user turn resets stale subagent bookkeeping', () => {
  const { tracking } = runEvents([
    { hook_event_name: 'PreToolUse', tool_name: 'Task' },
    { hook_event_name: 'Stop' }, // held (subagent still counted)
    { hook_event_name: 'UserPromptSubmit' }, // fresh turn wipes the orphaned count
  ]);
  assert.deepEqual(tracking,
    { subagents: 0, agents: [], active: [{ id: 'main', at: 0 }], stopped: false, stoppedIds: [] });
});

test('deriveStatus: a stray SubagentStop never drives the count negative', () => {
  const { states, tracking } = runEvents([
    { hook_event_name: 'SubagentStop' },
    { hook_event_name: 'Stop' },
  ]);
  assert.equal(tracking.subagents, 0);
  assert.deepEqual(states, ['working', 'completed']);
});

test('deriveStatus: newer CLIs name the spawning tool Agent — counted like Task', () => {
  const { states } = runEvents([
    { hook_event_name: 'PreToolUse', tool_name: 'Agent' },
    { hook_event_name: 'Stop' }, // main done, subagent still running -> held
    { hook_event_name: 'SubagentStop' },
  ]);
  assert.deepEqual(states, ['working', 'bg-agents', 'completed']);
});

test('deriveStatus: a subagent Stop (agent_id) is a subagent finishing, never the main agent', () => {
  // Some CLI versions mis-route a subagent's own stop as `Stop` (with agent_id)
  // instead of `SubagentStop`. It must decrement the in-flight count — NOT set
  // mainStopped and chime while the main agent is still working.
  const { states } = runEvents([
    { hook_event_name: 'UserPromptSubmit' },
    { hook_event_name: 'PreToolUse', tool_name: 'Task' },
    { hook_event_name: 'Stop', agent_id: 'sub-1' }, // subagent done; main still going
    { hook_event_name: 'Stop' }, // now the main agent really finishes
  ]);
  assert.deepEqual(states, ['working', 'working', 'working', 'completed']);
});

test('deriveStatus: a SubagentStop carrying agent_id still drains the count', () => {
  const { states } = runEvents([
    { hook_event_name: 'PreToolUse', tool_name: 'Task' },
    { hook_event_name: 'Stop' },
    { hook_event_name: 'SubagentStop', agent_id: 'sub-1' },
  ]);
  assert.deepEqual(states, ['working', 'bg-agents', 'completed']);
});

test('deriveStatus: subagent-context events never drive the dot while the chat is busy', () => {
  // A subagent's own UserPromptSubmit must not wipe the in-flight count, and its
  // tool activity must not drive the session state. It is still *registered* as a
  // live agent (see the /fork test below) — one already counted at its spawn, so
  // the total stays 1 rather than double-counting.
  const { states, tracking } = runEvents([
    { hook_event_name: 'PreToolUse', tool_name: 'Task' },
    { hook_event_name: 'UserPromptSubmit', agent_id: 'sub-1' },
    { hook_event_name: 'PreToolUse', tool_name: 'Edit', agent_id: 'sub-1' },
    { hook_event_name: 'PostToolUse', tool_input: { command: 'git push' }, agent_id: 'sub-1' },
    { hook_event_name: 'Notification', agent_id: 'sub-1' },
    { hook_event_name: 'Stop' }, // main done, but the subagent is still counted
  ]);
  assert.deepEqual(states, ['working', null, null, null, null, 'bg-agents']);
  assert.deepEqual(tracking, {
    subagents: 0, agents: [{ id: 'sub-1', at: null }], active: [], stopped: true, stoppedIds: [],
  });
});

test('deriveStatus: quiet subagents survive multiple main turns and finish by id', () => {
  const later = ORIGIN_STALE_MS + 100;
  const { states } = runEvents([
    { hook_event_name: 'PreToolUse', tool_name: 'Agent', at: 1 },
    { hook_event_name: 'SubagentStart', agent_id: 'build', at: 2 },
    { hook_event_name: 'PreToolUse', tool_name: 'Agent', at: 3 },
    { hook_event_name: 'SubagentStart', agent_id: 'test', at: 4 },
    { hook_event_name: 'Stop', at: 5 },
    { hook_event_name: 'UserPromptSubmit', at: later },
    { hook_event_name: 'Stop', at: later + 1 },
    { hook_event_name: 'SubagentStop', agent_id: 'test', at: later + 2 },
    { hook_event_name: 'Stop', agent_id: 'test', at: later + 3 },
    { hook_event_name: 'SubagentStop', agent_id: 'build', at: later + 4 },
  ]);
  assert.deepEqual(states, [
    'working', 'working', 'working', 'working', 'bg-agents',
    'working', 'bg-agents', 'bg-agents', null, 'completed',
  ]);
});

test('deriveStatus: a resumed subagent spins green while the main chat is ready', () => {
  const { states } = runEvents([
    { hook_event_name: 'UserPromptSubmit' },
    { hook_event_name: 'SubagentStart', agent_id: 'build' },
    { hook_event_name: 'SubagentStop', agent_id: 'build' },
    { hook_event_name: 'Stop' },
    { hook_event_name: 'SubagentStart', agent_id: 'build' },
    { hook_event_name: 'PreToolUse', tool_name: 'Bash', agent_id: 'build' },
    { hook_event_name: 'SubagentStop', agent_id: 'build' },
  ]);
  assert.deepEqual(states, ['working', 'working', 'working', 'completed', 'bg-agents', 'bg-agents', 'completed']);
});

test('deriveStatus: a /fork the main thread never announced still spins the dot', () => {
  // The bug this exists for: `/fork` is a slash command, so no `Task`/`Agent`
  // PreToolUse ever fires and the spawn count stays 0. The fork then speaks only
  // through agent_id events — which used to be dropped wholesale, leaving a
  // session with a fork hard at work sitting flat green ("completed").
  const { states } = runEvents([
    { hook_event_name: 'UserPromptSubmit' },
    { hook_event_name: 'Stop' },                                    // chat settles
    { hook_event_name: 'PreToolUse', tool_name: 'Read', agent_id: 'fork-a' },
    { hook_event_name: 'PostToolUse', tool_name: 'Read', agent_id: 'fork-a' },
    { hook_event_name: 'SubagentStop', agent_id: 'fork-a' },
  ]);
  assert.deepEqual(states, ['working', 'completed', 'bg-agents', 'bg-agents', 'completed']);
});

test('deriveStatus: an unannounced agent holds the dot until the LAST one is out', () => {
  const { states } = runEvents([
    { hook_event_name: 'Stop' },
    { hook_event_name: 'PreToolUse', agent_id: 'f1' },
    { hook_event_name: 'PreToolUse', agent_id: 'f2' },
    { hook_event_name: 'SubagentStop', agent_id: 'f1' },
    { hook_event_name: 'SubagentStop', agent_id: 'f2' },
  ]);
  assert.deepEqual(states, ['completed', 'bg-agents', 'bg-agents', 'bg-agents', 'completed']);
});

test('deriveStatus: typing into the chat while a background agent runs is yellow', () => {
  // Hue tracks the chat, not the work: once the user starts a turn the chat is busy.
  const { states } = runEvents([
    { hook_event_name: 'Stop' },
    { hook_event_name: 'PreToolUse', agent_id: 'f1' },
    { hook_event_name: 'UserPromptSubmit' },
    { hook_event_name: 'PreToolUse', tool_name: 'Edit' },
  ]);
  assert.deepEqual(states, ['completed', 'bg-agents', 'working', 'working']);
});

test('deriveStatus: a live agent aged out stops holding the dot', () => {
  // An agent that dies without ever firing a stop (a `/fork` that replaced the
  // conversation) must not spin the dot forever.
  const { states } = runEvents([
    { hook_event_name: 'Stop', at: 1 },
    { hook_event_name: 'PreToolUse', agent_id: 'f1', at: 2 },
    { hook_event_name: 'Stop', at: 2 + ORIGIN_STALE_MS + 1 },
  ]);
  assert.deepEqual(states, ['completed', 'bg-agents', 'completed']);
});

test('deriveStatus: duplicate stops for one subagent do not drain the count twice', () => {
  // A finishing subagent can announce itself twice — SubagentStop AND a
  // mis-routed Stop, both carrying its agent_id. Counting both would settle the
  // session (and ring the chime) while another background agent still runs.
  const { states } = runEvents([
    { hook_event_name: 'PreToolUse', tool_name: 'Task' },
    { hook_event_name: 'PreToolUse', tool_name: 'Task' },
    { hook_event_name: 'Stop' }, // main done, two background agents in flight
    { hook_event_name: 'SubagentStop', agent_id: 'sub-1' },
    { hook_event_name: 'Stop', agent_id: 'sub-1' }, // duplicate — must be ignored
    { hook_event_name: 'SubagentStop', agent_id: 'sub-2' }, // real last agent
  ]);
  assert.deepEqual(states, ['working', 'working', 'bg-agents', 'bg-agents', null, 'completed']);
});

test('deriveStatus: a new turn forgets which agents already stopped', () => {
  const { states } = runEvents([
    { hook_event_name: 'PreToolUse', tool_name: 'Task' },
    { hook_event_name: 'SubagentStop', agent_id: 'sub-1' },
    { hook_event_name: 'Stop' },
    { hook_event_name: 'UserPromptSubmit' },
    { hook_event_name: 'PreToolUse', tool_name: 'Task' },
    { hook_event_name: 'Stop' },
    { hook_event_name: 'SubagentStop', agent_id: 'sub-1' }, // same id, new turn — must count
  ]);
  assert.deepEqual(states,
    ['working', 'working', 'completed', 'working', 'working', 'bg-agents', 'completed']);
});

test('deriveStatus: a nested spawn inside a subagent does not inflate the count', () => {
  const { tracking } = runEvents([
    { hook_event_name: 'PreToolUse', tool_name: 'Task' },
    { hook_event_name: 'PreToolUse', tool_name: 'Task', agent_id: 'sub-1' },
  ]);
  // One agent in flight, however it's bookkept: the nested spawn is the *same*
  // agent reporting from its own context, so it claims the open spawn slot rather
  // than adding a second.
  assert.equal(tracking.subagents + tracking.agents.length, 1);
});

test('deriveStatus: main-thread activity after Stop reopens the turn', () => {
  // Main stops with two background subagents in flight; the first finishing
  // re-invokes the main agent, so the second finishing mid-work must NOT settle
  // the session — only the main agent's next Stop does.
  const { states } = runEvents([
    { hook_event_name: 'PreToolUse', tool_name: 'Task' },
    { hook_event_name: 'PreToolUse', tool_name: 'Task' },
    { hook_event_name: 'Stop' },
    { hook_event_name: 'SubagentStop' }, // first finishes -> main re-invoked
    { hook_event_name: 'PreToolUse', tool_name: 'Read' }, // main working again
    { hook_event_name: 'SubagentStop' }, // last subagent, but main is mid-work
    { hook_event_name: 'Stop' },
  ]);
  assert.deepEqual(states,
    ['working', 'working', 'bg-agents', 'bg-agents', 'working', 'working', 'completed']);
});

test('deriveStatus: non-terminal events fall through to eventToState', () => {
  assert.equal(
    deriveStatus({ hook_event_name: 'Notification', message: 'Claude needs your permission to use Bash' }).state,
    'needs-input',
  );
  assert.equal(deriveStatus({ hook_event_name: 'SessionStart' }).state, 'idle');
  assert.equal(
    deriveStatus({ hook_event_name: 'PostToolUse', tool_input: { command: 'git push' } }).state,
    'working',
  );
});

test('deriveStatus: a confirmed interruption settles without a completion and the next turn can finish', () => {
  const { states } = runEvents([
    { hook_event_name: 'UserPromptSubmit' },
    { hook_event_name: 'TurnInterrupted' },
    { hook_event_name: 'UserPromptSubmit' },
    { hook_event_name: 'Stop' },
  ]);
  assert.deepEqual(states, ['working', 'interrupted', 'working', 'completed']);
});

test('deriveStatus: background work can finish after the foreground interruption', () => {
  const { states } = runEvents([
    { hook_event_name: 'UserPromptSubmit' },
    { hook_event_name: 'SubagentStart', agent_id: 'a' },
    { hook_event_name: 'TurnInterrupted' },
    { hook_event_name: 'SubagentStop', agent_id: 'a' },
  ]);
  assert.deepEqual(states, ['working', 'working', 'bg-agents', 'interrupted']);
});

// --- forked conversations (`/fork`): separate session ids, no agent_id ---

test('deriveStatus: a fork still working holds the session unsettled past the main Stop', () => {
  const { states } = runEvents([
    { hook_event_name: 'UserPromptSubmit' },
    { hook_event_name: 'UserPromptSubmit', origin: 'fork-1' }, // the fork starts its own turn
    { hook_event_name: 'PreToolUse', tool_name: 'Edit', origin: 'fork-1' },
    { hook_event_name: 'Stop' },                    // main agent done, fork still running
    { hook_event_name: 'Stop', origin: 'fork-1' },  // last conversation out settles it
  ]);
  // The main Stop frees the chat while the fork runs on: green, but still spinning.
  assert.deepEqual(states, ['working', 'working', 'working', 'bg-agents', 'completed']);
});

test('deriveStatus: a fork finishing first does not settle the session', () => {
  const { states } = runEvents([
    { hook_event_name: 'UserPromptSubmit' },
    { hook_event_name: 'PreToolUse', tool_name: 'Read', origin: 'fork-1' },
    { hook_event_name: 'Stop', origin: 'fork-1' },
    { hook_event_name: 'Stop' },
  ]);
  assert.deepEqual(states, ['working', 'working', 'working', 'completed']);
});

test('deriveStatus: a forks own prompt does not wipe live bookkeeping', () => {
  const { states } = runEvents([
    { hook_event_name: 'UserPromptSubmit' },
    { hook_event_name: 'PreToolUse', tool_name: 'Task' },       // main spawns a subagent
    { hook_event_name: 'UserPromptSubmit', origin: 'fork-1' },  // fork prompts itself mid-run
    { hook_event_name: 'Stop', origin: 'fork-1' },
    { hook_event_name: 'Stop' },                                // subagent still in flight
    { hook_event_name: 'SubagentStop' },
  ]);
  assert.deepEqual(states, ['working', 'working', 'working', 'working', 'bg-agents', 'completed']);
});

test('deriveStatus: a fork that replaced the conversation ages its old id out', () => {
  // `/fork` can also *replace* the conversation: the old session id simply stops
  // existing and never fires its Stop. Without the staleness sweep it would sit in
  // the in-flight set forever and the session could never go green again.
  const { states } = runEvents([
    { hook_event_name: 'UserPromptSubmit', at: 1000 },
    { hook_event_name: 'UserPromptSubmit', origin: 'fork-1', at: 2000 },
    { hook_event_name: 'Stop', origin: 'fork-1', at: 2000 + ORIGIN_STALE_MS + 1 },
  ]);
  assert.deepEqual(states, ['working', 'working', 'completed']);
});

test('deriveStatus: a tool running past the stale limit keeps the main turn open', () => {
  const later = ORIGIN_STALE_MS * 2;
  const { states } = runEvents([
    { hook_event_name: 'Stop', at: 1 },
    { hook_event_name: 'SubagentStart', agent_id: 'a1', at: 2 },
    { hook_event_name: 'UserPromptSubmit', at: 3 },
    { hook_event_name: 'PreToolUse', tool_name: 'Bash', at: 4 },
    { hook_event_name: 'SubagentStop', agent_id: 'a1', at: later },
    { hook_event_name: 'PostToolUse', tool_name: 'Bash', at: later + 1 },
    { hook_event_name: 'Stop', at: later + 2 },
  ]);
  assert.deepEqual(states, ['completed', 'bg-agents', 'working', 'working', 'working', 'working', 'completed']);
});

test('deriveStatus: the previous turn\'s Stop does not settle a new one that has gone quiet', () => {
  const { states } = runEvents([
    { hook_event_name: 'Stop', at: 1 },
    { hook_event_name: 'SubagentStart', agent_id: 'a1', at: 2 },
    { hook_event_name: 'UserPromptSubmit', at: 3 },
    { hook_event_name: 'SubagentStop', agent_id: 'a1', at: ORIGIN_STALE_MS + 10 }, // still thinking
    { hook_event_name: 'Stop', at: ORIGIN_STALE_MS + 20 },
  ]);
  assert.deepEqual(states, ['completed', 'bg-agents', 'working', 'working', 'completed']);
});

test('shouldApplyState: any non-idle state always applies', () => {
  assert.equal(shouldApplyState('working', 'completed'), true);
  assert.equal(shouldApplyState('pushed', 'idle'), true);
  assert.equal(shouldApplyState('completed', 'pushed'), true);
});

test('shouldApplyState: idle applies over no/idle current state', () => {
  assert.equal(shouldApplyState('idle', undefined), true);
  assert.equal(shouldApplyState('idle', null), true);
  assert.equal(shouldApplyState('idle', ''), true);
  assert.equal(shouldApplyState('idle', 'idle'), true);
});

test('shouldApplyState: idle does NOT downgrade a meaningful current state (resume)', () => {
  assert.equal(shouldApplyState('idle', 'completed'), false);
  assert.equal(shouldApplyState('idle', 'pushed'), false);
  assert.equal(shouldApplyState('idle', 'needs-input'), false);
  assert.equal(shouldApplyState('idle', 'working'), false);
});

test('hooksSettings: wires every tracked event to a curl POST on the given port', () => {
  const cfg = JSON.parse(hooksSettings(54321));
  const events = ['SessionStart', 'UserPromptSubmit', 'PreToolUse',
    'PostToolUse', 'Notification', 'PermissionRequest', 'Stop', 'StopFailure', 'SubagentStart', 'SubagentStop'];
  assert.deepEqual(Object.keys(cfg.hooks).sort(), [...events].sort());
  for (const e of events) {
    const cmd = cfg.hooks[e][0].hooks[0].command;
    assert.match(cmd, /^curl -s -X POST "http:\/\/127\.0\.0\.1:54321\/hook" -d @-$/);
    assert.equal(cfg.hooks[e][0].matcher, '*');
    assert.equal(cfg.hooks[e][0].hooks[0].type, 'command');
  }
});

// With "Track every tool call" off, only the tools whose payloads drive status,
// asks, the edit log, the push sniff or the Seen by AI panel (Read/MCP Post only)
// may fire tool hooks — every other tool call (Grep, Glob…) must cost no hook.
test('hooksSettings: light mode narrows only the tool hooks', () => {
  const cfg = JSON.parse(hooksSettings(54321, '', 'ide-uuid', { detailedToolHooks: false }));
  const matches = (event, tool) => new RegExp(`^(?:${cfg.hooks[event][0].matcher})$`).test(tool);
  for (const tool of ['Task', 'Agent', 'AskUserQuestion', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
    assert.ok(matches('PreToolUse', tool), `Pre ${tool}`);
    assert.ok(matches('PostToolUse', tool), `Post ${tool}`);
  }
  assert.ok(matches('PostToolUse', 'Bash'), 'Post Bash keeps the git push sniff');
  for (const tool of ['Read', 'mcp__playwright__browser_take_screenshot']) {
    assert.ok(!matches('PreToolUse', tool), `Pre ${tool}`);
    assert.ok(matches('PostToolUse', tool), `Post ${tool} carries the images the Seen by AI panel shows`);
  }
  for (const tool of ['Grep', 'Glob', 'WebFetch']) {
    assert.ok(!matches('PreToolUse', tool), `Pre ${tool}`);
    assert.ok(!matches('PostToolUse', tool), `Post ${tool}`);
  }
  assert.ok(!matches('PreToolUse', 'Bash'), 'no Bash Pre: its working-tree snapshot is the expensive half');
  for (const e of ['SessionStart', 'UserPromptSubmit', 'Notification', 'PermissionRequest', 'Stop', 'StopFailure', 'SubagentStart', 'SubagentStop']) {
    assert.equal(cfg.hooks[e][0].matcher, '*', e);
  }
});

test('hooksSettings: detailed mode (the default) hooks every tool', () => {
  const cfg = JSON.parse(hooksSettings(54321, '', 'ide-uuid', { detailedToolHooks: true }));
  assert.equal(cfg.hooks.PreToolUse[0].matcher, '*');
  assert.equal(cfg.hooks.PostToolUse[0].matcher, '*');
});

// A `/fork` makes the Claude CLI continue under a NEW session id, so the payload
// alone can no longer identify our session — the `?ide=` tag on the hook URL is
// what keeps the fork's edits, status and chat attributed to it.
test('hooksSettings: tags every hook URL with the IDE session id', () => {
  const cfg = JSON.parse(hooksSettings(54321, '', 'ide-uuid'));
  for (const e of Object.keys(cfg.hooks)) {
    assert.equal(cfg.hooks[e][0].hooks[0].command,
      'curl -s -X POST "http://127.0.0.1:54321/hook?ide=ide-uuid" -d @-');
  }
});

test('normalizeHookPayload maps a forked claude session back onto ours', () => {
  const raw = { session_id: 'forked-uuid', hook_event_name: 'PostToolUse' };
  const { payload, agentSessionId } = normalizeHookPayload(raw, 'ide-uuid');
  assert.equal(payload.session_id, 'ide-uuid');
  assert.equal(agentSessionId, 'forked-uuid');
});

test('hooksSettings: no statusLine unless a command is supplied', () => {
  assert.equal(JSON.parse(hooksSettings(54321)).statusLine, undefined);
});

test('hooksSettings: disables agent view in every spawned session', () => {
  assert.equal(JSON.parse(hooksSettings(54321)).disableAgentView, true);
  assert.equal(JSON.parse(hooksSettings(54321, 'node "/x/statusline-script.js"')).disableAgentView, true);
});

test('hooksSettings: injects the statusLine command with zero padding, a live refresh and a context report URL', () => {
  const cfg = JSON.parse(hooksSettings(54321, 'node "/x/statusline-script.js"', 'ide-7'));
  assert.deepEqual(cfg.statusLine, {
    type: 'command',
    command: 'node "/x/statusline-script.js" "http://127.0.0.1:54321/statusline?ide=ide-7"',
    padding: 0, refreshInterval: 2,
  });
});

// --- Codex integration: SubagentStart counting, id rewrite, argv command sniff ---

test('codex SubagentStart counts a spawn; its SubagentStop drains it', () => {
  const { states } = runEvents([
    { hook_event_name: 'UserPromptSubmit' },
    { hook_event_name: 'SubagentStart' },
    { hook_event_name: 'Stop' },              // main stops while the subagent runs
    { hook_event_name: 'SubagentStop' },      // last agent out settles the session
  ]);
  assert.deepEqual(states, ['working', 'working', 'bg-agents', 'completed']);
});

test('Codex main conversation stays busy across turns and a push until it stops', () => {
  const originId = hookOriginId('codex', 'codex-uuid');
  assert.equal(hookOriginId('claude', 'fork-id'), 'fork-id');
  let tracking = {};
  for (const [payload, expected] of [
    [{ hook_event_name: 'UserPromptSubmit' }, 'working'],
    [{ hook_event_name: 'Stop' }, 'completed'],
    [{ hook_event_name: 'UserPromptSubmit' }, 'working'],
    [{ hook_event_name: 'PostToolUse', tool_input: { command: ['git', 'push'] } }, 'working'],
    [{ hook_event_name: 'Stop' }, 'completed'],
  ]) {
    const result = deriveStatus(payload, tracking, { originId });
    assert.equal(result.state, expected);
    tracking = result.tracking;
  }
});

test('codex SubagentStart with an agent_id still counts (fires in either context)', () => {
  const { states } = runEvents([
    { hook_event_name: 'UserPromptSubmit' },
    { hook_event_name: 'SubagentStart', agent_id: 'sub-1' },
    { hook_event_name: 'Stop' },
    { hook_event_name: 'SubagentStop', agent_id: 'sub-1' },
  ]);
  assert.deepEqual(states, ['working', 'working', 'bg-agents', 'completed']);
});

test('normalizeHookPayload rewrites a codex session_id to ours and returns theirs', () => {
  const raw = { session_id: 'codex-uuid', hook_event_name: 'SessionStart' };
  const { payload, agentSessionId } = normalizeHookPayload(raw, 'ide-uuid');
  assert.equal(payload.session_id, 'ide-uuid');
  assert.equal(agentSessionId, 'codex-uuid');
  assert.equal(raw.session_id, 'codex-uuid'); // input untouched
});

test('normalizeHookPayload passes a claude payload through untouched', () => {
  const raw = { session_id: 'same-id', hook_event_name: 'Stop' };
  assert.deepEqual(normalizeHookPayload(raw, 'same-id'), { payload: raw, agentSessionId: '' });
  assert.deepEqual(normalizeHookPayload(raw, null), { payload: raw, agentSessionId: '' });
});

test('git push sniff also reads an argv-array command (codex tool shape)', () => {
  assert.equal(eventToState({ hook_event_name: 'PostToolUse', tool_input: { command: ['git', 'push', 'origin'] } }), 'pushed');
  assert.equal(eventToState({ hook_event_name: 'PostToolUse', tool_input: { command: ['ls'] } }), 'working');
});
