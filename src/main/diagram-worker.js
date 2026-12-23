const { parentPort } = require('worker_threads');
const path = require('path');
const fs = require('fs');
const { shouldSkipDir } = require('./search-ignore');
const { QUERIES, langForPath, outlineLangForPath, flattenCaptures, fromCaptures, extractGdscript, extractOutline } = require('./diagram-extract');
const { addDescriptions, readmeIntro } = require('./diagram-comments');
const { buildGraph } = require('./diagram-lib');
const { collectFiles, topLevelParts, viewLevel } = require('./diagram-map');
const { findFindings } = require('./diagram-findings');
const { buildPlanPrompt, parsePlan, isUsablePlan, planDrift } = require('./diagram-plan');
const { layoutLevel } = require('./diagram-layout');
const { buildStory } = require('./change-story-lib');

// --- diagram panel (worker side) ---
// Parsing a whole project with tree-sitter and laying out a map of the result are
// CPU-bound and would stall PTY output and every other IPC
// if they ran on the main thread — so they run here, exactly like db-worker.js.
// diagram.js is the thin main-side proxy.
//
// State kept across calls, all keyed to one repo at a time:
//   parsers  loaded wasm grammars (loading one costs ~50ms, so never twice)
//   cache    per-file extraction keyed by path+mtime+size, so a refresh only
//            re-parses what actually changed on disk
//   files    the last index as per-file facts, so opening a part or coming back
//            up re-draws without reading a single file

const MAX_FILES = 4000;
const MAX_BYTES = 800 * 1024; // a single source file larger than this is generated, not written

let TS = null;
const parsers = new Map();   // lang -> { parser, query }
const cache = new Map();     // absPath -> { key, record }
let indexedRepo = null;
let indexedRecords = [];     // the per-file records of the last index
let files = null;            // collectFiles() of the last index
let folderNotes = new Map();  // folder ('' = the project) -> what its README says it is
let findings = [];
let warnings = [];

function wasmDir() {
  // Resolved from this file so it works in dev and inside an asar-packed build.
  return path.dirname(require.resolve('@repomix/tree-sitter-wasms/out/tree-sitter-python.wasm'));
}

async function ensureParser(lang) {
  if (parsers.has(lang)) return parsers.get(lang);
  if (!TS) {
    TS = require('web-tree-sitter');
    await TS.Parser.init();
  }
  const language = await TS.Language.load(path.join(wasmDir(), `tree-sitter-${lang}.wasm`));
  const parser = new TS.Parser();
  parser.setLanguage(language);
  const entry = { parser, query: new TS.Query(language, QUERIES[lang]) };
  parsers.set(lang, entry);
  return entry;
}

// Every file in the repo we know how to read, with the stat we cache on, and the
// READMEs and package.json files that say what a folder is for.
async function listSources(repo) {
  const out = [];
  const notes = [];
  async function walk(rel) {
    if (out.length >= MAX_FILES) return;
    let ents;
    try { ents = await fs.promises.readdir(path.join(repo, rel), { withFileTypes: true }); }
    catch { return; }
    for (const d of ents) {
      if (d.isDirectory() && shouldSkipDir(d.name)) continue;
      const childRel = rel ? rel + '/' + d.name : d.name;
      if (d.isDirectory()) { await walk(childRel); continue; }
      if (README.test(d.name) || d.name === 'package.json') notes.push({ dir: rel, name: d.name });
      const lang = langForPath(d.name) || outlineLangForPath(d.name);
      if (!lang || out.length >= MAX_FILES) continue;
      let st;
      try { st = await fs.promises.stat(path.join(repo, childRel)); } catch { continue; }
      if (st.size > MAX_BYTES) continue;
      out.push({ rel, path: childRel, lang, key: `${st.mtimeMs}:${st.size}` });
    }
  }
  await walk('');
  return { sources: out, notes };
}

const README = /^readme(\.(md|markdown|txt|rst))?$/i;

// What each folder says it is, from its README, else its package.json.
async function readFolderNotes(repo, notes) {
  const out = new Map();
  const readmesFirst = [...notes].sort((a, b) => README.test(b.name) - README.test(a.name));
  for (const { dir, name } of readmesFirst) {
    if (out.has(dir)) continue;
    let text;
    try { text = await fs.promises.readFile(path.join(repo, dir, name), 'utf8'); } catch { continue; }
    let about = '';
    if (README.test(name)) about = readmeIntro(text, dir ? {} : { max: 320, sentences: 2 });
    else try { about = String(JSON.parse(text).description || ''); } catch { /* not valid JSON right now */ }
    if (about) out.set(dir, about);
  }
  return out;
}

async function extractFile(repo, file, problems) {
  const abs = path.join(repo, file.path);
  let text;
  try { text = await fs.promises.readFile(abs, 'utf8'); }
  catch { return null; }
  const record = await extractText(file, text, problems);
  return record && addDescriptions(record, text);
}

async function extractText(file, text, problems) {
  if (file.lang === 'gdscript') return extractGdscript(file.path, text);
  if (!langForPath(file.path)) return extractOutline(file.path, file.lang, text);

  const { parser, query } = await ensureParser(file.lang);
  let tree = null;
  try {
    tree = parser.parse(text);
    if (!tree) throw new Error('parser returned no tree');
    return fromCaptures(file.path, file.lang, flattenCaptures(query.matches(tree.rootNode)), text);
  } catch (e) {
    problems.push(`${file.path}: ${e.message}`);
    return null;
  } finally {
    if (tree) tree.delete();
  }
}

// Parse (or reuse) every source file. `force` drops the per-file cache, which is
// what the panel's refresh button asks for. Resolves with the graph.
async function build(repo, { force = false } = {}) {
  if (force || repo !== indexedRepo) cache.clear();
  const { sources, notes } = await listSources(repo);
  const problems = [];
  const records = [];
  const langWarned = new Set();
  const seen = new Set();

  for (const file of sources) {
    const abs = path.join(repo, file.path);
    seen.add(abs);
    const hit = cache.get(abs);
    if (hit && hit.key === file.key) { if (hit.record) records.push(hit.record); continue; }
    let record = null;
    try {
      record = await extractFile(repo, file, problems);
    } catch (e) {
      // A grammar that fails to load takes out its whole language, not the run.
      if (!langWarned.has(file.lang)) {
        langWarned.add(file.lang);
        problems.push(`${file.lang}: grammar unavailable (${e.message})`);
      }
    }
    cache.set(abs, { key: file.key, record });
    if (record) records.push(record);
  }

  for (const key of cache.keys()) {
    if (!seen.has(key)) cache.delete(key);
  }

  if (sources.length >= MAX_FILES) problems.push(`Stopped at ${MAX_FILES} files — the project is larger than the diagram indexes.`);

  const graph = buildGraph(records);
  folderNotes = await readFolderNotes(repo, notes);
  files = collectFiles(graph);
  findings = findFindings(files);
  warnings = problems;
  indexedRepo = repo;
  indexedRecords = records;
}

const NOT_INDEXED = { ok: false, error: 'No project indexed yet' };

// Which top-level part each file belongs to, so a finding can point at the map.
function partOfFile(parts) {
  const owner = new Map();
  for (const part of parts) for (const p of part.paths) owner.set(p, part.id);
  return owner;
}

// Languages that make up much of the project but whose connections can't be read,
// so a map without arrows is not mistaken for a project without connections.
const UNLINKED_SHARE = 0.25;
const WEB_LANGS = new Set(['html', 'htm', 'css', 'scss', 'sass', 'less', 'vue', 'svelte', 'astro']);
function unlinkedLanguages() {
  const counts = new Map();
  for (const f of files.values()) if (!langForPath(f.path) && !WEB_LANGS.has(f.lang)) counts.set(f.lang, (counts.get(f.lang) || 0) + 1);
  return [...counts].filter(([, n]) => n >= files.size * UNLINKED_SHARE).map(([lang]) => `.${lang}`);
}

// One level of the map, laid out. Never reads the disk, which is what makes
// opening a part feel instant.
function map({ repo, path: drillPath, plan: savedPlan }) {
  if (!files || repo !== indexedRepo) return NOT_INDEXED;
  const plan = isUsablePlan(savedPlan) ? savedPlan : null;
  const parts = topLevelParts(files, plan);
  const level = viewLevel(files, parts, plan, drillPath, folderNotes);
  const owner = partOfFile(parts);
  return {
    ok: true,
    map: {
      ...layoutLevel(level),
      links: level.links,
      hiddenLinks: level.hiddenLinks,
      trail: level.trail,
      opened: level.opened,
      project: {
        files: files.size,
        lines: [...files.values()].reduce((sum, f) => sum + f.lines, 0),
        about: folderNotes.get('') || '',
        // One sentence per file that has a describing comment, for the file lists.
        notes: Object.fromEntries([...files.values()].filter((f) => f.about).map((f) => [f.path, f.about])),
        parts: parts.map((p) => ({ id: p.id, name: p.name || '', nameKey: p.nameKey, nameArg: p.nameArg, files: p.paths })),
        unlinkedLanguages: unlinkedLanguages(),
        findings: findings.map((f) => ({ ...f, partId: owner.get(f.files[0]) })),
        warnings,
      },
      plan: plan && { summary: plan.summary, flows: plan.flows, language: plan.language, createdAt: plan.createdAt, drift: planDrift(plan, files) },
    },
  };
}

// One agent's change as a story: the project graph with the changed files at
// their "before" text vs at their "after" text. Every other file comes from the
// (mtime-cached) index of the disk, so names resolve exactly as in the panel.
async function story({ repo, files: changedFiles }) {
  await build(repo);
  const changed = new Set(changedFiles.map((f) => f.path));
  const rest = indexedRecords.filter((r) => !changed.has(r.path));
  const problems = [];
  async function side(key) {
    const out = [];
    for (const f of changedFiles) {
      const lang = langForPath(f.path);
      if (!lang || f[key] == null) continue;
      try {
        const rec = await extractText({ path: f.path, lang }, f[key], problems);
        if (rec) out.push(rec);
      } catch (e) { problems.push(`${f.path}: ${e.message}`); }
    }
    return out;
  }
  const before = buildGraph([...rest, ...(await side('before'))]);
  const after = buildGraph([...rest, ...(await side('after'))]);
  return { ok: true, story: { ...buildStory(before, after, changedFiles), warnings: problems } };
}

const methods = {
  story,
  map,
  // Indexing and drawing are separate calls on purpose: `build` is the only one
  // that touches the disk.
  async build({ repo, force }) {
    await build(repo, { force });
    return { ok: true };
  },
  // The two halves of asking a model to describe the project. The call itself
  // happens on the main thread, which owns the accounts.
  planPrompt({ repo, ...about }) {
    if (!files || repo !== indexedRepo) return NOT_INDEXED;
    return { ok: true, prompt: buildPlanPrompt({ ...about, files }) };
  },
  parsePlan({ repo, raw, language }) {
    if (!files || repo !== indexedRepo) return NOT_INDEXED;
    return { ok: true, plan: parsePlan(raw, files, { language }) };
  },
  reset() {
    for (const { parser, query } of parsers.values()) {
      try { if (query && typeof query.delete === 'function') query.delete(); } catch { /* ignore */ }
      try { if (parser && typeof parser.delete === 'function') parser.delete(); } catch { /* ignore */ }
    }
    parsers.clear();
    cache.clear();
    indexedRepo = null;
    indexedRecords = [];
    files = null;
    folderNotes = new Map();
    findings = [];
    warnings = [];
    return { ok: true };
  },
};

parentPort.on('message', async ({ id, method, args }) => {
  let result;
  try {
    result = await methods[method](args);
  } catch (e) {
    result = { ok: false, error: e && e.message ? e.message : String(e) };
  }
  parentPort.postMessage({ id, result });
});
