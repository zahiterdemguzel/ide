const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const bridge = require('./remote-bridge');
const { execFile } = require('child_process');
const { getRepoPath } = require('./repo');
const { runCommitModel } = require('./commit-model');
const { reconcileSmartCommitPlan, parseBlamePorcelain, ignorePattern, appendIgnoreLine, parsePorcelain, parsePorcelainV2, parseLog, markPushed, markIncoming, filterCommits, pageCommits, parseStashList, pullNeedsMerge, pullBlockedByLocalChanges, isIndexLockError, autoResolveStrategy, pushNeedsMerge, mergeHitConflicts, parseBranches, orderBranchesByUsage, firstUrl } = require('./git-parse');
const { commitMessagePrompt, cleanCommitMessage } = require('./commit-msg');
const { validateRepoName, ghCreateArgs } = require('./repo-create');
const { createLimiter } = require('./concurrency');

// --- git (plain porcelain, no dep) ---
// opts.env overrides env (e.g. GIT_INDEX_FILE for a throwaway index); opts.input
// is written to stdin (e.g. blob content for hash-object); opts.cwd runs in a
// repo other than the open one. 64M buffer for files.
//
// core.quotePath=false: emit non-ASCII paths verbatim instead of C-quoting them
// (e.g. "\303\251.txt"), so the porcelain paths we parse round-trip back to add/diff.
// GIT_TERMINAL_PROMPT=0: a remote that wants credentials with no helper would
// otherwise block forever on a prompt we can't answer (no tty) — fail fast instead.
// timeout: backstop so a stuck network op (push/pull/fetch) can't wedge the UI.
// One global cap on concurrent git subprocesses. Every subsystem's git calls
// funnel through here: with tens of working sessions each spawning status /
// check-ignore / diff bursts, an unbounded fan-out contends on the same repo
// (and .git/index.lock) and starves the whole main process — session creation
// and file search included. Each call is a leaf (no git() awaits another git()
// while holding its slot), so the limiter cannot deadlock.
const limitGit = createLimiter(4);
function git(args, opts = {}) {
  return limitGit(() => gitExec(args, opts));
}

// One global mutex over everything that REWRITES history or the index: the two
// per-session buttons (commit / revert) and the git pane's commit / amend / undo.
// They are not independent — each reads HEAD (or the index), works for seconds
// (a Haiku message call, a pile of git spawns), then writes HEAD back. Run two at
// once and the second one's `update-ref HEAD` overwrites the first one's commit
// with a commit built on the OLD head: the first session's commit is dropped from
// history and its files reappear as changed. Serializing makes a burst of clicks
// across different sessions queue up, each one building on the previous result.
// git() calls inside a holder queue on limitGit (a separate limiter) and never
// take this lock, so the two cannot deadlock.
const limitRepoWrite = createLimiter(1);
function repoWrite(fn) { return limitRepoWrite(fn); }

function gitExec(args, opts = {}) {
  return new Promise((resolve) => {
    // Defaults to the open folder; `opts.cwd` targets another repo — a session
    // tracks changes in the repo it was created in, which is not necessarily the
    // one currently open (sessions keep running after the user opens another
    // folder), so its snapshots must not silently scan the wrong tree.
    const cwd = opts.cwd || getRepoPath();
    // No folder open yet: never let execFile default to the app's own cwd.
    if (!cwd) return resolve({ ok: false, stdout: '', stderr: 'no folder open' });
    const env = { ...(opts.env || process.env), GIT_TERMINAL_PROMPT: '0' };
    // `status` rewrites the index just to cache stat data; polled, that would take
    // index.lock away from a commit an agent or terminal is running.
    if (args[0] === 'status') env.GIT_OPTIONAL_LOCKS = '0';
    const child = execFile('git', ['-c', 'core.quotePath=false', ...args],
      { cwd, env, maxBuffer: 64 * 1024 * 1024, timeout: opts.timeout || 120000 },
      // git often reports failures on stdout (e.g. "nothing to commit"), so fall
      // back to stdout before err.message — otherwise the UI shows a bare "Command failed".
      (err, stdout, stderr) => resolve({ ok: !err, stdout: stdout || '', stderr: stderr || (err && (stdout.trim() || err.message)) || '' }));
    if (opts.input != null) child.stdin.end(opts.input);
  });
}

// --untracked-files=all: list each untracked file individually instead of
// collapsing a wholly-untracked folder into one "assets/" entry (which the pane
// can't open or stage per-file).
// --ignore-submodules=all: submodules are never the parent repo's work. A dirty
// or moved submodule shows up as a plain " M sub" row the pane can neither diff
// meaningfully nor clear, and it reappears after every refresh; the fix always
// lives in the submodule's own repo, not here. So drop submodule rows entirely.
const STATUS_ARGS = ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=all'];
const STATUS_V2_ARGS = ['status', '--porcelain=v2', '--branch', '--untracked-files=all', '--ignore-submodules=all'];

async function gitStatus() {
  // The pane polls this every few seconds, so `--porcelain=v2 --branch` folds
  // branch, ahead/behind, and HEAD oid into a single git spawn.
  const r = await git(STATUS_V2_ARGS);
  if (!r.ok) return { ok: false, error: r.stderr, staged: [], unstaged: [], conflicts: [] };
  const { staged, unstaged, conflicts, branch, ahead, behind, head } = parsePorcelainV2(r.stdout);
  return { ok: true, staged, unstaged, conflicts, repo: getRepoPath(), ahead, behind, branch, head };
}

// The commit HEAD points at, or '' in a repo with no commits yet.
async function headSha() {
  const r = await git(['rev-parse', '-q', '--verify', 'HEAD']);
  return r.ok ? r.stdout.trim() : '';
}

// The checked-out branch's short name, or 'HEAD' when detached (no branch).
// Empty string when not in a repo / no commits yet.
async function currentBranch() {
  const r = await git(['rev-parse', '--abbrev-ref', 'HEAD']);
  return r.ok ? r.stdout.trim() : '';
}

// Is the open folder inside a git work tree? Drives the git pane's two modes:
// the normal stage/commit view vs. the "create repository" panel shown for a
// plain (non-git) folder. `--is-inside-work-tree` prints "true" when it is.
async function isRepo() {
  const r = await git(['rev-parse', '--is-inside-work-tree']);
  return r.ok && r.stdout.trim() === 'true';
}
bridge.handle('git-is-repo', () => isRepo());

bridge.handle('git-status', () => gitStatus());

// Run the GitHub CLI in the open folder. Mirrors git(): never rejects, returns
// { ok, stdout, stderr }. A missing `gh` (ENOENT) is reported as a clear,
// actionable message rather than a bare spawn error.
function gh(args) {
  return new Promise((resolve) => {
    if (!getRepoPath()) return resolve({ ok: false, stdout: '', stderr: 'no folder open' });
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    execFile('gh', args, { cwd: getRepoPath(), env, maxBuffer: 16 * 1024 * 1024, timeout: 120000 },
      (err, stdout, stderr) => {
        const enoent = err && err.code === 'ENOENT';
        resolve({
          ok: !err,
          stdout: stdout || '',
          stderr: enoent
            ? 'GitHub CLI (gh) is not installed or not on PATH. Install it from https://cli.github.com and run `gh auth login`.'
            : (stderr || (err && (stdout.trim() || err.message)) || ''),
        });
      });
  });
}

// Turn a plain folder into a git repo, make the initial commit, then create the
// GitHub repository and push — the whole flow behind the create-repo panel's one
// button. Default branch is `main` (set via symbolic-ref so it's honoured on git
// versions predating `init -b`). Returns { ok, step, error } so the renderer can
// say which stage failed.
async function createRepo({ name, description, isPrivate } = {}) {
  const valid = validateRepoName(name);
  if (!valid.ok) return { ok: false, step: 'name', error: valid.error };

  if (!(await isRepo())) {
    const init = await git(['init']);
    if (!init.ok) return { ok: false, step: 'init', error: init.stderr || 'git init failed' };
    await git(['symbolic-ref', 'HEAD', 'refs/heads/main']);
  }

  await git(['add', '-A']);
  let commit = await git(['commit', '-m', 'Initial commit']);
  // An empty folder has nothing to commit; still seed the repo with one commit so
  // the push has something to send and `main` exists on the remote.
  if (!commit.ok && /nothing to commit/i.test(commit.stdout + commit.stderr)) {
    commit = await git(['commit', '--allow-empty', '-m', 'Initial commit']);
  }
  if (!commit.ok) return { ok: false, step: 'commit', error: commit.stderr || 'Commit failed' };

  const created = await gh(ghCreateArgs({ name: valid.name, description, isPrivate }));
  if (!created.ok) return { ok: false, step: 'github', error: created.stderr || 'GitHub repository creation failed' };
  return { ok: true };
}
bridge.handle('create-repo', (_e, opts) => createRepo(opts));

// Branches for the branch selector. Both local (refs/heads) and remote-tracking
// (refs/remotes) branches are returned so the search covers everything;
// parseBranches drops remotes that duplicate a local name and the `origin/HEAD`
// pointer. The for-each-ref `--sort=-committerdate` gives a latest-*edited* order,
// then orderBranchesByUsage re-ranks by latest-*used* (last checkout) from the
// HEAD reflog — so with an empty search the branches the user is most likely to
// switch to sit at the top. The current branch is flagged so the renderer can
// mark/skip it.
bridge.handle('git-branches', async () => {
  const local = await git(['for-each-ref', '--sort=-committerdate',
    '--format=%(refname:short)', 'refs/heads']);
  if (!local.ok) return { ok: false, error: local.stderr, branches: [], current: '' };
  const remote = await git(['for-each-ref', '--sort=-committerdate',
    '--format=%(refname:short)', 'refs/remotes']);
  const reflog = await git(['reflog', '--pretty=%gs']);
  let branches = parseBranches(local.stdout, remote.ok ? remote.stdout : '');
  if (reflog.ok) branches = orderBranchesByUsage(branches, reflog.stdout);
  return { ok: true, branches, current: await currentBranch() };
});

// Switch branches. Fails cleanly (reported to the renderer) when the worktree
// has changes that would be overwritten — git refuses rather than clobbering them.
bridge.handle('git-checkout', (_e, branch) => repoWrite(() => git(['checkout', branch])));

// Create a new branch off the current HEAD and switch to it. Git rejects names
// that break ref rules (spaces, '..', leading '-', etc.), reported to the renderer.
bridge.handle('git-create-branch', (_e, branch) => repoWrite(() => git(['checkout', '-b', branch])));

// Delete a local branch. Force (`-D`) rather than `-d` because the renderer
// already gates this behind a two-click confirm — the guard is the approval,
// not git's merged-only check, so the button reliably removes the branch the
// user approved (git still refuses to delete the branch that's checked out).
bridge.handle('git-delete-branch', (_e, branch) => git(['branch', '-D', branch]));
// Run `git <prefix> -- <files>` over a possibly huge file list in chunks:
// Windows caps a command line at ~32K chars, so thousands of paths can't go in
// one spawn. Stops at the first failing chunk and returns its result.
// Literal pathspecs: these are real file names, and `[id].js` read as a glob would
// also match `i.js`.
async function gitOverFiles(prefix, files) {
  let last = { ok: true, stdout: '', stderr: '' };
  for (let i = 0; i < files.length; i += 100) {
    last = await git(['--literal-pathspecs', ...prefix, '--', ...files.slice(i, i + 100)]);
    if (!last.ok) return last;
  }
  return last;
}

// `file` may be a single path or an array — stage/unstage-all pass the whole
// list so it's a few chunked git spawns instead of one per file.
bridge.handle('git-stage', (_e, file) => gitOverFiles(['add'], [].concat(file)));
bridge.handle('git-unstage', async (_e, file) => {
  const files = [].concat(file);
  const r = await gitOverFiles(['reset', '-q', 'HEAD'], files);
  // ponytail: initial commit has no HEAD; fall back to removing from index
  if (!r.ok) return gitOverFiles(['rm', '--cached'], files);
  return r;
});

// Untracked files have nothing to diff against, so compare to /dev/null
// (git-for-windows accepts it); exit code 1 just means "they differ".
function bucketDiff(file, staged, untracked) {
  if (untracked) return git(['diff', '--no-index', '--', '/dev/null', file]);
  return git(['--literal-pathspecs', 'diff', ...(staged ? ['--cached'] : []), '--', file]);
}

// A row in the git pane is a SNAPSHOT: the staged/untracked flags baked into it
// come from the porcelain read that drew it. Between that read and the click,
// another session's per-session commit can move HEAD and rewrite the real index
// for that path — so the row's bucket no longer holds any diff and the pane
// showed an "empty change" that opened to nothing. With several agents
// committing at once this is the common case, not a rare one. So re-verify the
// path at click time: if its own bucket is empty, ask git what state the path is
// in NOW and diff that instead. `clean: true` means the path really has no
// pending change any more — the row is stale and the pane should drop it.
async function fileDiff(file, staged, untracked) {
  const primary = await bucketDiff(file, staged, untracked);
  if (primary.stdout.trim()) return primary;
  const st = await git([...STATUS_ARGS, '--', `:(literal)${file}`]);
  if (!st.ok) return primary;
  const now = parsePorcelain(st.stdout);
  const entry = (list) => list.find((it) => it.file === file);
  for (const [hit, isStaged, isUntracked] of [
    [entry(now.unstaged), false, (entry(now.unstaged) || {}).status === '?'],
    [entry(now.staged), true, false],
    [entry(now.conflicts), false, false],
  ]) {
    if (!hit) continue;
    const r = await bucketDiff(file, isStaged, isUntracked);
    if (r.stdout.trim()) return r;
  }
  return { ...primary, clean: true };
}

bridge.handle('git-diff', (_e, { file, staged, untracked }) => fileDiff(file, staged, untracked));

// The committed (HEAD) text of a repo-relative file — the baseline the editor's
// gutter change markers diff the live buffer against. `HEAD:./path` resolves the
// path against git's cwd (the repo root) rather than needing it pre-normalized.
// A new/untracked file has no HEAD blob, so it comes back { ok: false }.
bridge.handle('git-head-text', async (_e, file) => {
  const r = await git(['show', `HEAD:./${file}`]);
  return r.ok ? { ok: true, text: r.stdout } : { ok: false };
});

// Who last touched one line, for the editor's inline blame. The live buffer is
// piped in with --contents so the line number matches what the user sees even
// while the file has unsaved edits (lines they typed blame as uncommitted).
bridge.handle('git-blame-line', async (_e, { file, line, text }) => {
  const args = ['blame', '--porcelain', '-L', `${line},${line}`];
  if (typeof text === 'string') args.push('--contents', '-');
  const r = await git([...args, '--', file], typeof text === 'string' ? { input: text } : {});
  return r.ok ? parseBlamePorcelain(r.stdout) : null;
});

const RESTORE_TO_HEAD = ['restore', '--staged', '--worktree'];

// Discard a file's changes: delete it if untracked, restore index+worktree to HEAD for
// a staged row, and for an unstaged row restore only the worktree, from the index, so
// what the user already staged in the same file survives.
bridge.handle('git-revert', async (_e, { file, untracked, staged }) => {
  const files = [].concat(file);
  if (untracked) return gitOverFiles(['clean', '-fq'], files);
  if (staged) return gitOverFiles(RESTORE_TO_HEAD, files);
  // An intent-to-add file has no staged content to restore from; discarding it means
  // removing the new file.
  const added = await git(['diff', '--name-only', '--diff-filter=A', '-z']);
  if (!added.ok) return added;
  const intentToAdd = new Set(added.stdout.split('\0').filter(Boolean));
  const removed = await gitOverFiles(RESTORE_TO_HEAD, files.filter((f) => intentToAdd.has(f)));
  if (!removed.ok) return removed;
  return gitOverFiles(['restore', '--worktree'], files.filter((f) => !intentToAdd.has(f)));
});

// Add a changed file (or its whole extension) to the open folder's .gitignore.
// Only the ignore file changes: a file that's already tracked stays tracked until
// it's removed from the index, which is left to the user.
bridge.handle('git-ignore', async (_e, { file, byExtension }) => {
  const pattern = ignorePattern(file, byExtension);
  if (!pattern) return { ok: false, stderr: 'No extension to ignore' };
  const ignoreFile = path.join(getRepoPath(), '.gitignore');
  try {
    const text = await fs.promises.readFile(ignoreFile, 'utf8').catch((e) => (e.code === 'ENOENT' ? '' : Promise.reject(e)));
    const next = appendIgnoreLine(text, pattern);
    if (next !== null) await fs.promises.writeFile(ignoreFile, next);
    return { ok: true, pattern, added: next !== null };
  } catch (e) { return { ok: false, stderr: e.message }; }
});

// Ask the commit model (a downloaded local model if there is one, else Haiku) for
// a commit message describing the staged diff. Returns '' on an empty diff and
// falls back to the message text on failure (handled by caller).
async function generateCommitMessage() {
  const diff = (await git(['diff', '--cached'])).stdout;
  if (!diff.trim()) return '';
  const out = await runCommitModel(commitMessagePrompt(diff));
  return cleanCommitMessage(out);
}

const smartCommitSnapshots = new Map();

function dropSmartCommitSnapshot(token) {
  const snapshot = smartCommitSnapshots.get(token);
  if (!snapshot) return;
  smartCommitSnapshots.delete(token);
  fs.promises.rm(snapshot.dir, { recursive: true, force: true }).catch(() => {});
}

function cleanupGitTemps() {
  for (const snapshot of smartCommitSnapshots.values()) {
    try { fs.rmSync(snapshot.dir, { recursive: true, force: true }); } catch { /* already gone */ }
  }
  smartCommitSnapshots.clear();
}

function pruneSmartCommitSnapshots() {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [token, snapshot] of smartCommitSnapshots) {
    if (snapshot.created < cutoff) dropSmartCommitSnapshot(token);
  }
}

// Capture exact blobs before model generation and the review dialog. Later
// edits to the same paths remain in the worktree and cannot enter these commits.
async function smartCommitPlan() {
  pruneSmartCommitSnapshots();
  // --no-renames: a rename must be planned as its delete and its add, or the old path
  // would stay in the commit.
  const status = await git([...STATUS_ARGS, '--no-renames']);
  if (!status.ok) return { ok: false, stderr: status.stderr };
  const parsed = parsePorcelain(status.stdout);
  if ((parsed.conflicts || []).length) return { ok: false, stderr: 'Resolve conflicts before smart committing.' };
  // Staged as new, then deleted from disk: in neither HEAD nor the worktree, so there is
  // nothing to commit and `git add` would fail on it.
  const stagedNew = new Set(parsed.staged.filter((it) => it.status === 'A').map((it) => it.file));
  const vanished = new Set(parsed.unstaged.filter((it) => it.status === 'D' && stagedNew.has(it.file)).map((it) => it.file));
  const files = [...new Set([...parsed.staged, ...parsed.unstaged].map((it) => it.file))].filter((file) => !vanished.has(file));
  if (!files.length) return { ok: false, stderr: 'There are no changes to commit.' };
  const head = await headSha();
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ide-smart-commit-'));
  const index = path.join(dir, 'snapshot-index');
  const env = { ...process.env, GIT_INDEX_FILE: index };
  const rmDir = () => fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  const originalIndexTree = await git(['write-tree']);
  if (!originalIndexTree.ok) { await rmDir(); return { ok: false, stderr: originalIndexTree.stderr }; }
  const read = await git(head ? ['read-tree', 'HEAD'] : ['read-tree', '--empty'], { env });
  if (!read.ok) { await rmDir(); return { ok: false, stderr: read.stderr }; }
  const add = await git(['add', '-A', '--', ...files.map((file) => `:(literal)${file}`)], { env });
  if (!add.ok) { await rmDir(); return { ok: false, stderr: add.stderr }; }
  const tree = await git(['write-tree'], { env });
  if (!tree.ok) { await rmDir(); return { ok: false, stderr: tree.stderr }; }
  const diff = await git(['diff', '--cached', ...(head ? ['HEAD'] : [])], { env });
  const token = crypto.randomBytes(18).toString('hex');
  smartCommitSnapshots.set(token, { dir, tree: tree.stdout.trim(), head, files, originalIndexTree: originalIndexTree.stdout.trim(), created: Date.now() });
  const prompt = 'Group these changed files into a small number of cohesive git commits. '
    + 'Prefer one commit when changes are tightly related; split by feature or area when useful. '
    + 'Use concise Conventional Commit subjects, without bodies or excessive detail. '
    + 'Return only valid JSON in this shape: {"commits":[{"message":"...","files":["..."]}]}. '
    + 'Every supplied file must appear exactly once; do not invent paths.\n\n'
    + 'Changed file paths:\n' + files.map((file) => `- ${file}`).join('\n')
    + '\n\nDiff from the frozen snapshot:\n' + (diff.stdout || '').slice(0, 18000);
  let raw;
  try { raw = await runCommitModel(prompt); }
  catch { dropSmartCommitSnapshot(token); return { ok: false, stderr: 'Could not create a smart commit plan.' }; }
  let plan;
  try {
    const text = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    plan = JSON.parse(text);
  } catch { dropSmartCommitSnapshot(token); return { ok: false, stderr: 'Could not create a smart commit plan.' }; }
  if (!Array.isArray(plan?.commits) || !plan.commits.length) { dropSmartCommitSnapshot(token); return { ok: false, stderr: 'Could not create a smart commit plan.' }; }
  const commits = reconcileSmartCommitPlan(plan.commits, files);
  if (!commits) { dropSmartCommitSnapshot(token); return { ok: false, stderr: 'Could not create a smart commit plan.' }; }
  return { ok: true, token, commits };
}

bridge.handle('git-smart-commit-plan', () => smartCommitPlan());
bridge.handle('git-smart-commit-cancel', (_e, token) => { dropSmartCommitSnapshot(token); return { ok: true }; });

function parseTreeEntries(output) {
  const entries = new Map();
  for (const row of String(output || '').split('\0')) {
    if (!row) continue;
    const tab = row.indexOf('\t');
    const meta = row.slice(0, tab).split(' ');
    if (tab >= 0 && meta.length === 3) entries.set(row.slice(tab + 1), { mode: meta[0], type: meta[1], oid: meta[2] });
  }
  return entries;
}

bridge.handle('git-smart-commit', (_e, payload) => repoWrite(async () => {
  const commits = payload?.commits;
  const snapshot = smartCommitSnapshots.get(payload?.token);
  if (!Array.isArray(commits) || !commits.length) { if (snapshot) dropSmartCommitSnapshot(payload.token); return { ok: false, stderr: 'No smart commits to create.' }; }
  if (!snapshot) return { ok: false, stderr: 'The smart commit snapshot expired. Plan again.' };
  if (snapshot.head !== await headSha()) { dropSmartCommitSnapshot(payload.token); return { ok: false, stderr: 'HEAD changed since the plan was created. Plan again.' }; }
  const expected = new Set(snapshot.files);
  const planned = new Set();
  for (const group of commits) {
    if (!group || typeof group.message !== 'string' || !Array.isArray(group.files) || !group.files.length) { dropSmartCommitSnapshot(payload.token); return { ok: false, stderr: 'Invalid smart commit plan.' }; }
    for (const file of group.files) {
      if (!expected.has(file) || planned.has(file)) { dropSmartCommitSnapshot(payload.token); return { ok: false, stderr: 'Invalid smart commit plan.' }; }
      planned.add(file);
    }
  }
  if (planned.size !== expected.size) { dropSmartCommitSnapshot(payload.token); return { ok: false, stderr: 'Invalid smart commit plan.' }; }
  const tree = await git(['ls-tree', '-r', '-z', snapshot.tree]);
  if (!tree.ok) { dropSmartCommitSnapshot(payload.token); return { ok: false, stderr: tree.stderr }; }
  const entries = parseTreeEntries(tree.stdout);
  const index = path.join(snapshot.dir, 'commit-index');
  const env = { ...process.env, GIT_INDEX_FILE: index };
  try {
    for (const group of commits) {
      const base = await git((await headSha()) ? ['read-tree', 'HEAD'] : ['read-tree', '--empty'], { env });
      if (!base.ok) return { ok: false, stderr: base.stderr };
      // update-index takes plain paths, not pathspecs.
      const cleared = await git(['update-index', '--force-remove', '--', ...group.files], { env });
      if (!cleared.ok) return { ok: false, stderr: cleared.stderr };
      const records = group.files.filter((file) => entries.has(file)).map((file) => {
        const entry = entries.get(file);
        return `${entry.mode} ${entry.type} ${entry.oid}\t${file}\0`;
      }).join('');
      if (records) {
        const update = await git(['update-index', '-z', '--index-info'], { env, input: records });
        if (!update.ok) return { ok: false, stderr: update.stderr };
      }
      const commit = await git(['commit', '-m', group.message], { env });
      if (!commit.ok) return { ok: false, stderr: commit.stderr };
    }
    // Keep post-click staging changes while moving the index base to the new HEAD.
    const currentTree = await git(['write-tree']);
    if (currentTree.ok) {
      const diff = await git(['diff', '--name-only', '-z', snapshot.originalIndexTree, currentTree.stdout.trim()]);
      const changed = (diff.stdout || '').split('\0').filter(Boolean);
      await git(['reset', '--mixed', 'HEAD']);
      if (changed.length) {
        await git(['update-index', '--force-remove', '--', ...changed]);
        const currentEntries = await git(['ls-tree', '-r', '-z', currentTree.stdout.trim()]);
        const stagedEntries = parseTreeEntries(currentEntries.stdout);
        const stagedRecords = changed.filter((file) => stagedEntries.has(file)).map((file) => {
          const entry = stagedEntries.get(file);
          return `${entry.mode} ${entry.type} ${entry.oid}\t${file}\0`;
        }).join('');
        if (stagedRecords) await git(['update-index', '-z', '--index-info'], { input: stagedRecords });
      }
    }
    return { ok: true, count: commits.length };
  } finally { dropSmartCommitSnapshot(payload.token); }
}));

// Commit staged changes. If nothing is staged, stage everything first so a bare
// Commit click behaves like "commit all" rather than failing with "nothing to commit".
// An empty message triggers a one-shot Haiku call to author one from the staged diff.
bridge.handle('git-commit', (_e, msg) => repoWrite(async () => {
  const nothingStaged = (await git(['diff', '--cached', '--quiet'])).ok;
  if (nothingStaged) await git(['add', '-A']);
  if (!msg || !msg.trim()) {
    msg = await generateCommitMessage();
    if (!msg) return { ok: false, stderr: 'Could not generate a commit message' };
  }
  const r = await git(['commit', '-m', msg]);
  return { ...r, message: msg };
}));
// Is HEAD already on the upstream? Rewriting such a commit (undo, amend) would
// diverge from the remote. With no upstream the rev-list fails, and nothing is
// pushed, so the rewrite is allowed.
async function headIsPushed() {
  const r = await git(['rev-list', '--count', '@{u}..HEAD']);
  return r.ok && (parseInt(r.stdout.trim(), 10) || 0) === 0;
}

// Undo last commit, keep its changes staged. Soft reset, no history rewrite beyond
// one. Pushed commits must be reverted (a new commit) instead.
bridge.handle('git-undo', () => repoWrite(async () => {
  if (await headIsPushed()) {
    return { ok: false, stderr: 'Last commit is already pushed — revert it instead of undoing.' };
  }
  return git(['reset', '--soft', 'HEAD~1']);
}));

// Fold the current changes into the last commit. Mirrors git-commit: with nothing
// staged, stage everything first, so "amend" means "and everything I've since
// changed" rather than failing. An empty message keeps the original one
// (--no-edit — there is no tty to open an editor on). Refuses on a pushed commit
// for the same reason undo does: amending rewrites it.
bridge.handle('git-amend', (_e, msg) => repoWrite(async () => {
  if (await headIsPushed()) {
    return { ok: false, stderr: 'Last commit is already pushed — amending it would rewrite remote history.' };
  }
  const nothingStaged = (await git(['diff', '--cached', '--quiet'])).ok;
  if (nothingStaged) await git(['add', '-A']);
  const text = (msg || '').trim();
  return git(['commit', '--amend', ...(text ? ['-m', text] : ['--no-edit'])]);
}));

// Push. A branch with no upstream fails with "has no upstream branch"; retry once
// with -u to create the tracking ref (the common first-push case) so the user
// doesn't have to drop to a terminal.
bridge.handle('git-push', async () => {
  let r = await git(['push']);
  if (!r.ok && /no upstream|set-upstream|--set-upstream/i.test(r.stderr)) {
    r = await git(['push', '-u', 'origin', 'HEAD']);
  }
  // The remote moved on (the other machine pushed first): merge it in and push
  // again, as Sync does in VS Code. Only a conflicting (or refused) merge is
  // flagged, so the renderer can offer to hand that to a session.
  if (!r.ok && pushNeedsMerge(r.stderr)) {
    const pull = await pullFromUpstream();
    if (!pull.ok) return { ...pull, needsMerge: true };
    r = await git(['push']);
    return { ...r, merged: pull.merged, needsMerge: !r.ok && pushNeedsMerge(r.stderr) };
  }
  return { ...r, needsMerge: false };
});

// Overwrite the remote branch with the local one — what a rewritten history (undo,
// amend, rebase) needs to publish. --force-with-lease, never a bare --force: it
// refuses if the remote moved since our last fetch, so a colleague's push can't be
// silently destroyed. The renderer confirms before calling this.
bridge.handle('git-force-push', async () => {
  let r = await git(['push', '--force-with-lease']);
  if (!r.ok && /no upstream|set-upstream|--set-upstream/i.test(r.stderr)) {
    r = await git(['push', '--force-with-lease', '-u', 'origin', 'HEAD']);
  }
  return r;
});

// Delete untracked files and folders. Ignored files (build output, node_modules)
// are deliberately left alone — no -x — so this cleans up stray new files without
// wiping the working setup. Destructive and unrecoverable; the renderer confirms.
// Deliberately no -x, so ignored files (node_modules) survive. `.claude/worktrees`
// is excluded by name as well: git will not clean a registered worktree, but a
// worktree whose registration was pruned is just an untracked directory to it —
// and that directory holds a session's uncommitted work.
bridge.handle('git-clean-untracked', () => git(['clean', '-fdq', '-e', '.claude/worktrees']));

// Open a pull request for the current branch. gh can only do that once the branch
// exists on the remote, so push it (with -u, creating the tracking ref) first.
// An already-open PR is surfaced as-is rather than failing on gh's "already
// exists". Either way the PR is opened in the browser — gh does that itself, as
// there is no openExternal path from main.
bridge.handle('gh-pr-create', async () => {
  const existing = await gh(['pr', 'view', '--json', 'url', '--jq', '.url']);
  if (existing.ok && existing.stdout.trim()) {
    await gh(['pr', 'view', '--web']);
    return { ok: true, existing: true, url: existing.stdout.trim() };
  }
  const push = await git(['push', '-u', 'origin', 'HEAD']);
  if (!push.ok) return { ok: false, stderr: push.stderr || 'Could not push the branch' };
  const created = await gh(['pr', 'create', '--fill']);
  if (!created.ok) return { ok: false, stderr: created.stderr || 'Could not create the pull request' };
  await gh(['pr', 'view', '--web']);
  return { ok: true, url: firstUrl(created.stdout) };
});

// Open the current branch's pull request / the repository on GitHub. Both are pure
// browser hand-offs; gh reports cleanly when there is no PR or no GitHub remote.
bridge.handle('gh-pr-view', () => gh(['pr', 'view', '--web']));
bridge.handle('gh-browse', () => gh(['browse']));

// --- history (History tab) ---
// Hashes of commits on HEAD not yet on the upstream — what the History tab tags as
// "unpushed" (and the push badge counts). With no upstream (no remote-tracking
// branch, or the rev-list otherwise fails) nothing has been pushed, so every listed
// commit counts as unpushed.
async function unpushedHashes(commits) {
  const r = await git(['rev-list', '@{u}..HEAD']);
  if (!r.ok) return commits.map((c) => c.hash);
  return r.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
}

// Commits on the upstream not yet on HEAD — what a pull would bring in. Same
// fields/format as gitLog so the History tab can render them with the regular
// commit row (tagged `incoming`). Newest first, capped at 100. Empty when there is
// no upstream, nothing is incoming, or the rev-list fails. Reflects the last
// fetch's view of the remote, like gitStatus's `behind` count; the fetched objects are
// local, so the diff viewer can already `git show` each one before pulling.
async function incomingCommits() {
  const fmt = ['%H', '%h', '%s', '%an', '%ar'].join('%x1f');
  const r = await git(['log', '-n', '100', '--pretty=format:' + fmt, 'HEAD..@{u}']);
  if (!r.ok) return [];
  return markIncoming(parseLog(r.stdout));
}

// Fields are unit-separator (\x1f) delimited, one commit per line - subjects never
// contain newlines, so splitting on \n is safe.
const LOG_FORMAT = ['%H', '%h', '%s', '%an', '%ar'].join('%x1f');
// How many commits one `git log` reads while hunting for search matches. Only used
// when there's a query; browsing pages straight out of git with --skip.
const SCAN_CHUNK = 2000;

// One page of the log.
//
// Browsing (no query) pages directly out of git with -n/--skip, so the cost is the
// page, not the history. Searching can't do that: the query matches author and hash
// as well as the subject, which `git log --grep` cannot express. So we read the log
// in chunks and filter each with filterCommits - the same matcher, and the same
// semantics, the desktop History tab uses. The scan stops as soon as the page is
// full, so a query hitting recent commits costs one chunk however long the history
// is; only a rare or unmatched query walks back far.
//
// Both paths ask git for one commit beyond the page, so `hasMore` is free.
async function logPage({ limit, skip, query }) {
  const q = (query || '').trim();
  if (!q) {
    // git applied the skip, so the page starts at 0 here; the +1 is what tells us
    // whether anything follows it.
    const r = await git(['log', '-n', String(limit + 1), '--skip=' + skip, '--pretty=format:' + LOG_FORMAT]);
    if (!r.ok) return { ok: false, error: r.stderr, commits: [], hasMore: false };
    return { ok: true, ...pageCommits(parseLog(r.stdout), 0, limit) };
  }
  const need = skip + limit + 1;
  const matches = [];
  for (let scanned = 0; matches.length < need; scanned += SCAN_CHUNK) {
    const r = await git(['log', '-n', String(SCAN_CHUNK), '--skip=' + scanned, '--pretty=format:' + LOG_FORMAT]);
    if (!r.ok) return { ok: false, error: r.stderr, commits: [], hasMore: false };
    const batch = parseLog(r.stdout);
    matches.push(...filterCommits(batch, q));
    if (batch.length < SCAN_CHUNK) break; // end of history
  }
  return { ok: true, ...pageCommits(matches, skip, limit) };
}

// Commits for the History views. Each local commit is tagged pushed/unpushed so the
// caller can show the split and pick the right "undo" action (history rewrite vs.
// revert commit).
//
// `incoming` (the not-yet-pulled commits previewed above the local log) rides along
// only on an unfiltered first page: it belongs at the top of the history, so repeating
// it per page would duplicate rows, and a search asks about local history, not about
// what a pull would bring in.
//
// The desktop calls this with no args (window.api.gitLog()), so the defaults reproduce
// its original behavior exactly: the newest 100 commits, plus incoming.
async function gitLog({ limit = 100, skip = 0, query = '' } = {}) {
  const page = await logPage({ limit, skip, query });
  if (!page.ok) return { ok: false, error: page.error, commits: [], incoming: [], hasMore: false };
  const firstPage = skip === 0 && !(query || '').trim();
  return {
    ok: true,
    commits: markPushed(page.commits, await unpushedHashes(page.commits)),
    incoming: firstPage ? await incomingCommits() : [],
    hasMore: page.hasMore,
  };
}
bridge.handle('git-log', (_e, opts) => gitLog(opts));

// Full patch of one commit, for the center diff viewer (--format= drops the
// commit metadata so only the unified diff comes back).
bridge.handle('git-commit-diff', (_e, hash) => git(['show', '--format=', hash]));

// Revert a commit: create a new commit that undoes it. Non-destructive — it does
// not rewrite history, so it's the right tool for commits already pushed to the remote.
bridge.handle('git-revert-commit', (_e, hash) => repoWrite(() => git(['revert', '--no-edit', hash])));

// Whether the open tree is part-way through a merge, rebase, cherry-pick or revert.
// Starting another would fail, and the `--abort` that cleans up after a failure would
// throw away the resolution in progress.
const OPERATION_MARKERS = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer', 'rebase-merge', 'rebase-apply'];
async function operationInProgress() {
  const r = await git(['rev-parse', ...OPERATION_MARKERS.flatMap((name) => ['--git-path', name])]);
  if (!r.ok) return false;
  return r.stdout.split(/\r?\n/).filter(Boolean).some((p) => fs.existsSync(path.resolve(getRepoPath(), p)));
}
const OPERATION_IN_PROGRESS = {
  ok: false, stdout: '',
  stderr: 'A merge, rebase, cherry-pick or revert is already in progress. Finish or abort it first.',
};

// Undo an UNPUSHED commit by dropping it from history. Safe to rewrite since it
// isn't on the remote yet (the renderer only routes unpushed commits here). The
// HEAD commit is a soft reset so its changes stay staged — mirroring the Undo
// button; an older commit is excised by replaying everything after it onto its
// parent. If that rebase can't apply cleanly (the commit conflicts with a later
// one) we abort it so the worktree is left clean rather than mid-rebase.
bridge.handle('git-undo-commit', (_e, hash) => repoWrite(async () => {
  const head = await git(['rev-parse', 'HEAD']);
  if (head.ok && head.stdout.trim() === hash) return git(['reset', '--soft', hash + '^']);
  if (await operationInProgress()) return OPERATION_IN_PROGRESS;
  const r = await git(['rebase', '--onto', hash + '^', hash]);
  if (!r.ok) await git(['rebase', '--abort']);
  return r;
}));
// --- History-tab commit actions (the row context menu) ---
// Branch off an arbitrary commit rather than HEAD — "start a fix from where this
// went in". Same `checkout -b` as git-create-branch, plus the start point.
bridge.handle('git-branch-at', (_e, { branch, hash }) => repoWrite(() => git(['checkout', '-b', branch, hash])));

// Name a commit. A lightweight tag (no -a/-m) is what a local marker wants; git
// refuses a name that already exists or breaks ref rules, reported to the renderer.
bridge.handle('git-tag', (_e, { name, hash }) => git(['tag', name, hash]));

// Copy one commit onto the current branch — the point of the incoming rows, whose
// commits are fetched (so `git show`/cherry-pick can read them) but not yet merged.
// A conflicting pick is aborted rather than left half-applied, mirroring
// git-undo-commit's rebase handling: the worktree stays clean and the user decides.
bridge.handle('git-cherry-pick', (_e, hash) => repoWrite(async () => {
  if (await operationInProgress()) return OPERATION_IN_PROGRESS;
  const r = await git(['cherry-pick', hash]);
  if (!r.ok) await git(['cherry-pick', '--abort']);
  return r;
}));

// Move the current branch to a commit. `soft` keeps every later change staged (the
// "re-do the last few commits as one" move); `hard` throws them away entirely, so
// the renderer confirms first. Only these two modes are exposed — --mixed sits
// between them with no clear use the other two don't cover better.
bridge.handle('git-reset-to', (_e, { hash, mode }) =>
  repoWrite(() => git(['reset', mode === 'hard' ? '--hard' : '--soft', hash])));

// Open one commit on GitHub. `gh browse --commit` resolves the remote itself, so
// this works for any host gh knows about, not just github.com URLs we'd hand-build.
bridge.handle('gh-browse-commit', (_e, hash) => gh(['browse', '--commit=' + hash]));

// --- stash ---
// List stashes for the Stashes section. The selector (stash@{N}) is needed to
// apply/pop/drop a specific one; the message + relative date fill the row.
bridge.handle('git-stash-list', async () => {
  const r = await git(['stash', 'list', '--pretty=format:%gd%x1f%s%x1f%cr%x1f%H']);
  if (!r.ok) return { ok: false, error: r.stderr, stashes: [] };
  return { ok: true, stashes: parseStashList(r.stdout) };
});

// Stash the whole working tree so the user can set the changes aside.
// --include-untracked saves new files too (the "put everything away" intent).
// With nothing to stash, git exits 0 with "No local changes to save" — the
// renderer reads that to report it rather than a misleading "stashed".
bridge.handle('git-stash-push', () => repoWrite(() => git(['stash', 'push', '--include-untracked'])));

// One stash's full patch for the center diff viewer (-p; no color/metadata noise).
bridge.handle('git-stash-show', (_e, ref) => git(['stash', 'show', '-p', ref]));

// Run a stash op on the stash the user clicked. A selector (stash@{N}) shifts when an
// agent stashes something, so clients send { ref, hash } and a selector that no longer
// names that stash is refused. A bare selector string comes from an older phone app.
function stashOp(op, target) {
  const { ref, hash } = typeof target === 'string' ? { ref: target } : target;
  return repoWrite(async () => {
    if (hash) {
      const now = await git(['rev-parse', '-q', '--verify', ref]);
      if (now.stdout.trim() !== hash) return { ok: false, stdout: '', stderr: 'The stash list changed. Check the list and try again.' };
    }
    return git(['stash', op, ref]);
  });
}

// Apply a stash and keep it (apply) or apply then delete it (pop). Either can
// conflict if the working tree moved on; git reports it and the renderer surfaces it.
bridge.handle('git-stash-apply', (_e, target) => stashOp('apply', target));
bridge.handle('git-stash-pop', (_e, target) => stashOp('pop', target));
// Delete a stash without applying it (two-click armed in the UI — it's destructive).
bridge.handle('git-stash-drop', (_e, target) => stashOp('drop', target));

bridge.handle('git-fetch', () => git(['fetch']));
// Pull the way VS Code / GitHub Desktop do: fast-forward when possible, otherwise
// merge the upstream in. Two machines editing different parts of the same file
// (or different files) merge cleanly, so only a real line-level conflict stops.
// `pull --ff-only` goes first because it also fetches; when it refuses on a
// divergence, `merge --no-edit @{u}` finishes the job without opening an editor
// (there is no tty). A conflicting merge is left in place, exactly like VS Code:
// the Conflicts section lists the files and the renderer offers a Claude session.
// Holds repoWrite: the merge moves HEAD, so it must not race a commit/undo.
// Self-healing: a transient .git/index.lock is retried, and a pull blocked by
// uncommitted edits is redone with --autostash (stash, pull, re-apply), so the
// user never has to stash by hand. A conflict on re-apply keeps the stash.
const INDEX_LOCK_RETRIES = 5;
const INDEX_LOCK_WAIT_MS = 600;

const STALE_LOCK_AGE_MS = 30000;

// A crashed git leaves index.lock behind forever. Only a lock that has sat
// untouched for 30s is treated as stale; a live holder rewrites it far sooner.
async function removeStaleIndexLock() {
  const lockPath = path.join(getRepoPath() || '', '.git', 'index.lock');
  try {
    const st = await fs.promises.stat(lockPath);
    if (Date.now() - st.mtimeMs < STALE_LOCK_AGE_MS) return false;
    await fs.promises.unlink(lockPath);
    return true;
  } catch { return false; }
}

async function gitRetryingIndexLock(args, opts) {
  let result = await git(args, opts);
  for (let attempt = 0; attempt < INDEX_LOCK_RETRIES && !result.ok && isIndexLockError(result.stderr); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, INDEX_LOCK_WAIT_MS));
    result = await git(args, opts);
  }
  if (!result.ok && isIndexLockError(result.stderr) && await removeStaleIndexLock()) result = await git(args, opts);
  return result;
}

function pullFromUpstream() {
  return repoWrite(async () => {
    const mergeEnv = { env: { ...process.env, GIT_MERGE_AUTOEDIT: 'no' } };
    let pull = await gitRetryingIndexLock(['pull', '--ff-only'], mergeEnv);
    if (!pull.ok && pullBlockedByLocalChanges(pull.stdout + '\n' + pull.stderr)) {
      pull = await gitRetryingIndexLock(['pull', '--ff-only', '--autostash'], mergeEnv);
    }
    if (pull.ok || !pullNeedsMerge(pull.stderr)) return { ...pull, needsMerge: false };
    let merge = await gitRetryingIndexLock(['merge', '--no-edit', '--autostash', '@{u}'], mergeEnv);
    if (merge.ok) return { ...merge, merged: true, needsMerge: false };
    const conflicted = mergeHitConflicts(merge.stdout + '\n' + merge.stderr);
    if (conflicted && await autoResolveConflicts()) return { ok: true, stdout: merge.stdout, stderr: '', merged: true, autoResolved: true, needsMerge: false };
    return { ...merge, stderr: merge.stdout.trim() || merge.stderr, conflicted, needsMerge: true };
  });
}

// Settle every conflicted file that has a mechanical answer (see
// autoResolveStrategy), then finish the merge commit if nothing is left. Returns
// true only when the merge is fully done; otherwise the remaining files stay
// conflicted for the Claude hand-off and the already-settled ones stay staged.
async function autoResolveConflicts() {
  const listed = await git(['diff', '--name-only', '--diff-filter=U']);
  const conflictedFiles = listed.stdout.split('\n').map((f) => f.trim()).filter(Boolean);
  if (!listed.ok || !conflictedFiles.length) return false;
  let unresolved = 0;
  for (const file of conflictedFiles) {
    const strategy = autoResolveStrategy(file);
    const settled = strategy === 'theirs' ? await takeIncomingVersion(file)
      : strategy === 'union' ? await unionMergeFile(file) : false;
    if (!settled) unresolved++;
  }
  if (unresolved) return false;
  const commit = await git(['commit', '--no-edit'], { env: { ...process.env, GIT_EDITOR: 'true' } });
  return commit.ok;
}

async function takeIncomingVersion(file) {
  const checkout = await git(['--literal-pathspecs', 'checkout', '--theirs', '--', file]);
  return checkout.ok && (await git(['--literal-pathspecs', 'add', '--', file])).ok;
}

// Three-way merge that keeps both sides' added lines instead of writing conflict
// markers. A missing base (file added on both sides) merges against empty.
async function unionMergeFile(file) {
  const stage = async (n) => { const r = await git(['show', `:${n}:${file}`]); return r.ok ? r.stdout : ''; };
  const [base, ours, theirs] = [await stage(1), await stage(2), await stage(3)];
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ide-union-'));
  try {
    const paths = { base: path.join(dir, 'base'), ours: path.join(dir, 'ours'), theirs: path.join(dir, 'theirs') };
    await Promise.all([
      fs.promises.writeFile(paths.base, base),
      fs.promises.writeFile(paths.ours, ours),
      fs.promises.writeFile(paths.theirs, theirs),
    ]);
    const merged = await git(['merge-file', '--union', '-p', paths.ours, paths.base, paths.theirs]);
    if (!merged.ok) return false;
    await fs.promises.writeFile(path.join(getRepoPath(), file), merged.stdout);
    return (await git(['--literal-pathspecs', 'add', '--', file])).ok;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// On a divergence failure, `needsMerge` lets the renderer offer to hand the rest
// (conflict resolution, or a merge git refused to start) to a Claude session.
bridge.handle('git-pull', () => pullFromUpstream());

module.exports = { git, gitStatus, repoWrite, cleanupGitTemps };
