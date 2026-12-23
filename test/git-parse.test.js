const { test } = require('node:test');
const assert = require('node:assert/strict');
const { unquotePath, blobMode, reconcileSmartCommitPlan, parseBlamePorcelain, parsePorcelain, parsePorcelainV2, parseStatusBranch, parseLog, markPushed, markIncoming, filterCommits, pageCommits, parseStashList, sumNumstat, pullNeedsMerge, pullBlockedByLocalChanges, isIndexLockError, autoResolveStrategy, pushNeedsMerge, mergeHitConflicts, parseBranches, orderBranchesByUsage, firstUrl, ignorePattern, appendIgnoreLine, CONFLICT } = require('../src/main/git-parse');

test('parsePorcelain: splits staged, unstaged, and untracked', () => {
  const out = [
    'M  staged-only.js',   // staged modification (X=M, Y=space)
    ' M unstaged-only.js', // unstaged modification (X=space, Y=M)
    'MM both.js',          // staged + unstaged
    'A  added.js',         // newly staged
    '?? untracked.js',     // untracked
  ].join('\n');
  const r = parsePorcelain(out);
  assert.deepEqual(r.staged, [
    { status: 'M', file: 'staged-only.js' },
    { status: 'M', file: 'both.js' },
    { status: 'A', file: 'added.js' },
  ]);
  assert.deepEqual(r.unstaged, [
    { status: 'M', file: 'unstaged-only.js' },
    { status: 'M', file: 'both.js' },
    { status: '?', file: 'untracked.js' },
  ]);
  assert.deepEqual(r.conflicts, []);
});

test('parsePorcelain: untracked never counts as staged', () => {
  const r = parsePorcelain('?? new.js');
  assert.deepEqual(r.staged, []);
  assert.deepEqual(r.unstaged, [{ status: '?', file: 'new.js' }]);
});

test('parseStashList: splits selector, message, and relative date', () => {
  const out = [
    'stash@{0}\x1fWIP on master: 1a2b3c4 Add feature\x1f2 hours ago\x1faaa',
    'stash@{1}\x1fOn dev: tweak the parser\x1f3 days ago\x1fbbb',
  ].join('\n');
  assert.deepEqual(parseStashList(out), [
    { ref: 'stash@{0}', message: 'WIP on master: 1a2b3c4 Add feature', relDate: '2 hours ago', hash: 'aaa' },
    { ref: 'stash@{1}', message: 'On dev: tweak the parser', relDate: '3 days ago', hash: 'bbb' },
  ]);
});

test('parseStashList: empty output → no stashes', () => {
  assert.deepEqual(parseStashList(''), []);
  assert.deepEqual(parseStashList('\n'), []);
});

test('pullNeedsMerge: true only when an ff-only pull failed on divergence', () => {
  // git's --ff-only refusal and the reconcile hint both signal a real merge.
  assert.equal(pullNeedsMerge('fatal: Not possible to fast-forward, aborting.'), true);
  assert.equal(pullNeedsMerge('hint: You have divergent branches and need to specify how to reconcile them.'), true);
  // Unrelated failures aren't something a merge session can fix.
  assert.equal(pullNeedsMerge("fatal: couldn't find remote ref"), false);
  assert.equal(pullNeedsMerge('fatal: Authentication failed'), false);
  assert.equal(pullNeedsMerge(''), false);
  assert.equal(pullNeedsMerge(undefined), false);
});

test('mergeHitConflicts: true only when the merge stopped on conflicts', () => {
  const conflict = [
    'Auto-merging CLAUDE.md',
    'CONFLICT (content): Merge conflict in CLAUDE.md',
    'Automatic merge failed; fix conflicts and then commit the result.',
  ].join('\n');
  assert.equal(mergeHitConflicts(conflict), true);
  // A merge git refused to start leaves no conflicts to resolve.
  assert.equal(mergeHitConflicts('error: Your local changes to the following files would be overwritten by merge:\n\tCLAUDE.md'), false);
  assert.equal(mergeHitConflicts(''), false);
  assert.equal(mergeHitConflicts(undefined), false);
});

test('pushNeedsMerge: true only when the remote rejected a stale push', () => {
  assert.equal(pushNeedsMerge('! [rejected]        master -> master (fetch first)'), true);
  assert.equal(pushNeedsMerge('error: failed to push some refs; Updates were rejected because the remote contains work'), true);
  assert.equal(pushNeedsMerge('hint: Updates were rejected because the tip of your current branch is behind'), true);
  // First-push / auth / network failures aren't a merge situation.
  assert.equal(pushNeedsMerge("fatal: The current branch has no upstream branch"), false);
  assert.equal(pushNeedsMerge('fatal: Authentication failed'), false);
  assert.equal(pushNeedsMerge(''), false);
});

test('parsePorcelain: a rename uses the destination path', () => {
  const r = parsePorcelain('R  old/name.js -> new/name.js');
  assert.deepEqual(r.staged, [{ status: 'R', file: 'new/name.js' }]);
});

test('parsePorcelain: every unmerged state is a conflict, not staged/unstaged', () => {
  for (const state of CONFLICT) {
    const r = parsePorcelain(`${state} conflicted.js`);
    assert.deepEqual(r.conflicts, [{ status: state, file: 'conflicted.js' }], `state ${state}`);
    assert.deepEqual(r.staged, [], `state ${state} should not stage`);
    assert.deepEqual(r.unstaged, [], `state ${state} should not unstage`);
  }
});

test('parsePorcelain: blank lines and trailing newline are ignored', () => {
  const r = parsePorcelain('\n M a.js\n\n');
  assert.deepEqual(r.unstaged, [{ status: 'M', file: 'a.js' }]);
});

test('parsePorcelain: non-ASCII paths pass through verbatim (quotePath=false)', () => {
  const r = parsePorcelain(' M é.txt');
  assert.deepEqual(r.unstaged, [{ status: 'M', file: 'é.txt' }]);
});

test('parsePorcelain: empty input yields empty lists', () => {
  assert.deepEqual(parsePorcelain(''), { staged: [], unstaged: [], conflicts: [] });
});

test('parseLog: splits unit-separator fields into commit records', () => {
  const US = '\x1f';
  const out = [
    ['abc123def', 'abc123d', 'Fix the thing', 'Ada', '2 hours ago'].join(US),
    ['000111222', '0001112', 'Add a feature', 'Bob', '3 days ago'].join(US),
  ].join('\n');
  const commits = parseLog(out);
  assert.deepEqual(commits, [
    { hash: 'abc123def', short: 'abc123d', subject: 'Fix the thing', author: 'Ada', relDate: '2 hours ago' },
    { hash: '000111222', short: '0001112', subject: 'Add a feature', author: 'Bob', relDate: '3 days ago' },
  ]);
});

test('parseLog: a subject containing the field separator is not corrupted', () => {
  // Subjects are free text but git only emits \x1f between our chosen fields,
  // so a normal subject with punctuation stays intact.
  const US = '\x1f';
  const commits = parseLog(['h', 's', 'feat: do x, y (z)', 'A', 'now'].join(US));
  assert.equal(commits[0].subject, 'feat: do x, y (z)');
});

test('parseLog: empty input yields no commits', () => {
  assert.deepEqual(parseLog(''), []);
});

const COMMITS = [
  { hash: 'abc123def', short: 'abc123d', subject: 'Fix the login bug', author: 'Ada', relDate: '2 hours ago' },
  { hash: '000111222', short: '0001112', subject: 'Add a dark theme', author: 'Bob', relDate: '3 days ago' },
  { hash: '99ffee00aa', short: '99ffee0', subject: 'Refactor the parser', author: 'Ada', relDate: '1 week ago' },
];

test('markPushed: hashes in the unpushed set are flagged pushed:false, the rest true', () => {
  const r = markPushed(COMMITS, ['abc123def', '000111222']);
  assert.deepEqual(r.map((c) => c.pushed), [false, false, true]);
  // original fields are preserved
  assert.equal(r[0].subject, 'Fix the login bug');
});

test('markPushed: an empty unpushed set marks every commit pushed', () => {
  assert.deepEqual(markPushed(COMMITS, []).map((c) => c.pushed), [true, true, true]);
});

test('markPushed: with no upstream every hash is unpushed, so all read pushed:false', () => {
  const all = COMMITS.map((c) => c.hash);
  assert.deepEqual(markPushed(COMMITS, all).map((c) => c.pushed), [false, false, false]);
});

test('markPushed: does not mutate the input commits', () => {
  const input = [{ hash: 'x', short: 'x', subject: 's', author: 'a', relDate: 'now' }];
  markPushed(input, ['x']);
  assert.equal('pushed' in input[0], false);
});

test('markIncoming: tags every commit incoming:true, preserving fields', () => {
  const r = markIncoming(COMMITS);
  assert.deepEqual(r.map((c) => c.incoming), [true, true, true]);
  assert.equal(r[0].subject, 'Fix the login bug');
});

test('markIncoming: empty input yields no commits', () => {
  assert.deepEqual(markIncoming([]), []);
});

test('markIncoming: does not mutate the input commits', () => {
  const input = [{ hash: 'x', short: 'x', subject: 's', author: 'a', relDate: 'now' }];
  markIncoming(input);
  assert.equal('incoming' in input[0], false);
});

test('filterCommits: blank query returns the list unchanged', () => {
  assert.equal(filterCommits(COMMITS, ''), COMMITS);
  assert.equal(filterCommits(COMMITS, '   '), COMMITS);
});

test('filterCommits: matches subject case-insensitively', () => {
  assert.deepEqual(filterCommits(COMMITS, 'DARK').map((c) => c.short), ['0001112']);
});

test('filterCommits: matches author', () => {
  assert.deepEqual(filterCommits(COMMITS, 'ada').map((c) => c.short), ['abc123d', '99ffee0']);
});

test('filterCommits: matches full or short hash', () => {
  assert.deepEqual(filterCommits(COMMITS, '99ffee0').map((c) => c.subject), ['Refactor the parser']);
  assert.deepEqual(filterCommits(COMMITS, 'abc123def').map((c) => c.subject), ['Fix the login bug']);
});

test('filterCommits: all whitespace-split terms must match (any field)', () => {
  assert.deepEqual(filterCommits(COMMITS, 'ada parser').map((c) => c.short), ['99ffee0']);
  assert.deepEqual(filterCommits(COMMITS, 'ada theme'), []);
});

// The over-fetched commit (one past the page) is what makes hasMore free, so the
// boundary between "exactly a full page" and "a full page plus one" is the case that
// decides whether the phone offers to load more.
test('pageCommits: an over-fetched commit means more remain', () => {
  const list = [1, 2, 3, 4];
  assert.deepEqual(pageCommits(list, 0, 3), { commits: [1, 2, 3], hasMore: true });
});

test('pageCommits: an exactly-full page reports no more', () => {
  const list = [1, 2, 3];
  assert.deepEqual(pageCommits(list, 0, 3), { commits: [1, 2, 3], hasMore: false });
});

test('pageCommits: a short list yields a short page', () => {
  assert.deepEqual(pageCommits([1, 2], 0, 5), { commits: [1, 2], hasMore: false });
  assert.deepEqual(pageCommits([], 0, 5), { commits: [], hasMore: false });
});

// The search path pages the *matches*, so it skips within them rather than letting
// git skip: page 2 of a search must start at the 4th match, not the 4th commit.
test('pageCommits: skips within the list (the search path)', () => {
  const list = [1, 2, 3, 4, 5, 6, 7];
  assert.deepEqual(pageCommits(list, 3, 3), { commits: [4, 5, 6], hasMore: true });
  assert.deepEqual(pageCommits(list, 3, 4), { commits: [4, 5, 6, 7], hasMore: false });
  assert.deepEqual(pageCommits(list, 7, 3), { commits: [], hasMore: false });
});

test('sumNumstat: totals additions, deletions, and changed files', () => {
  const out = [
    '12\t3\tsrc/a.js',
    '0\t7\tsrc/b.js',
    '5\t0\tsrc/c.js',
  ].join('\n');
  assert.deepEqual(sumNumstat(out), { additions: 17, deletions: 10, files: 3 });
});

test('sumNumstat: a binary file counts as a changed file with 0 lines', () => {
  const out = ['10\t2\ttext.js', '-\t-\timg.png'].join('\n');
  assert.deepEqual(sumNumstat(out), { additions: 10, deletions: 2, files: 2 });
});

test('sumNumstat: blank lines and trailing newline are ignored', () => {
  assert.deepEqual(sumNumstat('\n4\t1\ta.js\n\n'), { additions: 4, deletions: 1, files: 1 });
});

test('sumNumstat: empty input is no change', () => {
  assert.deepEqual(sumNumstat(''), { additions: 0, deletions: 0, files: 0 });
});

test('parseBranches: locals first, remotes-without-a-local appended', () => {
  const local = 'main\nfeature/x';
  const remote = 'origin/main\norigin/feature/y\norigin/HEAD';
  assert.deepEqual(parseBranches(local, remote), [
    { name: 'main', remote: false },
    { name: 'feature/x', remote: false },
    { name: 'origin/feature/y', remote: true }, // origin/main dedupes vs local, origin/HEAD dropped
  ]);
});

test('parseBranches: the same remote branch on two remotes collapses to one row', () => {
  const remote = 'origin/feat\nupstream/feat';
  assert.deepEqual(parseBranches('', remote), [{ name: 'origin/feat', remote: true }]);
});

test('parseBranches: blank/whitespace lines and missing remote output are ignored', () => {
  assert.deepEqual(parseBranches('\n  main  \n\n', ''), [{ name: 'main', remote: false }]);
  assert.deepEqual(parseBranches('main', undefined), [{ name: 'main', remote: false }]);
});

test('orderBranchesByUsage: ranks by last-checked-out, newest first', () => {
  const branches = ['main', 'feature/a', 'feature/b', 'old'].map((name) => ({ name, remote: false }));
  // Reflog is newest-first: last switched to feature/b, before that feature/a.
  const reflog = [
    'checkout: moving from feature/a to feature/b',
    'commit: some work',
    'checkout: moving from main to feature/a',
  ].join('\n');
  assert.deepEqual(orderBranchesByUsage(branches, reflog).map((b) => b.name),
    ['feature/b', 'feature/a', 'main', 'old']); // used ones first by recency, unused keep input order
});

test('orderBranchesByUsage: empty/absent reflog leaves the order untouched', () => {
  const branches = [{ name: 'main', remote: false }, { name: 'dev', remote: false }];
  assert.deepEqual(orderBranchesByUsage(branches, ''), branches);
  assert.deepEqual(orderBranchesByUsage(branches, undefined), branches);
});

test('firstUrl: picks the PR URL out of gh create chatter', () => {
  const out = [
    'Creating pull request for feature/x into main in acme/ide',
    '',
    'https://github.com/acme/ide/pull/42',
  ].join('\n');
  assert.equal(firstUrl(out), 'https://github.com/acme/ide/pull/42');
});

test('firstUrl: trims trailing punctuation and returns the first of several', () => {
  assert.equal(firstUrl('see https://example.com/a/b, then later'), 'https://example.com/a/b');
  assert.equal(firstUrl('http://a.test http://b.test'), 'http://a.test');
});

test('firstUrl: empty string when there is no URL', () => {
  assert.equal(firstUrl('nothing here'), '');
  assert.equal(firstUrl(''), '');
  assert.equal(firstUrl(undefined), '');
});

test('ignorePattern: anchors a single file and escapes glob characters', () => {
  assert.equal(ignorePattern('src/app.log', false), '/src/app.log');
  assert.equal(ignorePattern('data/a[1]*.txt', false), String.raw`/data/a\[1]\*.txt`);
  assert.equal(ignorePattern('trailing ', false), '/trailing\\ ');
});

test('ignorePattern: by extension uses the last extension, none for dotfiles', () => {
  assert.equal(ignorePattern('build/out.min.js', true), '*.js');
  assert.equal(ignorePattern('.env', true), null);
  assert.equal(ignorePattern('Makefile', true), null);
  assert.equal(ignorePattern('weird.', true), null);
});

test('appendIgnoreLine: appends once, keeps line endings, terminates the last line', () => {
  assert.equal(appendIgnoreLine('', '*.log'), '*.log\n');
  assert.equal(appendIgnoreLine('node_modules', '*.log'), 'node_modules\n*.log\n');
  assert.equal(appendIgnoreLine('a\r\nb\r\n', '*.log'), 'a\r\nb\r\n*.log\r\n');
  assert.equal(appendIgnoreLine('*.log\n', '*.log'), null);
});

test('parseBlamePorcelain: reads the commit header fields of one blamed line', () => {
  const out = [
    'abcdef0123456789abcdef0123456789abcdef01 3 3 1',
    'author Ada Lovelace',
    'author-mail <ada@example.com>',
    'author-time 1700000000',
    'summary Fix the parser',
    'filename src/a.js',
    '\tconst x = 1;',
  ].join('\n');
  assert.deepEqual(parseBlamePorcelain(out), {
    hash: 'abcdef0123456789abcdef0123456789abcdef01',
    author: 'Ada Lovelace',
    time: 1700000000000,
    summary: 'Fix the parser',
    uncommitted: false,
  });
});

test('parseBlamePorcelain: an unsaved/uncommitted line is flagged; junk is null', () => {
  const zero = '0'.repeat(40);
  assert.equal(parseBlamePorcelain(`${zero} 1 1 1\nauthor External file (--contents)\nauthor-time 0\n`).uncommitted, true);
  assert.equal(parseBlamePorcelain('fatal: no such path'), null);
  assert.equal(parseBlamePorcelain(''), null);
});

test('parseStatusBranch: branch tracking an upstream with ahead/behind', () => {
  assert.deepEqual(parseStatusBranch('## main...origin/main [ahead 2, behind 3]\n M a.js\n'), { branch: 'main', ahead: 2, behind: 3 });
  assert.deepEqual(parseStatusBranch('## feat/x...origin/feat/x [behind 1]\n'), { branch: 'feat/x', ahead: 0, behind: 1 });
  assert.deepEqual(parseStatusBranch('## main...origin/main\n'), { branch: 'main', ahead: 0, behind: 0 });
  assert.deepEqual(parseStatusBranch('## main...origin/main [gone]\n'), { branch: 'main', ahead: 0, behind: 0 });
});

test('parseStatusBranch: no upstream, detached, and unborn branches', () => {
  assert.deepEqual(parseStatusBranch('## main\n'), { branch: 'main', ahead: 0, behind: 0 });
  assert.deepEqual(parseStatusBranch('## HEAD (no branch)\n'), { branch: 'HEAD', ahead: 0, behind: 0 });
  assert.deepEqual(parseStatusBranch('## No commits yet on main\n'), { branch: '', ahead: 0, behind: 0 });
  assert.deepEqual(parseStatusBranch(''), { branch: '', ahead: 0, behind: 0 });
});

test('parsePorcelain: skips the --branch header line', () => {
  const r = parsePorcelain('## main...origin/main [ahead 1]\n M a.js\n');
  assert.deepEqual(r.unstaged, [{ status: 'M', file: 'a.js' }]);
  assert.deepEqual(r.staged, []);
});

const SMART_FILES = ['src/a.js', 'src/b.js', 'docs/c.md'];

test('reconcileSmartCommitPlan: keeps a valid plan unchanged', () => {
  const plan = [{ message: 'feat: x', files: ['src/a.js', 'src/b.js'] }, { message: 'docs: y', files: ['docs/c.md'] }];
  assert.deepEqual(reconcileSmartCommitPlan(plan, SMART_FILES), plan);
});

test('reconcileSmartCommitPlan: repairs quoted, ./-prefixed and basename paths', () => {
  const plan = [{ message: 'feat: x', files: ['"./src/a.js"', 'b.js', '- docs/c.md'] }];
  assert.deepEqual(reconcileSmartCommitPlan(plan, SMART_FILES)[0].files, ['src/a.js', 'src/b.js', 'docs/c.md']);
});

test('reconcileSmartCommitPlan: drops invented/duplicate files and commits the missing ones last', () => {
  const plan = [{ message: 'feat: x', files: ['src/a.js', 'src/a.js', 'nope.js'] }];
  assert.deepEqual(reconcileSmartCommitPlan(plan, SMART_FILES), [
    { message: 'feat: x', files: ['src/a.js'] },
    { message: 'chore: update remaining files', files: ['src/b.js', 'docs/c.md'] },
  ]);
});

test('reconcileSmartCommitPlan: returns null when nothing usable remains', () => {
  assert.equal(reconcileSmartCommitPlan([{ message: 'x', files: ['ghost.js'] }], SMART_FILES), null);
});

test('pullBlockedByLocalChanges: matches git refusing because of uncommitted edits', () => {
  assert.equal(pullBlockedByLocalChanges('error: Your local changes to the following files would be overwritten by merge:\n\ta.py\nPlease commit your changes or stash them before you merge.'), true);
  assert.equal(pullBlockedByLocalChanges('error: The following untracked working tree files would be overwritten by merge:'), true);
  assert.equal(pullBlockedByLocalChanges('fatal: Not possible to fast-forward, aborting.'), false);
});

test('isIndexLockError: matches a held .git/index.lock only', () => {
  assert.equal(isIndexLockError("fatal: Unable to create '/r/.git/index.lock': File exists."), true);
  assert.equal(isIndexLockError('fatal: could not read from remote repository'), false);
});

test('autoResolveStrategy: lockfiles and media take theirs, notes union, code stays manual', () => {
  assert.equal(autoResolveStrategy('package-lock.json'), 'theirs');
  assert.equal(autoResolveStrategy('web/yarn.lock'), 'theirs');
  assert.equal(autoResolveStrategy('addons/x/publish/output/gallery_01.png'), 'theirs');
  assert.equal(autoResolveStrategy('.claude/memory/MEMORY.md'), 'union');
  assert.equal(autoResolveStrategy('.gitignore'), 'union');
  assert.equal(autoResolveStrategy('src/main/git.js'), null);
  assert.equal(autoResolveStrategy('config.json'), null);
});

test('parsePorcelainV2: parses headers, ordinary, renamed, unmerged, and untracked entries', () => {
  const out = [
    '# branch.oid 0123456789abcdef0123456789abcdef01234567',
    '# branch.head main',
    '# branch.upstream origin/main',
    '# branch.ab +3 -1',
    '1 M. N... 100644 100644 100644 aaa bbb staged only.js',
    '1 .M N... 100644 100644 100644 aaa bbb unstaged.js',
    '1 MM N... 100644 100644 100644 aaa bbb both.js',
    '2 R. N... 100644 100644 100644 aaa bbb R100 new/path name.js\told/path.js',
    'u UU N... 100644 100644 100644 100644 aaa bbb ccc conflict.js',
    '? untracked file.txt',
  ].join('\n');
  const r = parsePorcelainV2(out);
  assert.equal(r.head, '0123456789abcdef0123456789abcdef01234567');
  assert.equal(r.branch, 'main');
  assert.equal(r.ahead, 3);
  assert.equal(r.behind, 1);
  assert.deepEqual(r.staged, [
    { status: 'M', file: 'staged only.js' },
    { status: 'M', file: 'both.js' },
    { status: 'R', file: 'new/path name.js' },
  ]);
  assert.deepEqual(r.unstaged, [
    { status: 'M', file: 'unstaged.js' },
    { status: 'M', file: 'both.js' },
    { status: '?', file: 'untracked file.txt' },
  ]);
  assert.deepEqual(r.conflicts, [
    { status: 'UU', file: 'conflict.js' },
  ]);
});

test('parsePorcelainV2: detached HEAD and unborn initial repo match v1 semantics', () => {
  const detached = parsePorcelainV2('# branch.oid abcdef\n# branch.head (detached)\n');
  assert.equal(detached.head, 'abcdef');
  assert.equal(detached.branch, 'HEAD');
  const unborn = parsePorcelainV2('# branch.oid (initial)\n# branch.head main\n');
  assert.equal(unborn.head, '');
  assert.equal(unborn.branch, '');
});

test('unquotePath: decodes git C-quoting and leaves plain paths alone', () => {
  assert.equal(unquotePath('a.js'), 'a.js');
  assert.equal(unquotePath('"b c.txt"'), 'b c.txt');
  assert.equal(unquotePath('"tab\\there \\"q\\" back\\\\slash"'), 'tab\there "q" back\\slash');
  assert.equal(unquotePath('"\\303\\251 x.txt"'), 'é x.txt');
});

test('parsePorcelain: paths with spaces and quoted renames', () => {
  const r = parsePorcelain(' M "b c.txt"\nR  "old name" -> "new -> name"\n?? "a -> b.txt"\n');
  assert.deepEqual(r.staged, [{ status: 'R', file: 'new -> name' }]);
  assert.deepEqual(r.unstaged, [{ status: 'M', file: 'b c.txt' }, { status: '?', file: 'a -> b.txt' }]);
});

test('parsePorcelainV2: a name git had to quote is decoded', () => {
  assert.deepEqual(parsePorcelainV2('? "say \\"hi\\".txt"').unstaged, [{ status: '?', file: 'say "hi".txt' }]);
});

test('blobMode: disk bit decides on posix, HEAD decides on Windows', () => {
  assert.equal(blobMode({ headMode: '100755', diskMode: 0o100666, platform: 'win32' }), '100755');
  assert.equal(blobMode({ headMode: undefined, diskMode: 0o100666, platform: 'win32' }), '100644');
  assert.equal(blobMode({ headMode: '100755', diskMode: 0o100644, platform: 'linux' }), '100644');
  assert.equal(blobMode({ headMode: undefined, diskMode: 0o100755, platform: 'linux' }), '100755');
  assert.equal(blobMode({ headMode: '100755', diskMode: null, platform: 'linux' }), '100755');
});
