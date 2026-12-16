const { test } = require('node:test');
const assert = require('node:assert/strict');
const lib = require('../src/main/agy-lib');
const { modelFamily, canSwitchModel } = require('../src/main/agent-providers');
const { eventToState, deriveStatus, isInterruptKey, canStartInterruptCheck, shouldKeepInterruptCheck, shouldSettleInterrupt } = require('../src/main/hook-events');
const { parseTranscript, extractAgyFirstPrompt, extractAgyContextUsage, hasTranscriptInterrupt, isAgyTurnCanceled } = require('../src/main/transcript-lib');

test('agy ids form their own family and switch within it only', () => {
  assert.equal(modelFamily('agy:gemini-4-neon-high'), 'agy');
  assert.equal(lib.agyModelName('agy:gemini-4-neon-high'), 'gemini-4-neon-high');
  assert.equal(canSwitchModel('agy:a', 'agy:b'), true);
  assert.equal(canSwitchModel('agy:a', 'opus'), false);
  assert.equal(canSwitchModel('opus', 'agy:a'), false);
});

test('effort is joined onto the base model, clamped to what the model offers', () => {
  const join = lib.agyModelWithEffort;
  assert.equal(join('agy:gemini-4-neon', 'high'), 'gemini-4-neon-high');
  assert.equal(join('agy:gemini-4-neon', 'xhigh'), 'gemini-4-neon-xhigh');
  assert.equal(join('agy:gemini-4-carbon', 'xhigh'), 'gemini-4-carbon-high');
  assert.equal(join('agy:claude-opus-5-5', 'low'), 'claude-opus-5-5-low');
  assert.equal(join('agy:gemini-4-neon', ''), 'gemini-4-neon-medium');
  assert.equal(join('agy:gemini-pro-orchestrator', 'high'), 'gemini-pro-orchestrator');
  assert.equal(join('agy:gemini-4-neon-low', 'xhigh'), 'gemini-4-neon-low');
});

test('spawn args carry model, resume id and the permission bypass', () => {
  assert.deepEqual(lib.agySpawnArgs({ model: 'agy:m', effort: 'high' }), ['--model', 'm', '--dangerously-skip-permissions']);
  assert.deepEqual(lib.agySpawnArgs({ resume: true, agentSessionId: 'c1', model: 'agy:m' }),
    ['--conversation', 'c1', '--model', 'm', '--dangerously-skip-permissions']);
  assert.deepEqual(lib.agySpawnArgs({ resume: true, agentSessionId: '', model: 'agy:m' }).slice(0, 1), ['--model']);
});

test('hook command reads port and session id from the environment per platform', () => {
  assert.match(lib.agyHookCommand('win32'), /^curl\.exe .*%IDE_HOOK_PORT%.*ide=%IDE_SESSION_ID%/);
  assert.match(lib.agyHookCommand('linux'), /\$IDE_HOOK_PORT.*ide=\$IDE_SESSION_ID/);
});

test('mergeAgyHooks keeps user hooks, is idempotent, and refuses broken JSON', () => {
  const fresh = lib.mergeAgyHooks('', 'win32');
  const parsed = JSON.parse(fresh);
  assert.deepEqual(Object.keys(parsed['ide-session-tracker']).sort(),
    ['PostToolUse', 'PreInvocation', 'PreToolUse', 'SessionStart', 'Stop']);
  assert.equal(lib.mergeAgyHooks(fresh, 'win32'), null);
  const withUser = lib.mergeAgyHooks('{"mine":{"Stop":[{"command":"x"}]}}', 'win32');
  assert.deepEqual(JSON.parse(withUser).mine, { Stop: [{ command: 'x' }] });
  assert.equal(lib.mergeAgyHooks('{not json', 'win32'), null);
  assert.equal(lib.mergeAgyHooks('[]', 'win32'), null);
});

test('withExcludeLine appends once', () => {
  const once = lib.withExcludeLine('node_modules');
  assert.equal(once, 'node_modules\n/.agents/hooks.json\n');
  assert.equal(lib.withExcludeLine(once), null);
  assert.equal(lib.withExcludeLine(''), '/.agents/hooks.json\n');
});

const base = { conversationId: 'c1', transcriptPath: 'T', cwd: 'C' };

test('payloads are reshaped into Claude-shaped ones', () => {
  const pre = lib.normalizeAgyPayload({ ...base, hookEventName: 'PreToolUse', toolCall: { name: 'run_command', args: { CommandLine: 'git push' } } });
  assert.equal(pre.session_id, 'c1');
  assert.equal(pre.tool_name, 'Bash');
  assert.equal(pre.tool_input.command, 'git push');
  assert.equal(eventToState({ ...pre, hook_event_name: 'PostToolUse' }), 'pushed');
  assert.equal(lib.normalizeAgyPayload({ ...base, hookEventName: 'PreToolUse', toolCall: { name: 'view_file', args: {} } }).tool_name, 'view_file');
  assert.equal(lib.normalizeAgyPayload({ ...base, hookEventName: 'Stop', fullyIdle: false }), null);
  assert.equal(lib.normalizeAgyPayload({ ...base, hookEventName: 'Stop', fullyIdle: true }).hook_event_name, 'Stop');
  assert.equal(lib.normalizeAgyPayload({ ...base, hookEventName: 'PostInvocation' }), null);
  const already = { session_id: 's', hook_event_name: 'Stop' };
  assert.equal(lib.normalizeAgyPayload(already), already);
});

test('PreInvocation marks the session working and a Stop settles it', () => {
  const start = lib.normalizeAgyPayload({ ...base, hookEventName: 'PreInvocation' });
  const a = deriveStatus(start, {}, { originId: '' });
  assert.equal(a.state, 'working');
  const b = deriveStatus(lib.normalizeAgyPayload({ ...base, hookEventName: 'Stop', fullyIdle: true }), a.tracking, { originId: '' });
  assert.equal(b.state, 'completed');
});

test('agy transcript steps become chat messages with paired tool results', () => {
  const lines = [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: 't', content: '<USER_REQUEST>\nrun echo hi\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: 't', thinking: 'hmm', tool_calls: [{ name: 'exit_plan_mode', args: {} }] },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', created_at: 't', content: 'Plan mode is off.' },
    { step_index: 3, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: 't', content: 'noise' },
    { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: 't', tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo hi' } }] },
    { step_index: 5, source: 'MODEL', type: 'GENERIC', created_at: 't', content: 'Created At: a\nCompleted At: b\nCommand exited with code 0.\n\nCommand output:\nhi\r\n' },
    { step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: 't', content: 'Done.' },
  ];
  const msgs = parseTranscript(lines.map((l) => JSON.stringify(l)).join('\n'));
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'assistant', 'assistant']);
  assert.equal(msgs[0].blocks[0].text, 'run echo hi');
  assert.equal(msgs[1].blocks.length, 1); // thinking only; the plan-mode call is hidden
  const tool = msgs[2].blocks[0];
  assert.equal(tool.title, 'echo hi');
  assert.equal(tool.status, 'ok');
  assert.equal(tool.output, 'hi');
  assert.equal(msgs[3].blocks[0].text, 'Done.');
});

test('a failing command settles as an error, but non-command output mentioning an exit code stays ok', () => {
  const lines = [
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'false' } }] },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', content: 'Command exited with code 1.\n\nCommand output:\nboom' },
    { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: 'notes.txt' } }] },
    { step_index: 4, source: 'MODEL', type: 'GENERIC', content: 'Line 1: Command exited with code 1.' },
  ];
  const msgs = parseTranscript(lines.map((l) => JSON.stringify(l)).join('\n'));
  assert.equal(msgs[0].blocks[0].status, 'error');
  assert.equal(msgs[1].blocks[0].status, 'ok');
});

test('normalizeAgyPayload tolerates non-object toolCall.args without spreading strings', () => {
  const pre = lib.normalizeAgyPayload({ ...base, hookEventName: 'PreToolUse', toolCall: { name: 'run_command', args: 'bad' } });
  assert.deepEqual(pre.tool_input, { command: '' });
});

test('read_file normalizes to Read with file_path and forwards result as tool_response', () => {
  const post = lib.normalizeAgyPayload({
    ...base,
    hookEventName: 'PostToolUse',
    toolCall: { name: 'read_file', args: { Path: '/repo/shot.png' } },
    result: 'Showing binary file of type image/png',
  });
  assert.equal(post.tool_name, 'Read');
  assert.equal(post.tool_input.file_path, '/repo/shot.png');
  assert.equal(post.tool_response, 'Showing binary file of type image/png');
});

test('agySlashCommand stashes any draft with Ctrl+E/Ctrl+U, runs the command, and yanks it back with Ctrl+Y', () => {
  assert.equal(lib.agySlashCommand('/effort high'), '\x05\x15/effort high\r\x19');
  assert.equal(lib.agySlashCommand('/model gemini-4-hydrogen-high'), '\x05\x15/model gemini-4-hydrogen-high\r\x19');
});

test('extractAgyFirstPrompt reads the first USER_INPUT prompt and ignores noise/empty lines', () => {
  const lines = [
    '{not json',
    JSON.stringify({ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'boot' }),
    JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n  explain this repo  \n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>' }),
    JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\nsecond prompt\n</USER_REQUEST>' }),
  ].join('\n');
  assert.equal(extractAgyFirstPrompt(lines), 'explain this repo');
  assert.equal(extractAgyFirstPrompt(''), '');
  assert.equal(extractAgyFirstPrompt(JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', content: 'hi' })), '');
});

test('agyContextWindow returns the model context window size or null when unknown', () => {
  assert.equal(lib.agyContextWindow('agy:gemini-4-hydrogen-medium'), 1_000_000);
  assert.equal(lib.agyContextWindow('gemini-pro-orchestrator-neon'), 1_000_000);
  assert.equal(lib.agyContextWindow('agy:claude-opus-5-5-high'), 200_000);
  assert.equal(lib.agyContextWindow('unknown-model'), null);
  assert.equal(lib.agyContextWindow(''), null);
});

test('extractAgyContextUsage reads the latest PLANNER_RESPONSE token counts', () => {
  const lines = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hi' }),
    JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-medium', input_tokens: 9997, cache_read_tokens: 0, output_tokens: 263 }),
    JSON.stringify({ step_index: 2, type: 'GENERIC', content: 'ok' }),
    '{broken json',
    JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-medium', input_tokens: 3688, cache_read_tokens: 7780, output_tokens: 203 }),
    JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', content: 'no tokens yet' }),
  ].join('\n');
  assert.deepEqual(extractAgyContextUsage(lines, 'agy:gemini-4-neon'), {
    usedTokens: 3688 + 7780,
    model: 'gemini-4-hydrogen-medium',
  });
  assert.deepEqual(extractAgyContextUsage(JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 500 }), 'agy:gemini-4-neon'), {
    usedTokens: 500,
    model: 'agy:gemini-4-neon',
  });
  assert.equal(extractAgyContextUsage('', 'agy:gemini-4-neon'), null);
  assert.equal(extractAgyContextUsage(JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hi' })), null);
});

test('hasTranscriptInterrupt and isAgyTurnCanceled detect agy CANCELED steps', () => {
  const since = Date.parse('2026-12-16T10:00:00Z');
  const canceledEntry = JSON.stringify({
    step_index: 5,
    type: 'PLANNER_RESPONSE',
    status: 'CANCELED',
    created_at: '2026-12-16T09:59:50Z',
    content: '',
  });
  const quoted = JSON.stringify({
    step_index: 4,
    type: 'GENERIC',
    status: 'DONE',
    created_at: '2026-12-16T10:00:01Z',
    content: 'status: "CANCELED" in tool output',
  });
  assert.equal(hasTranscriptInterrupt(`${quoted}\n`, 'agy', since), false);
  assert.equal(hasTranscriptInterrupt(`${canceledEntry}\n`, 'agy', since), true);

  const turnCanceled = [
    JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'hi' }),
    canceledEntry,
  ].join('\n');
  assert.equal(isAgyTurnCanceled(turnCanceled), true);

  const nextTurnDone = [
    turnCanceled,
    JSON.stringify({ step_index: 6, type: 'USER_INPUT', content: 'continue' }),
    JSON.stringify({ step_index: 7, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'ok' }),
  ].join('\n');
  assert.equal(isAgyTurnCanceled(nextTurnDone), false);
});

test('PreInvocation clears a prior TurnInterrupted state so the next Stop settles as completed', () => {
  let tracking = {};
  ({ tracking } = deriveStatus({ session_id: 's1', hook_event_name: 'PreInvocation' }, tracking));
  const interrupted = deriveStatus({ session_id: 's1', hook_event_name: 'TurnInterrupted' }, tracking);
  assert.equal(interrupted.state, 'interrupted');
  const resumed = deriveStatus({ session_id: 's1', hook_event_name: 'PreInvocation' }, interrupted.tracking);
  assert.equal(resumed.state, 'working');
  const done = deriveStatus({ session_id: 's1', hook_event_name: 'Stop' }, resumed.tracking);
  assert.equal(done.state, 'completed');
});

test('agy Esc/Ctrl+C interrupt check starts without a transcript target and settles working -> interrupted', () => {
  assert.equal(isInterruptKey('\x1b'), true);
  assert.equal(isInterruptKey('\x03'), true);
  assert.equal(isInterruptKey('\x1b[A'), false);

  assert.equal(canStartInterruptCheck('agy', 'working', false, true), true);
  assert.equal(canStartInterruptCheck('claude', 'working', false, true), false);
  assert.equal(canStartInterruptCheck('agy', 'idle', false, true), false);

  assert.equal(shouldKeepInterruptCheck('agy', 'completed'), true);
  assert.equal(shouldKeepInterruptCheck('codex', 'completed'), true);
  assert.equal(shouldKeepInterruptCheck('claude', 'completed'), false);

  assert.equal(shouldSettleInterrupt('agy', 'working'), true);
  assert.equal(shouldSettleInterrupt('agy', 'completed'), false);
  assert.equal(shouldSettleInterrupt('claude', 'working'), false);
});
