// Pure, DOM-free rule for a worktree session's "nothing to merge" state, shared
// by the row's branch glyph (gray vs accent) and the Merge button.

// True only when main has confirmed it. Until the first stat arrives, or when
// git could not answer, the session counts as possibly holding work: a gray mark
// must never hide something unmerged.
export function nothingToMerge(s) {
  return !!(s && s.worktree && s.diffStat && s.diffStat.settled);
}
