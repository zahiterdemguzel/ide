const { ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const { getMainRepoPath } = require('./repo');
const { writeFileAtomic } = require('./atomic-write');
const { PROMPTS_FILE, normalizePrompts, parsePromptsFile, serializePrompts } = require('./quick-prompts-lib');

// The open project's quick prompts, kept in the project's own folder
// (.vscode/quick-prompts.json) rather than in the app's data. The project root (not
// the active worktree) is used so every worktree session shares one list.

const promptsFile = (project) => path.join(project, ...PROMPTS_FILE);

// `unreadable` = a file is there but can't be used; it must not be overwritten.
function readPrompts(project) {
  if (!project) return { project: null, exists: false, unreadable: false, prompts: [] };
  try {
    const prompts = parsePromptsFile(fs.readFileSync(promptsFile(project), 'utf8'));
    return { project, exists: true, unreadable: prompts === null, prompts: prompts || [] };
  } catch (err) {
    const exists = err.code !== 'ENOENT';
    return { project, exists, unreadable: exists, prompts: [] };
  }
}

// `project` is the one the renderer was editing: if another was opened meanwhile,
// the write is refused instead of landing in the wrong folder.
function savePrompts({ project, prompts, onlyIfMissing = false } = {}) {
  const current = readPrompts(getMainRepoPath());
  if (!current.project || project !== current.project || current.unreadable) return current;
  if (onlyIfMissing && current.exists) return current;
  const next = normalizePrompts(prompts);
  if (!next.length && !current.exists) return current;
  try {
    fs.mkdirSync(path.dirname(promptsFile(project)), { recursive: true });
    writeFileAtomic(promptsFile(project), serializePrompts(next));
    return { ...current, exists: true, prompts: next };
  } catch (err) {
    console.error('[quick-prompts] save failed:', err);
    return current;
  }
}

ipcMain.handle('quick-prompts-get', () => readPrompts(getMainRepoPath()));
ipcMain.handle('quick-prompts-save', (_e, args) => savePrompts(args));
