import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nothingToMerge } from '../src/renderer/shared/worktree-mark.js';

const worktree = '/repo/.claude/worktrees/x';

test('a worktree session main reports as settled has nothing to merge', () => {
  assert.equal(nothingToMerge({ worktree, diffStat: { files: 0, settled: true } }), true);
});

test('work merged into another branch is settled even though its fork-point diff is not empty', () => {
  assert.equal(nothingToMerge({ worktree, diffStat: { files: 3, settled: true } }), true);
});

test('unmerged work, an unknown stat and a failed stat all count as possibly unmerged', () => {
  assert.equal(nothingToMerge({ worktree, diffStat: { files: 2, settled: false } }), false);
  assert.equal(nothingToMerge({ worktree }), false);
  assert.equal(nothingToMerge({ worktree, diffStat: { files: 0 } }), false);
});

test('a session without a worktree is never settled', () => {
  assert.equal(nothingToMerge({ worktree: '', diffStat: { files: 0, settled: true } }), false);
  assert.equal(nothingToMerge(undefined), false);
});
