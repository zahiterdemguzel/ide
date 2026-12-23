const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { excludeGitDir } = require('../src/main/agy');

test('excludeGitDir: a worktree resolves to the project\'s shared git directory', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-agy-exclude-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const gitDir = path.join(root, '.git');
  const perTree = path.join(gitDir, 'worktrees', 'wt');
  const tree = path.join(root, 'wt');
  fs.mkdirSync(perTree, { recursive: true });
  fs.mkdirSync(tree);
  fs.writeFileSync(path.join(perTree, 'commondir'), '../..\n');
  fs.writeFileSync(path.join(tree, '.git'), `gitdir: ${perTree.split(path.sep).join('/')}\n`);
  assert.equal(excludeGitDir(root), gitDir);
  assert.equal(excludeGitDir(tree), gitDir);
  assert.equal(excludeGitDir(perTree), null);
});
