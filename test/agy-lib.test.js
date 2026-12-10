const { test } = require('node:test');
const assert = require('node:assert/strict');
const lib = require('../src/main/agy-lib');
const { modelFamily, canSwitchModel } = require('../src/main/agent-providers');
const { eventToState, deriveStatus } = require('../src/main/hook-events');
const { parseTranscript, extractAgyFirstPrompt } = require('../src/main/transcript-lib');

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
