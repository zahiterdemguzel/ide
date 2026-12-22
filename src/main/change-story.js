const fs = require('fs');
const path = require('path');
const bridge = require('./remote-bridge');
const { sessions, sessionCwd, guard } = require('./sessions');
const { sessionEntries, boundGit } = require('./session-commit');
const { diagramStory } = require('./diagram');
const { storyFileFromBlobs } = require('./change-story-files');

// --- change story (main side) ---
// Gathers one session's changed files as before/after text — the same entries the
// Diff dialog and Commit use, so the story never disagrees with the diff — and
// hands them to the diagram worker, which turns them into animation steps.

async function sharedTreeFiles(s, repoPath) {
  const g = boundGit(repoPath);
  const { entries } = await sessionEntries(s, repoPath);
  const files = [];
  for (const e of entries) {
    const head = await g(['show', `HEAD:${e.path}`]);
    files.push(storyFileFromBlobs(e.path, head.ok ? head.stdout : null, e.delete ? null : e.content));
  }
  return files;
}

// A worktree session owns its checkout, so its change is simply base..working tree.
async function worktreeFiles(s) {
  const g = boundGit(s.worktree);
  const mb = await g(['merge-base', s.baseBranch || 'HEAD', 'HEAD']);
  const base = mb.ok ? mb.stdout.trim() : '';
  if (!base) return [];
  await g(['add', '-A', '-N']);
  const names = await g(['diff', '--name-status', '--no-renames', base]);
  if (!names.ok) return [];
  const files = [];
  for (const line of names.stdout.split('\n')) {
    const [code, rel] = line.split('\t');
    if (!rel) continue;
    const head = code === 'A' ? { ok: false } : await g(['show', `${base}:${rel}`]);
    let after = null;
    if (code !== 'D') { try { after = fs.readFileSync(path.join(s.worktree, rel)); } catch { /* gone */ } }
    files.push(storyFileFromBlobs(rel, head.ok ? head.stdout : null, after));
  }
  return files;
}

bridge.handle('session-change-story', guard('building a change story', async (_e, id) => {
  const s = sessions.get(id);
  if (!s) return { ok: false, error: 'No such session' };
  const files = s.worktree && s.worktreeState === 'ready'
    ? await worktreeFiles(s)
    : await sharedTreeFiles(s, sessionCwd(s));
  if (!files.length) return { ok: true, story: null };
  return diagramStory(files);
}, { ok: false, error: 'Could not build the change story' }));
