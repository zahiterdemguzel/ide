const path = require('path');
const { Worker } = require('worker_threads');
const bridge = require('./remote-bridge');
const { getRepoPath, getMainRepoPath, onRepoChange } = require('./repo');
const { createCoalescer } = require('./concurrency');
const { readPlan, writePlan, askForPlan, projectAbout } = require('./diagram-explain');

// --- diagram panel (main side) ---
// Thin proxy over diagram-worker.js, which owns the tree-sitter grammars, the
// parse cache and the map layout. Same shape as db.js: the worker is spawned on
// the first call (a launch that never opens the panel pays nothing), requests
// are correlated by id, and a dead worker fails its in-flight calls instead of
// stranding the renderer.
//
// Three channels, because they cost very different things:
//   diagram-build    re-indexes the project (respecting the worker's mtime cache,
//                    or forcing a full re-parse). The only call that reads source.
//   diagram-map      one level of the map from the index already in memory — what
//                    opening a part needs, with no source read at all.
//   diagram-explain  asks a model to name and describe the parts. Costs the user's
//                    AI allowance, so it only ever runs because they asked for it.

const IDLE_TERMINATE_MS = 5 * 60 * 1000;

let worker = null;
let idleTimer = null;
let nextId = 1;
const pending = new Map(); // id -> resolve

function clearIdleTimer() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function scheduleIdleTerminate() {
  clearIdleTimer();
  if (!worker || pending.size > 0) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (pending.size === 0) stopDiagramWorker();
  }, IDLE_TERMINATE_MS);
  if (idleTimer.unref) idleTimer.unref();
}

function stopDiagramWorker() {
  clearIdleTimer();
  const w = worker;
  worker = null;
  for (const resolve of pending.values()) resolve({ ok: false, error: 'Diagram worker stopped' });
  pending.clear();
  if (w) {
    try { w.terminate(); } catch { /* already exited */ }
  }
}

function ensureWorker() {
  if (worker) return worker;
  const w = new Worker(path.join(__dirname, 'diagram-worker.js'));
  worker = w;
  w.on('message', ({ id, result }) => {
    const resolve = pending.get(id);
    if (resolve) { pending.delete(id); resolve(result); }
    if (pending.size === 0) scheduleIdleTerminate();
  });
  // Indexing a huge repo can exhaust the worker's heap. Fail the awaits and drop
  // the worker so the next request starts clean rather than hanging the panel.
  const fail = (why) => {
    if (worker !== w) return;
    clearIdleTimer();
    for (const resolve of pending.values()) resolve({ ok: false, error: `Diagram worker ${why}` });
    pending.clear();
    worker = null;
  };
  w.on('error', (err) => { console.error('[diagram worker]', err); fail('crashed'); });
  w.on('exit', (code) => { if (code !== 0) fail(`exited (${code})`); });
  return w;
}

function call(method, args) {
  clearIdleTimer();
  return new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    ensureWorker().postMessage({ id, method, args });
  });
}

// Opening the panel is itself a refresh, and the ⟳ button is another — so
// bursts are normal. Coalescing means an N-click burst costs at most two index
// passes while still guaranteeing every caller a result that reflects the disk
// at-or-after the moment it asked. A forced rebuild is tracked as a sticky flag
// rather than an argument, so a plain open that lands in the same burst as a ⟳
// still gets the fresh parse the ⟳ asked for.
let forceNext = false;
const coalescedBuild = createCoalescer(() => {
  const force = forceNext;
  forceNext = false;
  return call('build', { repo: getRepoPath(), force });
});

bridge.handle('diagram-build', (_e, opts) => {
  if (opts && opts.force) forceNext = true;
  return coalescedBuild();
});

// The worker forgets its index when it idles out or the project changes, so a map
// request that finds nothing indexes first.
async function mapOrBuild(args) {
  const first = await call('map', args);
  if (first.ok || !args.repo) return first;
  const built = await coalescedBuild();
  return built.ok ? call('map', args) : built;
}

// The plan belongs to the project, not to a worktree of it.
bridge.handle('diagram-map', (_e, opts) => {
  const drillPath = Array.isArray(opts && opts.path) ? opts.path.map(String) : [];
  return mapOrBuild({ repo: getRepoPath(), path: drillPath, plan: readPlan(getMainRepoPath()) });
});

let explaining = null; // one at a time: a second click joins the running request
async function explainProject(language) {
  const repo = getRepoPath();
  const project = getMainRepoPath();
  if (!repo) return { ok: false, reason: 'failed' };
  const built = await coalescedBuild();
  if (!built.ok) return { ok: false, reason: 'failed', error: built.error };
  const request = await call('planPrompt', { repo, language, ...projectAbout(repo) });
  if (!request.ok) return { ok: false, reason: 'failed', error: request.error };
  const answer = await askForPlan(request.prompt);
  if (!answer.ok) return answer;
  const parsed = await call('parsePlan', { repo, raw: answer.text, language });
  if (!parsed.ok) return { ok: false, reason: 'failed', error: parsed.error };
  if (!parsed.plan) return { ok: false, reason: 'unusable' };
  writePlan(project, parsed.plan);
  return { ok: true };
}

bridge.handle('diagram-explain', (_e, opts) => {
  const language = String((opts && opts.language) || 'English').slice(0, 40);
  explaining ||= explainProject(language)
    .catch((err) => ({ ok: false, reason: 'failed', error: err.message }))
    .finally(() => { explaining = null; });
  return explaining;
});

// Switching projects invalidates every parse — the next open re-indexes.
onRepoChange(() => { if (worker) call('reset', {}); });

// Structural replay of one agent's change (change-story.js gathers the files).
function diagramStory(files) {
  return call('story', { repo: getRepoPath(), files });
}

module.exports = { stopDiagramWorker, diagramStory };
