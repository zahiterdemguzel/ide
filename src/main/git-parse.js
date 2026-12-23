// Pure parsers for git's machine-readable output. No electron, no subprocess —
// git.js runs the commands and feeds their stdout here, so the parsing (the part
// with the fiddly edge cases: rename arrows, unmerged states, field splitting)
// is unit-testable on its own.

// Unmerged index states from `git status --porcelain` (both columns set).
const CONFLICT = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

// A path as porcelain prints it -> the real path. Git wraps a name in double quotes
// with C escapes when it holds a quote, backslash or control character, and v1 also
// for a plain space, even with core.quotePath=false.
const C_ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
function unquotePath(raw) {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const parts = raw.slice(1, -1).split(/(\\[0-7]{3}|\\.)/).filter(Boolean).map((part) => {
    if (part[0] !== '\\') return Buffer.from(part);
    const escape = part.slice(1);
    return Buffer.from([escape.length === 3 ? parseInt(escape, 8) : C_ESCAPES[escape]]);
  });
  return Buffer.concat(parts).toString('utf8');
}

// Parse `git status --porcelain=v1 --untracked-files=all` stdout into staged,
// unstaged, and conflicts lists. Unmerged (conflicted) entries have both columns
// set in one of the CONFLICT pairs; they must NOT go into staged/unstaged — the
// +/- actions there would be wrong (and would list the file twice) — so they're
// surfaced separately. For a rename ("R  old -> new") the new path is what we
// stage/diff against.
function parsePorcelain(stdout) {
  const staged = [], unstaged = [], conflicts = [];
  for (const line of stdout.split('\n')) {
    if (!line || line.startsWith('## ')) continue; // `--branch` header (parseStatusBranch)
    const x = line[0], y = line[1];
    let file = line.slice(3);
    // Only a rename/copy has two paths; a space inside either one means it is quoted.
    if (/[RC]/.test(x + y)) {
      const pair = /^("(?:[^"\\]|\\.)*"|.*?) -> (.+)$/.exec(file);
      if (pair) file = pair[2];
    }
    file = unquotePath(file);
    if (CONFLICT.has(x + y)) { conflicts.push({ status: x + y, file }); continue; }
    if (x !== ' ' && x !== '?') staged.push({ status: x, file });
    if (y !== ' ') unstaged.push({ status: y === '?' ? '?' : y, file });
  }
  return { staged, unstaged, conflicts };
}

// Parse the `## …` header line `git status --porcelain=v1 --branch` prints first,
// so one status call also yields the branch and ahead/behind counts instead of
// three extra rev-parse/rev-list spawns. Header shapes:
//   ## main...origin/main [ahead 1, behind 2]   tracking an upstream
//   ## main                                     no upstream
//   ## HEAD (no branch)                         detached
//   ## No commits yet on main                   unborn branch (older git: "Initial commit on")
// `branch` mirrors `rev-parse --abbrev-ref HEAD`: 'HEAD' when detached, '' before
// the first commit. Branch names can't contain "..", so "..." splits safely.
function parseStatusBranch(stdout) {
  const result = { branch: '', ahead: 0, behind: 0 };
  const firstLine = stdout.split('\n', 1)[0];
  if (!firstLine.startsWith('## ')) return result;
  const header = firstLine.slice(3);
  if (/^(No commits yet on|Initial commit on) /.test(header)) return result;
  if (header.startsWith('HEAD (no branch)')) return { ...result, branch: 'HEAD' };
  const counts = header.match(/ \[(.*)\]$/);
  const names = counts ? header.slice(0, counts.index) : header;
  result.branch = names.split('...')[0];
  if (counts) {
    const ahead = counts[1].match(/ahead (\d+)/);
    const behind = counts[1].match(/behind (\d+)/);
    if (ahead) result.ahead = parseInt(ahead[1], 10);
    if (behind) result.behind = parseInt(behind[1], 10);
  }
  return result;
}

// Return the substring after `n` single-space-delimited tokens, preserving spaces
// inside the trailing path field.
function afterSpaces(line, n) {
  let idx = -1;
  for (let i = 0; i < n; i++) {
    idx = line.indexOf(' ', idx + 1);
    if (idx < 0) return '';
  }
  return line.slice(idx + 1);
}

// Parse `git status --porcelain=v2 --branch --untracked-files=all` stdout into
// staged/unstaged/conflicts plus branch, ahead, behind, and HEAD oid — folding
// what used to require a second `git rev-parse HEAD` spawn into one status call.
function parsePorcelainV2(stdout) {
  const staged = [], unstaged = [], conflicts = [];
  let branch = '', ahead = 0, behind = 0, head = '', unborn = false;
  for (const line of String(stdout || '').split('\n')) {
    if (!line) continue;
    if (line.startsWith('# ')) {
      if (line.startsWith('# branch.oid ')) {
        const oid = line.slice('# branch.oid '.length).trim();
        if (oid === '(initial)') { head = ''; unborn = true; }
        else head = oid;
      } else if (line.startsWith('# branch.head ')) {
        const name = line.slice('# branch.head '.length).trim();
        branch = name === '(detached)' ? 'HEAD' : name;
      } else if (line.startsWith('# branch.ab ')) {
        const m = /\+(\d+)\s+-(\d+)/.exec(line.slice('# branch.ab '.length));
        if (m) {
          ahead = parseInt(m[1], 10) || 0;
          behind = parseInt(m[2], 10) || 0;
        }
      }
      continue;
    }
    const kind = line[0];
    if (kind === '1') {
      const x = line[2], y = line[3];
      const file = unquotePath(afterSpaces(line, 8));
      if (x !== '.') staged.push({ status: x, file });
      if (y !== '.') unstaged.push({ status: y, file });
    } else if (kind === '2') {
      const x = line[2], y = line[3];
      const rest = afterSpaces(line, 9);
      const tab = rest.indexOf('\t');
      const file = unquotePath(tab >= 0 ? rest.slice(0, tab) : rest);
      if (x !== '.') staged.push({ status: x, file });
      if (y !== '.') unstaged.push({ status: y, file });
    } else if (kind === 'u') {
      const xy = line.slice(2, 4);
      const file = unquotePath(afterSpaces(line, 10));
      conflicts.push({ status: xy, file });
    } else if (kind === '?') {
      unstaged.push({ status: '?', file: unquotePath(line.slice(2)) });
    }
  }
  if (unborn) branch = '';
  return { staged, unstaged, conflicts, branch, ahead, behind, head };
}

// Parse `git log --pretty=format:%H%x1f%h%x1f%s%x1f%an%x1f%ar` stdout. Fields are
// unit-separator (\x1f) delimited, one commit per line — subjects never contain
// newlines, so splitting on \n is safe.
function parseLog(stdout) {
  const commits = [];
  for (const line of stdout.split('\n')) {
    if (!line) continue;
    const [hash, short, subject, author, relDate] = line.split('\x1f');
    commits.push({ hash, short, subject, author, relDate });
  }
  return commits;
}

// Tag each parsed commit with `pushed`: false when its hash is in the unpushed
// set (commits on HEAD not yet on the upstream), true otherwise. The set comes
// from `git rev-list @{u}..HEAD`; with no upstream the caller passes every listed
// hash, so all local commits read as unpushed. Lets the History tab show — and
// act on — the pushed/unpushed split: unpushed commits can be safely undone
// (history rewrite), pushed ones must be reverted (a new undo commit).
function markPushed(commits, unpushedHashes) {
  const unpushed = new Set(unpushedHashes);
  return commits.map((c) => ({ ...c, pushed: !unpushed.has(c.hash) }));
}

// Tag each parsed commit with `incoming: true`. These are commits on the upstream
// that HEAD doesn't have yet — what a pull would bring in (`git log HEAD..@{u}`).
// The History tab renders them distinctly (download icon + accent stripe) above the
// local log so the user can preview what Sync will pull before pulling. Pure mirror
// of markPushed: it never mutates the input commits.
function markIncoming(commits) {
  return commits.map((c) => ({ ...c, incoming: true }));
}

// Filter parsed commits by a free-text query, matching across subject, author,
// and hash (full or short). Whitespace splits the query into terms that must ALL
// match (in any field), so "fix ada" finds Ada's fix commits. Case-insensitive;
// an empty/blank query returns the list unchanged.
function filterCommits(commits, query) {
  const terms = (query || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return commits;
  return commits.filter((c) => {
    const hay = `${c.subject} ${c.author} ${c.hash} ${c.short}`.toLowerCase();
    return terms.every((term) => hay.includes(term));
  });
}

// Slice one page of commits out of a list, reporting whether any remain beyond it.
// Callers over-fetch by at least one commit past the page's end, so `hasMore` costs
// no extra git call: browsing asks git for limit+1 (and git already applied the skip,
// so it passes skip 0 here); searching keeps scanning until it holds skip+limit+1
// matches, or the history runs out. A short list simply yields a short page and
// hasMore:false.
function pageCommits(commits, skip, limit) {
  return {
    commits: commits.slice(skip, skip + limit),
    hasMore: commits.length > skip + limit,
  };
}

// Parse `git stash list --pretty=format:%gd%x1f%s%x1f%cr%x1f%H` stdout. Fields are
// unit-separator (\x1f) delimited, one stash per line. `%gd` is the selector
// (stash@{N}) used to apply/pop/drop a specific stash; `%s` is its message (git's
// default "WIP on <branch>: …" unless the user named it); `%cr` a relative date.
// `%H` is the stash's identity: a selector is only a position, and moves on every push.
function parseStashList(stdout) {
  const stashes = [];
  for (const line of stdout.split('\n')) {
    if (!line) continue;
    const [ref, message, relDate, hash] = line.split('\x1f');
    stashes.push({ ref, message, relDate, hash });
  }
  return stashes;
}

// The index mode for a file being committed. The disk's executable bit is the truth
// where the filesystem has one; on Windows (and for a file that is gone) the mode
// already committed at HEAD is kept, so a script stays executable.
function blobMode({ headMode, diskMode, platform }) {
  if (platform !== 'win32' && diskMode != null) return diskMode & 0o100 ? '100755' : '100644';
  return headMode === '100755' ? '100755' : '100644';
}

// Sum `git diff --numstat` output into a per-diff total. Each line is
// "<added>\t<deleted>\t<path>"; a binary file reports "-\t-" (no line counts),
// but it is still a changed file, so it counts toward `files` while contributing
// 0 to additions/deletions. Used to badge the per-session Diff button.
function sumNumstat(stdout) {
  let additions = 0, deletions = 0, files = 0;
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const [add, del] = line.split('\t');
    files++;
    if (add !== '-') additions += parseInt(add, 10) || 0;
    if (del !== '-') deletions += parseInt(del, 10) || 0;
  }
  return { additions, deletions, files };
}

// Decide whether a FAILED `git pull --ff-only` failed *because the branches
// diverged* (a real merge is needed) rather than for an unrelated reason (no
// upstream, network, auth). Only the divergence case is something a Claude
// session can resolve, so it's the one the renderer offers to hand off. git's
// ff-only refusal reads "fatal: Not possible to fast-forward, aborting." and the
// reconcile hint mentions "divergent branches" — match either, case-insensitively.
function pullNeedsMerge(stderr) {
  return /not possible to fast-forward|diverg/i.test(stderr || '');
}

// A pull/merge git refused to START because uncommitted edits (or untracked files)
// touch files the incoming commits change. `--autostash` fixes this by stashing
// the edits, pulling, and re-applying them.
function pullBlockedByLocalChanges(output) {
  return /local changes to the following files would be overwritten|untracked working tree files would be overwritten|please commit your changes or stash them/i.test(output || '');
}

// Another git process (an agent, an editor) held .git/index.lock at that instant.
// The lock is transient, so the caller retries instead of surfacing the failure.
function isIndexLockError(output) {
  return /index\.lock['"]?: file exists|unable to create .*index\.lock/i.test(output || '');
}

// How a conflicted file can be settled without a human or Claude. 'theirs' takes
// the incoming version: lockfiles and binary media are regenerated or replaced
// wholesale, never hand-merged. 'union' keeps both sides' lines: append-style text
// (notes, ignore lists, logs) where each side only added entries. Anything else
// (source code, JSON, CSV) needs judgement, so it returns null and stays conflicted.
const TAKE_THEIRS_NAMES = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock|Pipfile\.lock|composer\.lock)$/;
const TAKE_THEIRS_EXTENSIONS = /\.(png|jpe?g|gif|webp|ico|mp4|mov|webm|mp3|wav|ogg|blend|glb|fbx|zip|pdf|ttf|otf|woff2?)$/i;
const UNION_EXTENSIONS = /\.(md|txt|jsonl)$|(^|\/)\.gitignore$/i;
function autoResolveStrategy(filePath) {
  if (TAKE_THEIRS_NAMES.test(filePath) || TAKE_THEIRS_EXTENSIONS.test(filePath)) return 'theirs';
  if (UNION_EXTENSIONS.test(filePath)) return 'union';
  return null;
}

// The push counterpart: a push the remote REJECTED because it has commits we don't
// (someone else pushed first). The fix is the same pull/merge/push a Claude session
// can do. git phrases this as "Updates were rejected … fetch first" / "non-fast-forward"
// / "tip of your current branch is behind". Auth/network/no-remote failures don't
// match, so those still surface as a plain error rather than a pointless merge offer.
function pushNeedsMerge(stderr) {
  return /fetch first|updates were rejected|non-fast-forward|behind its remote|tip of your current branch is behind/i.test(stderr || '');
}

// Decide whether a FAILED `git merge` stopped on content conflicts (it then sits
// mid-merge with conflict markers for the user to resolve) rather than refusing to
// start at all (e.g. uncommitted local edits the merge would overwrite). git prints
// "CONFLICT (content): …" per file and "Automatic merge failed" on stdout.
function mergeHitConflicts(output) {
  return /^CONFLICT \(|automatic merge failed/im.test(output || '');
}

// Build the branch selector's list from two `git for-each-ref` runs: `localOut`
// over refs/heads and `remoteOut` over refs/remotes. Local branches keep git's
// order (most-recent commit first); remote-tracking branches whose name has no
// local counterpart follow, so the selector can offer branches that only exist
// on the remote — checking one out makes a local tracking branch. `origin/HEAD`
// symbolic pointers are dropped, and two remotes carrying the same branch name
// collapse to one row. Each entry is { name, remote }: `remote:true` flags a
// remote-only branch (the full `origin/foo` name), which the renderer checks out
// by its short name and never offers to delete locally.
function parseBranches(localOut, remoteOut) {
  const split = (s) => (s || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const local = split(localOut);
  const localSet = new Set(local);
  const branches = local.map((name) => ({ name, remote: false }));
  const seenRemote = new Set();
  for (const ref of split(remoteOut)) {
    if (ref.endsWith('/HEAD')) continue;
    const short = ref.slice(ref.indexOf('/') + 1);
    if (localSet.has(short) || seenRemote.has(short)) continue;
    seenRemote.add(short);
    branches.push({ name: ref, remote: true });
  }
  return branches;
}

// Re-order the (committerdate-sorted) branch list by *most recently used* — the
// order branches were last checked out — from the HEAD reflog, so a branch you
// switch to often but rarely commit on (e.g. `main`) still surfaces near the top
// of the empty-search list. Reflog subjects (`%gs`) read
// "checkout: moving from <a> to <b>"; the `<b>`s in reflog order (newest first)
// give the recency ranking. Branches never checked out — or aged out of the
// reflog, and any remote-tracking rows — keep their incoming committerdate order
// behind the used ones (a stable sort on the original index). So the result is
// "latest used, then latest edited".
function orderBranchesByUsage(branches, reflogStdout) {
  const rank = new Map();
  for (const line of (reflogStdout || '').split('\n')) {
    const m = /^checkout: moving from .+ to (.+)$/.exec(line.trim());
    if (m && !rank.has(m[1])) rank.set(m[1], rank.size);
  }
  const rankOf = (b) => (rank.has(b.name) ? rank.get(b.name) : Infinity);
  return branches
    .map((b, i) => ({ b, i }))
    .sort((x, y) => (rankOf(x.b) - rankOf(y.b)) || (x.i - y.i))
    .map((e) => e.b);
}

// The first http(s) URL in a command's output. `gh pr create` prints the new PR's
// URL, but can precede it with progress chatter ("Creating pull request for…"), so
// the line position isn't fixed. Trailing punctuation is trimmed so a URL at the
// end of a sentence still round-trips. Empty string when there is none.
function firstUrl(text) {
  const m = /https?:\/\/\S+/.exec(text || '');
  return m ? m[0].replace(/[).,]+$/, '') : '';
}

// The .gitignore line for one changed file, or for every file sharing its
// extension. A single file is anchored with a leading `/` so it can't also match
// a same-named file in another folder; glob metacharacters in the name are
// escaped so `a[1].txt` means itself. Null when an extension rule makes no sense
// (no extension, or a dotfile like `.env` whose "extension" is its whole name).
function ignorePattern(file, byExtension) {
  const base = file.split('/').pop();
  if (byExtension) {
    const dot = base.lastIndexOf('.');
    if (dot <= 0 || dot === base.length - 1) return null;
    return '*' + escapeIgnoreGlob(base.slice(dot));
  }
  return '/' + escapeIgnoreGlob(file).replace(/ $/, '\\ ');
}

function escapeIgnoreGlob(text) {
  return text.replace(/[*?[\\]/g, '\\$&');
}

// The .gitignore text with `pattern` appended on its own line, or null when an
// identical line is already there. Keeps the file's own line endings and makes
// sure the new rule doesn't get glued onto an unterminated last line.
function appendIgnoreLine(text, pattern) {
  const eol = /\r\n/.test(text) ? '\r\n' : '\n';
  if (text.split(/\r?\n/).some((line) => line.trim() === pattern)) return null;
  const sep = text && !text.endsWith('\n') ? eol : '';
  return text + sep + pattern + eol;
}

// One line of `git blame --porcelain` output -> { hash, author, time, summary,
// uncommitted }, or null when the output holds no commit header. `time` is epoch
// milliseconds. A line that only exists in the working tree (or in the buffer
// passed with --contents) blames the all-zero hash; it's flagged `uncommitted` so
// the editor can say "not committed yet" instead of showing a fake author.
function parseBlamePorcelain(out) {
  const lines = String(out || '').split('\n');
  const header = /^([0-9a-f]{40}) \d+ \d+/.exec(lines[0] || '');
  if (!header) return null;
  const field = (name) => {
    const line = lines.find((l) => l.startsWith(name + ' '));
    return line ? line.slice(name.length + 1) : '';
  };
  const hash = header[1];
  return {
    hash,
    author: field('author'),
    time: (parseInt(field('author-time'), 10) || 0) * 1000,
    summary: field('summary'),
    uncommitted: /^0+$/.test(hash),
  };
}

// Models often return paths slightly off (quoted, "./"-prefixed, basename only) or skip/repeat
// a file. Map each path back to a real changed file, drop strays and duplicates, and put any
// unplaced files in a trailing commit so the plan always covers every file exactly once.
function reconcileSmartCommitPlan(rawCommits, files) {
  const known = new Set(files);
  const resolve = (raw) => {
    const cleaned = String(raw || '').trim().replace(/^[-*]\s+/, '').replace(/^["'`]+|["'`]+$/g, '').replace(/^\.\//, '');
    if (known.has(cleaned)) return cleaned;
    const suffixMatches = files.filter((file) => cleaned && (file.endsWith('/' + cleaned) || cleaned.endsWith('/' + file)));
    return suffixMatches.length === 1 ? suffixMatches[0] : null;
  };
  const placed = new Set();
  const commits = [];
  for (const group of Array.isArray(rawCommits) ? rawCommits : []) {
    const message = String(group?.message || '').trim().split('\n')[0].slice(0, 120);
    const groupFiles = [];
    for (const raw of Array.isArray(group?.files) ? group.files : []) {
      const file = resolve(raw);
      if (file && !placed.has(file)) { placed.add(file); groupFiles.push(file); }
    }
    if (message && groupFiles.length) commits.push({ message, files: groupFiles });
  }
  if (!commits.length) return null;
  const leftover = files.filter((file) => !placed.has(file));
  if (leftover.length) commits.push({ message: 'chore: update remaining files', files: leftover });
  return commits;
}

module.exports = { unquotePath, blobMode, reconcileSmartCommitPlan, parseBlamePorcelain, ignorePattern, appendIgnoreLine, CONFLICT, parsePorcelain, parsePorcelainV2, parseStatusBranch, parseLog, markPushed, markIncoming, filterCommits, pageCommits, parseStashList, sumNumstat, pullNeedsMerge, pullBlockedByLocalChanges, isIndexLockError, autoResolveStrategy, pushNeedsMerge, mergeHitConflicts, parseBranches, orderBranchesByUsage, firstUrl };
