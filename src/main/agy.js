// The Google Antigravity CLI counterparts of codex.js's resolve/detect helpers.
// Like Codex, an agy session feeds no usage meter or Haiku features.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { mergeAgyHooks, withExcludeLine, HOOKS_DIR, HOOKS_FILE } = require('./agy-lib');

// node-pty on Windows doesn't search PATH, so resolve the full path once.
let agyCmd = null;
function resolveAgy() {
  if (agyCmd) return agyCmd;
  const finder = process.platform === 'win32' ? 'where' : 'which';
  agyCmd = new Promise((resolve) => {
    execFile(finder, ['agy'], { encoding: 'utf8' }, (err, stdout) => {
      const lines = err ? [] : stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const runnable = process.platform === 'win32'
        ? lines.find((l) => /\.(exe|cmd|bat)$/i.test(l)) || lines[0]
        : lines[0];
      resolve(runnable || 'agy');
    });
  });
  return agyCmd;
}

async function agyAvailable() {
  agyCmd = null; // re-probe PATH: the user may have just installed it
  const exe = await resolveAgy();
  return new Promise((resolve) => {
    const win32 = process.platform === 'win32';
    execFile(win32 ? `"${exe}"` : exe, ['--version'], { timeout: 10000, shell: win32 }, (err, stdout) => {
      if (err) return resolve({ installed: false, version: null });
      resolve({ installed: true, version: (stdout || '').trim() || null });
    });
  });
}

// agy loads hooks only from files, so a session's hooks live in the project's own
// `.agents/hooks.json` (see agy-lib.js). Existing user hooks are kept, and the file
// is hidden from git via `.git/info/exclude`.
function ensureAgyHooks(cwd) {
  const dir = path.join(cwd || os.homedir(), HOOKS_DIR);
  const file = path.join(dir, HOOKS_FILE);
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const merged = mergeAgyHooks(existing, process.platform);
  if (merged !== null) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, merged);
  }
  // Even when the file was already in place: a worktree is seeded with the project's copy.
  excludeFromGit(cwd);
}

// The git directory whose `info/exclude` applies to `cwd`, or null outside a repo.
// In a worktree `.git` is a file naming a per-worktree directory, and git reads the
// exclude list from the shared one that directory's `commondir` points to.
function excludeGitDir(cwd) {
  const dotGit = path.join(cwd, '.git');
  if (!fs.existsSync(dotGit)) return null;
  if (fs.statSync(dotGit).isDirectory()) return dotGit;
  const link = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'));
  if (!link) return null;
  const gitDir = path.resolve(cwd, link[1]);
  if (!fs.existsSync(gitDir)) return null;
  const common = path.join(gitDir, 'commondir');
  return fs.existsSync(common) ? path.resolve(gitDir, fs.readFileSync(common, 'utf8').trim()) : gitDir;
}

function excludeFromGit(cwd) {
  if (!cwd) return;
  const gitDir = excludeGitDir(cwd);
  if (!gitDir) return;
  const file = path.join(gitDir, 'info', 'exclude');
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const next = withExcludeLine(existing);
  if (next === null) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, next);
}

module.exports = { excludeGitDir, resolveAgy, agyAvailable, ensureAgyHooks };
