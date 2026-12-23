const { test } = require('node:test');
const assert = require('node:assert');
const { isBulkVcsCommand, tracksFs, editedFilePath, serialFsPlan, parseStatusZ } = require('../src/main/fs-track');

test('bulk working-tree movers are detected', () => {
  for (const c of [
    'git pull',
    'git pull --ff-only',
    'git merge origin/main',
    'git rebase main',
    'git reset --hard HEAD~1',
    'git stash pop',
    'git cherry-pick abc123',
    'git revert HEAD',
    'git clone https://example.com/x.git',
    'git switch feature',
    'git checkout main',
    'git checkout -b new-feature',
    'git -C /repo pull',
    'git fetch && git merge origin/main', // compound: the merge half counts
  ]) {
    assert.equal(isBulkVcsCommand(c), true, c);
  }
});

test('path-level git edits and unrelated commands are NOT bulk movers', () => {
  for (const c of [
    'git mv old.txt new.txt',
    'git rm file.txt',
    'git add -A',
    'git commit -m "x"',
    'git status',
    'git diff',
    'git checkout -- src/file.js', // pathspec restore, a real working-tree edit
    'git checkout HEAD -- src/file.js',
    'npm install',
    'python build.py',
    'echo "git pull is in a string but not run"'.replace('git pull', 'gitpull'),
    '',
    null,
    undefined,
  ]) {
    assert.equal(isBulkVcsCommand(c), false, String(c));
  }
});

test('fs-touching tools are tracked by the working-tree diff', () => {
  for (const p of [
    { tool_name: 'Bash', tool_input: { command: 'npm run build' } },
    { tool_name: 'Bash', tool_input: { command: 'git mv a.txt b.txt' } },
    { tool_name: 'mcp__server__generate_image', tool_input: {} }, // unknown/MCP tools assumed fs-touching
    { tool_name: 'SomeFutureTool' },
  ]) {
    assert.equal(tracksFs(p), true, p.tool_name);
  }
});

test('text-edit, read-only, subagent-spawning, and bulk-VCS tools are NOT fs-tracked', () => {
  for (const p of [
    { tool_name: 'Write', tool_input: { file_path: 'x' } }, // replayed as text ops
    { tool_name: 'Edit', tool_input: { file_path: 'x' } },
    { tool_name: 'NotebookEdit', tool_input: { notebook_path: 'x.ipynb' } },
    { tool_name: 'Read' },
    { tool_name: 'Grep' },
    // Both subagent-spawner names: the subagent's own hooks (same session_id)
    // track its file work, so the wrapping call must not pin the counter.
    { tool_name: 'Task', tool_input: { prompt: 'do stuff' } },
    { tool_name: 'Agent', tool_input: { prompt: 'do stuff' } },
    { tool_name: 'Bash', tool_input: { command: 'git pull' } }, // bulk git state move
    {}, // no tool_name at all
  ]) {
    assert.equal(tracksFs(p), false, p.tool_name || '(none)');
  }
});

test('serialFsPlan: snapshot before each tracked tool, diff at its Post', () => {
  const pre = { hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch' } };
  const post = { hook_event_name: 'PostToolUse', tool_name: 'apply_patch', tool_input: {} };
  assert.equal(serialFsPlan(pre, false), 'snapshot');
  assert.equal(serialFsPlan(post, true), 'diff');
});

test('serialFsPlan: an orphaned baseline (Post skipped on tool error) is flushed by the next Pre or by Stop', () => {
  const pre = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'mv a b' } };
  assert.equal(serialFsPlan(pre, true), 'diff-and-snapshot');
  assert.equal(serialFsPlan({ hook_event_name: 'Stop' }, true), 'diff');
  assert.equal(serialFsPlan({ hook_event_name: 'StopFailure' }, true), 'diff');
});

test('serialFsPlan: no-ops without a baseline or for untracked tools', () => {
  assert.equal(serialFsPlan({ hook_event_name: 'PostToolUse', tool_name: 'Bash' }, false), null);
  assert.equal(serialFsPlan({ hook_event_name: 'Stop' }, false), null);
  assert.equal(serialFsPlan({ hook_event_name: 'PreToolUse', tool_name: 'Read' }, false), null);
  assert.equal(serialFsPlan({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git pull' } }, true), null);
  assert.equal(serialFsPlan({ hook_event_name: 'UserPromptSubmit' }, true), null);
});

test('turnFsPlan: baseline at the prompt, diff at each turn end', () => {
  const { turnFsPlan } = require('../src/main/fs-track');
  // The prompt only re-baselines: changes made while the session sat idle are the
  // user's, not the session's.
  assert.equal(turnFsPlan({ hook_event_name: 'UserPromptSubmit' }, true), 'snapshot');
  // Both stop events flush AND re-baseline, so an out-of-band write landing just
  // after the hook is still caught at the next turn end.
  assert.equal(turnFsPlan({ hook_event_name: 'Stop' }, true), 'diff-and-snapshot');
  assert.equal(turnFsPlan({ hook_event_name: 'SubagentStop' }, true), 'diff-and-snapshot');
  assert.equal(turnFsPlan({ hook_event_name: 'Stop' }, false), 'snapshot');
});

test('turnFsPlan: no turn baseline for a subagent prompt or an ordinary tool call', () => {
  const { turnFsPlan } = require('../src/main/fs-track');
  // A subagent's prompt arrives mid-turn — wiping the main thread's baseline
  // there would drop everything the turn had written so far.
  assert.equal(turnFsPlan({ hook_event_name: 'UserPromptSubmit', agent_id: 'a1' }, true), null);
  assert.equal(turnFsPlan({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'mv a b' } }, true), null);
  assert.equal(turnFsPlan({ hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: {} }, true), null);
});

test('turnFsPlan: a bulk-VCS command re-baselines so a mid-turn `git pull` is not attributed', () => {
  const { turnFsPlan } = require('../src/main/fs-track');
  assert.equal(turnFsPlan({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'git pull' } }, true), 'snapshot');
  assert.equal(turnFsPlan({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' } }, true), null);
});

test('editedFilePath reads file_path and NotebookEdit notebook_path', () => {
  assert.equal(editedFilePath({ file_path: '/repo/a.js' }), '/repo/a.js');
  assert.equal(editedFilePath({ notebook_path: '/repo/n.ipynb' }), '/repo/n.ipynb');
  assert.equal(editedFilePath({}), null);
  assert.equal(editedFilePath(undefined), null);
});

test('newlyStagedPaths finds only paths a tool call newly staged', () => {
  const { newlyStagedPaths } = require('../src/main/fs-track');
  const m = (o) => new Map(Object.entries(o));
  // git rm: unstaged file becomes a staged delete → unstage it
  assert.deepEqual(newlyStagedPaths(m({ 'a.txt': ' M' }), m({ 'a.txt': 'D ' })), ['a.txt']);
  // git mv: staged delete + staged add pair → both unstaged
  assert.deepEqual(
    newlyStagedPaths(m({ 'old.txt': ' M' }), m({ 'old.txt': 'D ', 'new.txt': 'A ' })).sort(),
    ['new.txt', 'old.txt']);
  // git add of an untracked file
  assert.deepEqual(newlyStagedPaths(m({ 'n.txt': '??' }), m({ 'n.txt': 'A ' })), ['n.txt']);
  // already staged before the tool ran (user's own staging) → untouched
  assert.deepEqual(newlyStagedPaths(m({ 'u.txt': 'M ' }), m({ 'u.txt': 'MM' })), []);
  // plain unstaged edits and untracked files → untouched
  assert.deepEqual(newlyStagedPaths(m({}), m({ 'w.txt': ' M', 'x.txt': '??' })), []);
  // merge conflicts are never unstaged
  assert.deepEqual(newlyStagedPaths(m({}), m({ 'c.txt': 'UU', 'd.txt': 'AA' })), []);
});

test('statusCode reads the porcelain code out of a stamped snapshot entry', () => {
  const { statusCode } = require('../src/main/fs-track');
  assert.equal(statusCode(' M:120:1699999999999'), ' M');
  assert.equal(statusCode('??:0:1'), '??');
  assert.equal(statusCode('D :-'), 'D ');
  assert.equal(statusCode(' M'), ' M'); // a bare code still reads back
  assert.equal(statusCode(undefined), '');
});

test('newlyStagedPaths works on stamped snapshot entries', () => {
  const { newlyStagedPaths } = require('../src/main/fs-track');
  const m = (o) => new Map(Object.entries(o));
  assert.deepEqual(newlyStagedPaths(m({ 'a.txt': ' M:10:1' }), m({ 'a.txt': 'D :-' })), ['a.txt']);
  assert.deepEqual(newlyStagedPaths(m({ 'u.txt': 'M :10:1' }), m({ 'u.txt': 'MM:11:2' })), []);
  // the stamp alone (same code, new content) is not a staging change
  assert.deepEqual(newlyStagedPaths(m({ 'w.txt': ' M:10:1' }), m({ 'w.txt': ' M:99:2' })), []);
  // a conflict entry stays untouched even when its content moves
  assert.deepEqual(newlyStagedPaths(m({ 'c.txt': 'UU:1:1' }), m({ 'c.txt': 'UU:2:2' })), []);
});

test('isInsideRepo keeps repo paths and rejects the scratchpad', () => {
  const { isInsideRepo } = require('../src/main/fs-track');
  assert.equal(isInsideRepo('/projects/app', '/projects/app/src/a.js'), true);
  assert.equal(isInsideRepo('/projects/app', '/projects/app/a.js'), true);
  // the agent's own scratchpad, and a sibling project, are not this repo's work
  assert.equal(isInsideRepo('/projects/app', '/tmp/claude/sess/scratchpad/notes.md'), false);
  assert.equal(isInsideRepo('/projects/app', '/projects/other/a.js'), false);
  // a path that IS the repo root is not a file in it
  assert.equal(isInsideRepo('/projects/app', '/projects/app'), false);
  assert.equal(isInsideRepo('', '/projects/app/a.js'), false);
  assert.equal(isInsideRepo('/projects/app', ''), false);
});

test('pendingEditChange counts a text edit from its Pre to its Post', () => {
  const { pendingEditChange } = require('../src/main/fs-track');
  const edit = (ev) => ({ hook_event_name: ev, tool_name: 'Edit', tool_input: { file_path: '/r/a.js' } });
  assert.deepStrictEqual(pendingEditChange(edit('PreToolUse')), { file: '/r/a.js', delta: 1 });
  assert.deepStrictEqual(pendingEditChange(edit('PostToolUse')), { file: '/r/a.js', delta: -1 });
  assert.deepStrictEqual(
    pendingEditChange({ hook_event_name: 'PreToolUse', tool_name: 'NotebookEdit', tool_input: { notebook_path: '/r/n.ipynb' } }),
    { file: '/r/n.ipynb', delta: 1 });
  // Not a text edit, or no file named: nothing in flight to track.
  assert.strictEqual(pendingEditChange({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } }), null);
  assert.strictEqual(pendingEditChange({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: {} }), null);
  assert.strictEqual(pendingEditChange({ hook_event_name: 'Stop' }), null);
});

test('changedPaths lists entries that differ between two snapshots', () => {
  const { changedPaths } = require('../src/main/fs-track');
  const before = new Map([['same.js', ' M:1'], ['edited.js', ' M:1'], ['gone.js', '??:1']]);
  const after = new Map([['same.js', ' M:1'], ['edited.js', ' M:2'], ['new.js', '??:3']]);
  assert.deepStrictEqual([...changedPaths(before, after)].sort(), ['edited.js', 'gone.js', 'new.js']);
});

const { bulkDirs, isUnderBulkDir, isUnderIgnored } = require('../src/main/fs-track');

test('bulkDirs: a top-level folder past the limit is generated output', () => {
  const paths = [];
  for (let i = 0; i < 5; i++) paths.push(`Library/Artifacts/${i}`);
  paths.push('Assets/Player.cs', 'Assets/Enemy.cs', 'README.md');
  const dirs = bulkDirs(paths, 3);
  assert.deepStrictEqual([...dirs], ['Library/']);
  assert.ok(isUnderBulkDir('Library/Artifacts/0', dirs));
  assert.ok(!isUnderBulkDir('Assets/Player.cs', dirs), 'other folders in the same window are kept');
  assert.ok(!isUnderBulkDir('README.md', dirs));
});

test('bulkDirs: files at the repo root never group', () => {
  const paths = Array.from({ length: 10 }, (_, i) => `file${i}.txt`);
  assert.strictEqual(bulkDirs(paths, 3).size, 0);
});

test('bulkDirs: exactly the limit is still the agent\'s work', () => {
  const paths = Array.from({ length: 3 }, (_, i) => `src/f${i}.js`);
  assert.strictEqual(bulkDirs(paths, 3).size, 0);
});

test('isUnderIgnored: matches ignored files and anything inside ignored folders', () => {
  const ignored = new Set(['Library/', 'Temp/', 'Assets/Plugins/cache/', 'debug.log']);
  assert.ok(isUnderIgnored('Library/ArtifactDB', ignored));
  assert.ok(isUnderIgnored('Assets/Plugins/cache/a/b.bin', ignored));
  assert.ok(isUnderIgnored('debug.log', ignored));
  assert.ok(!isUnderIgnored('Assets/Player.cs', ignored));
  assert.ok(!isUnderIgnored('LibraryNotes.md', ignored), 'a name prefix is not a folder');
  assert.ok(!isUnderIgnored('Assets/Plugins/cached.txt', ignored));
});

const { otherClaim, existingFileAction } = require('../src/main/fs-track');

test('otherClaim: path-level and in-flight claims always block', () => {
  const claims = { fileOps: new Set(['/r/a']), pending: new Set(['/r/b']), editStamps: new Map() };
  assert.strictEqual(otherClaim('/r/a', claims, 10), 'blocked');
  assert.strictEqual(otherClaim('/r/b', claims, 10), 'blocked');
  assert.strictEqual(otherClaim('/r/c', claims, 10), 'none');
});

test('otherClaim: a text-edit claim blocks only when edited inside the window', () => {
  const claims = { fileOps: new Set(), pending: new Set(), editStamps: new Map([['/r/a', 5], ['/r/b', 12], ['/r/c', 0]]) };
  assert.strictEqual(otherClaim('/r/a', claims, 10), 'idle-edits'); // edited before the window opened
  assert.strictEqual(otherClaim('/r/b', claims, 10), 'blocked');    // edited while it was open
  assert.strictEqual(otherClaim('/r/c', claims, 10), 'idle-edits'); // restored session, no stamp
});

test('existingFileAction: a shell edit to a file another session edited earlier keeps its hunk', () => {
  const op = { t: 'edit', old: 'a', new: 'b', all: false };
  assert.strictEqual(existingFileAction(op, false, 'idle-edits'), 'op');
  assert.strictEqual(existingFileAction(op, true, 'none'), 'op');
  assert.strictEqual(existingFileAction(op, false, 'blocked'), 'skip');
});

test('existingFileAction: no hunk never sweeps in another session and never drops own change', () => {
  assert.strictEqual(existingFileAction(null, false, 'idle-edits'), 'skip');
  assert.strictEqual(existingFileAction(null, false, 'none'), 'fileop');
  // The session already holds ops: an un-derivable change must force the
  // whole-file fallback instead of vanishing behind the older ops' clean replay.
  assert.strictEqual(existingFileAction(null, true, 'none'), 'opaque');
});

test('git state moves run through the PowerShell tool are not the session\'s work', () => {
  const { turnFsPlan } = require('../src/main/fs-track');
  const pull = { hook_event_name: 'PostToolUse', tool_name: 'PowerShell', tool_input: { command: 'git pull; npm test' } };
  assert.equal(tracksFs(pull), false);
  assert.equal(turnFsPlan(pull, true), 'snapshot');
  assert.equal(tracksFs({ tool_name: 'PowerShell', tool_input: { command: 'python build.py' } }), true);
});

test('parseStatusZ: paths come back verbatim, spaces and arrows included', () => {
  assert.deepEqual(parseStatusZ(' M b c.txt\0?? new -> file.txt\0'), [
    { xy: ' M', rel: 'b c.txt' },
    { xy: '??', rel: 'new -> file.txt' },
  ]);
  assert.deepEqual(parseStatusZ(''), []);
});
