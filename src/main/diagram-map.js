// --- diagram: from code graph to a map people can read (pure) ---
// The Diagram panel is for someone who did not write (and will not read) the
// code. So nothing here draws classes or call graphs: files are grouped into a
// handful of PARTS, and a part opens into smaller groups until single files show.
//
//   collectFiles()  graph -> one fact sheet per file, with file-to-file links
//   topLevelParts() files -> the parts of the project, from the AI-written plan
//                   (diagram-plan.js) when there is one, else from the folders
//   viewLevel()     parts + a drill-in path -> the cards and arrows of one level
//
// Arrows always come from the code. The one exception is a link only the plan
// claims (a network call, an IPC message): it is kept but marked `inferred`.

const { dirOf, baseOf, TYPE_KINDS, CALLABLE_KINDS } = require('./diagram-lib');

const ROLES = ['ui', 'logic', 'server', 'data', 'shared', 'tooling', 'tests'];

// A person can hold about this many things in mind at once; everything below
// them is reached by opening one.
const TARGET_GROUPS = 7;
const MAX_GROUPS = 10;
const MAX_FILE_CARDS = 12;

// --- file facts ------------------------------------------------------------

const TEST_PATH = /(^|\/)(tests?|__tests__|specs?|e2e)\/|(^|\/)test_[^/]*\.py$|[._-](test|spec)\.\w+$|_test\.\w+$/i;
const isTestPath = (file) => TEST_PATH.test(file);

const ROLE_BY_FOLDER = {
  ui: ['ui', 'components', 'component', 'pages', 'views', 'screens', 'renderer', 'styles', 'css', 'layouts', 'widgets', 'frontend', 'client', 'mobile', 'web', 'public', 'templates'],
  server: ['server', 'api', 'routes', 'controllers', 'backend', 'endpoints', 'handlers', 'middleware'],
  data: ['db', 'database', 'data', 'models', 'schema', 'schemas', 'migrations', 'prisma', 'supabase', 'store', 'stores', 'entities', 'repositories'],
  shared: ['shared', 'common', 'utils', 'util', 'helpers', 'lib', 'libs', 'types', 'hooks', 'i18n', 'locales', 'constants'],
  tooling: ['scripts', 'tools', 'config', 'build', 'ci', '.github', '.vscode', 'deploy'],
};
const FOLDER_ROLE = new Map(Object.entries(ROLE_BY_FOLDER).flatMap(([role, names]) => names.map((n) => [n, role])));
const UI_EXTS = new Set(['tsx', 'jsx', 'html', 'htm', 'css', 'scss', 'sass', 'less', 'vue', 'svelte', 'astro']);
const DATA_EXTS = new Set(['sql', 'prisma']);

// What kind of work a file does, guessed from where it lives. The nearest folder
// wins: `ui/shared/x` is shared code that happens to sit under ui.
function roleOfPath(file) {
  if (isTestPath(file)) return 'tests';
  const ext = file.split('.').pop().toLowerCase();
  if (DATA_EXTS.has(ext)) return 'data';
  if (/\.config\.\w+$/.test(file)) return 'tooling';
  const folders = dirOf(file).toLowerCase().split('/').reverse();
  for (const folder of folders) if (FOLDER_ROLE.has(folder)) return FOLDER_ROLE.get(folder);
  return UI_EXTS.has(ext) ? 'ui' : 'logic';
}

const LINK_KINDS = new Set(['imports', 'calls', 'extends', 'implements', 'instantiates']);

// Every file as { path, name, about, lines, lang, role, symbols, out, in, eagerImports }.
// `out`/`in` map another file's path to how many times this one uses it / is used.
function collectFiles(graph) {
  const files = new Map();
  const nodeFile = new Map();
  for (const n of graph.nodes) {
    if (n.kind === 'module') {
      files.set(n.file, {
        path: n.file, name: n.name, about: n.about || '', lines: n.lines || 0, lang: n.lang, role: roleOfPath(n.file),
        symbols: [], out: new Map(), in: new Map(), eagerImports: new Set(),
      });
    }
    if (n.kind !== 'folder' && n.file) nodeFile.set(n.id, n.file);
  }
  for (const n of graph.nodes) {
    if (!TYPE_KINDS.has(n.kind) && !CALLABLE_KINDS.has(n.kind)) continue;
    const topLevel = n.parent === `m:${n.file}`;
    files.get(n.file)?.symbols.push({
      name: n.name, about: n.about || '', kind: n.kind, line: n.line, endLine: n.endLine, topLevel, hidden: n.visibility === 'private',
    });
  }
  for (const e of graph.edges) {
    if (!LINK_KINDS.has(e.kind)) continue;
    const from = files.get(nodeFile.get(e.from));
    const to = files.get(nodeFile.get(e.to));
    if (!from || !to || from === to) continue;
    from.out.set(to.path, (from.out.get(to.path) || 0) + e.count);
    to.in.set(from.path, (to.in.get(from.path) || 0) + e.count);
    if (e.kind === 'imports' && !e.lazy) from.eagerImports.add(to.path);
  }
  return files;
}

// --- grouping by folder ----------------------------------------------------
// A group is { id, paths, name } or { id, paths, nameKey, nameArg } when its name
// is a phrase the renderer has to translate.

// 'quick-prompts' / 'quickPrompts' / 'quick_prompts' -> 'Quick prompts'
function humanize(name) {
  const words = String(name).replace(/\.[a-z0-9]+$/i, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[\s._-]+/).filter(Boolean);
  if (!words.length) return String(name);
  const text = words.map((w) => (/^[A-Z0-9]{2,}$/.test(w) ? w : w.toLowerCase())).join(' ');
  return text[0].toUpperCase() + text.slice(1);
}

function commonDir(paths) {
  let common = dirOf(paths[0]);
  for (const p of paths) while (common && !p.startsWith(`${common}/`)) common = dirOf(common);
  return common;
}

const looseGroup = (dir, paths) => ({ id: `l:${dir}`, dir, paths, nameKey: 'diagram.group.loose', nameArg: baseOf(dir), settled: true });

// One group per subfolder of `dir`, plus one for the files directly inside it.
function byFolder(dir, paths) {
  const children = new Map();
  const loose = [];
  for (const p of paths) {
    const rel = dir ? p.slice(dir.length + 1) : p;
    const slash = rel.indexOf('/');
    if (slash < 0) { loose.push(p); continue; }
    const child = dir ? `${dir}/${rel.slice(0, slash)}` : rel.slice(0, slash);
    if (!children.has(child)) children.set(child, []);
    children.get(child).push(p);
  }
  const groups = [...children].map(([child, list]) => ({ id: `f:${child}`, dir: child, paths: list, name: humanize(baseOf(child)) }));
  if (loose.length) groups.push(looseGroup(dir, loose));
  return groups;
}

const MIN_CLUSTER = 3;
const nameStem = (file) => baseOf(file).replace(/([a-z])([A-Z])/g, '$1-$2').split(/[-_.]/)[0].toLowerCase();

// A flat folder has no subfolders to split on, but people (and agents) prefix
// related files: diagram-lib, diagram-map, diagram-worker.
function byNamePrefix(dir, paths) {
  const stems = new Map();
  for (const p of paths) {
    const stem = nameStem(p);
    if (!stems.has(stem)) stems.set(stem, []);
    stems.get(stem).push(p);
  }
  const groups = [];
  const loose = [];
  for (const [stem, list] of stems) {
    if (stem && list.length >= MIN_CLUSTER) groups.push({ id: `c:${dir}/${stem}`, dir, paths: list, name: humanize(stem), settled: true });
    else loose.push(...list);
  }
  if (loose.length) groups.push(looseGroup(dir, loose));
  return groups;
}

// Keep the biggest groups and fold the rest into one, so a level never overflows.
function capGroups(groups, dir, limit = MAX_GROUPS) {
  if (groups.length <= limit) return groups;
  const sorted = [...groups].sort((a, b) => b.paths.length - a.paths.length || a.id.localeCompare(b.id));
  const rest = sorted.slice(limit - 1).flatMap((g) => g.paths);
  return [...sorted.slice(0, limit - 1), { id: `o:${dir}`, dir, paths: rest, nameKey: 'diagram.group.rest', settled: true }];
}

function splitGroup(dir, paths) {
  const folders = byFolder(dir, paths);
  return folders.length > 1 ? folders : byNamePrefix(dir, paths);
}

// Split files into about TARGET_GROUPS groups: start from the folders, then keep
// opening the biggest one. A project whose code all sits in `src/` therefore
// shows what is inside src, not one box called "src".
const MIN_SPLIT = 3; // splitting into fewer pieces than this has no room to pay off
function groupByFolder(paths) {
  if (!paths.length) return [];
  const root = commonDir(paths);
  const groups = capGroups(splitGroup(root, paths), root);
  const worthSplitting = Math.max(MAX_FILE_CARDS, paths.length / TARGET_GROUPS);
  while (groups.length < TARGET_GROUPS) {
    const biggest = groups.filter((g) => !g.settled && g.paths.length > worthSplitting)
      .sort((a, b) => b.paths.length - a.paths.length)[0];
    if (!biggest) break;
    const dir = commonDir(biggest.paths);
    const room = MAX_GROUPS - (groups.length - 1);
    const children = room < MIN_SPLIT ? [] : capGroups(splitGroup(dir, biggest.paths), dir, room);
    if (children.length < 2) biggest.settled = true;
    else groups.splice(groups.indexOf(biggest), 1, ...children);
  }
  return nameApart(groups);
}

// Two folders called "components" need telling apart.
function nameApart(groups) {
  const uses = new Map();
  for (const g of groups) if (g.name) uses.set(g.name, (uses.get(g.name) || 0) + 1);
  return groups.map((g) => (uses.get(g.name) > 1 && dirOf(g.dir) ? { ...g, name: `${g.name} (${baseOf(dirOf(g.dir))})` } : g));
}

// --- top level: the plan, or the folders -----------------------------------

const MAX_WILDCARDS = 4;

// How precisely `pattern` names `file`; 0 = not at all. A pattern is a file, a
// folder ("src/api/"), or a path with `*` in it.
function patternScore(pattern, file) {
  if (pattern === file) return Infinity;
  if (pattern.includes('*')) {
    if (pattern.split('*').length - 1 > MAX_WILDCARDS) return 0;
    const source = pattern.split(/(\*+)/)
      .map((piece) => (piece.startsWith('**') ? '.*' : piece === '*' ? '[^/]*' : piece.replace(/[.+?^${}()|[\]\\]/g, '\\$&')))
      .join('');
    return new RegExp(`^${source}$`).test(file) ? pattern.length + 0.5 : 0;
  }
  const folder = pattern.endsWith('/') ? pattern : `${pattern}/`;
  return file.startsWith(folder) ? folder.length : 0;
}

const testsGroup = (paths) => ({ id: 'tests', paths, nameKey: 'diagram.group.tests', role: 'tests' });

function partsFromPlan(files, plan) {
  const parts = plan.parts.map((p) => ({ ...p, paths: [] }));
  const byId = new Map(parts.map((p) => [p.id, p]));
  const owner = new Map();
  const unplaced = [];
  for (const file of files.keys()) {
    let best = null;
    let bestScore = 0;
    for (const p of plan.parts) {
      for (const pattern of p.paths) {
        const score = patternScore(pattern, file);
        if (score > bestScore) { bestScore = score; best = p.id; }
      }
    }
    if (best) { owner.set(file, best); byId.get(best).paths.push(file); }
    else unplaced.push(file);
  }

  // A file written after the plan joins the part that owns its neighbours.
  const partOfDir = new Map();
  for (const [file, id] of owner) {
    for (let dir = dirOf(file); dir; dir = dirOf(dir)) {
      if (!partOfDir.has(dir)) partOfDir.set(dir, new Map());
      partOfDir.get(dir).set(id, (partOfDir.get(dir).get(id) || 0) + 1);
    }
  }
  const tests = [];
  const rest = [];
  for (const file of unplaced) {
    if (isTestPath(file)) { tests.push(file); continue; }
    let home = null;
    for (let dir = dirOf(file); dir && !home; dir = dirOf(dir)) {
      home = [...(partOfDir.get(dir) || [])].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
    }
    if (home) byId.get(home).paths.push(file);
    else rest.push(file);
  }
  const out = parts.filter((p) => p.paths.length);
  if (tests.length) out.push(testsGroup(tests));
  if (rest.length) out.push({ id: 'rest', paths: rest, nameKey: 'diagram.group.rest' });
  return out;
}

function topLevelParts(files, plan) {
  if (plan) return partsFromPlan(files, plan);
  const paths = [...files.keys()];
  const tests = paths.filter(isTestPath);
  const code = paths.filter((p) => !isTestPath(p));
  if (!code.length) return groupByFolder(tests);
  return [...groupByFolder(code), ...(tests.length ? [testsGroup(tests)] : [])];
}

// --- one level -------------------------------------------------------------

const fileCard = (path) => ({ id: `m:${path}`, kind: 'file', paths: [path] });
const usage = (file) => file.in.size + file.out.size;

// What a part shows when opened. Always makes progress: either single files, or
// at least two groups that are each smaller than what was opened.
function openGroup(files, group) {
  const { paths } = group;
  if (paths.length <= MAX_FILE_CARDS) return paths.map(fileCard);
  const groups = groupByFolder(paths);
  if (groups.length > 1) return groups.map((g) => (g.paths.length === 1 ? fileCard(g.paths[0]) : g));
  // Nothing to group on: the best-connected files, then the remainder.
  const ranked = [...paths].sort((a, b) => usage(files.get(b)) - usage(files.get(a)) || a.localeCompare(b));
  return [
    ...ranked.slice(0, MAX_FILE_CARDS - 1).map(fileCard),
    { id: `o:${commonDir(paths)}`, paths: ranked.slice(MAX_FILE_CARDS - 1), nameKey: 'diagram.group.rest' },
  ];
}

// A folder's own name is the best evidence of its role; else its files vote.
function roleOfGroup(files, { dir, paths, settled }) {
  const named = dir && !settled && FOLDER_ROLE.get(baseOf(dir).toLowerCase());
  if (named) return named;
  const votes = new Map();
  for (const p of paths) votes.set(files.get(p).role, (votes.get(files.get(p).role) || 0) + 1);
  return [...votes].sort((a, b) => b[1] - a[1])[0][0];
}

// The names worth showing for a file: what it offers, not its private helpers.
const MAX_ABILITIES = 14;
function abilitiesOf(file) {
  const open = file.symbols.filter((s) => !s.hidden && !/^(constructor|__\w+__|anonymous)$/.test(s.name));
  const top = open.filter((s) => s.topLevel);
  // A file that is one class says nothing by its class name alone; list its methods.
  const list = top.length > 1 ? top : open;
  return list.slice(0, MAX_ABILITIES).map((s) => ({ name: s.name, label: humanize(s.name), about: s.about, line: s.line }));
}

const UNTELLING_NAME = /^(index|__init__|main|mod)\./i;

// What the project itself says a group is: the folder's README, else the comment
// of the file that leads it (its index, or the one the folder or prefix is named
// after). Leftover groups have no such file, and just list what they hold.
const LEAD_STEMS = ['index', '__init__', 'main', 'mod', 'doc', 'app'];
const ABOUT_ITSELF = /\bentry[ -]?(point|file)?\b|\bbarrel\b|\bre-?exports?\b/i; // says what the file is, not the folder
function aboutGroup(files, group, folderNotes) {
  const isFolder = group.id.startsWith('f:');
  if (!isFolder && !group.id.startsWith('c:')) return '';
  if (isFolder && folderNotes.get(group.dir)) return folderNotes.get(group.dir);
  const own = isFolder ? baseOf(group.dir) : group.id.split('/').pop();
  const stems = isFolder ? [...LEAD_STEMS, own] : [own];
  for (const stem of stems) {
    const lead = group.paths.find((p) => dirOf(p) === group.dir && baseOf(p).replace(/\.[^.]+$/, '').toLowerCase() === stem.toLowerCase());
    if (lead && files.get(lead).about && !ABOUT_ITSELF.test(files.get(lead).about)) return files.get(lead).about;
  }
  return '';
}

function toCard(files, group, folderNotes) {
  const facts = group.paths.map((p) => files.get(p));
  const single = group.kind === 'file' ? facts[0] : null;
  const ranked = [...facts].sort((a, b) => usage(b) - usage(a) || a.path.localeCompare(b.path));
  return {
    id: group.id,
    kind: group.kind || 'group',
    name: single ? single.name : group.name || '',
    nameKey: group.nameKey, nameArg: group.nameArg,
    role: group.role || roleOfGroup(files, group),
    summary: group.summary || (single ? single.about : aboutGroup(files, group, folderNotes)),
    lines: facts.reduce((sum, f) => sum + f.lines, 0),
    files: ranked.map((f) => f.path),
    highlights: single ? [] : [...new Set(ranked.filter((f) => !UNTELLING_NAME.test(f.name)).map((f) => humanize(f.name)))].slice(0, 4),
    abilities: single ? abilitiesOf(single) : [],
    abilityCount: single ? single.symbols.length : 0,
  };
}

// Directed links between groups, strongest first: { from, to, count }.
function linkGroups(files, groups) {
  const owner = new Map();
  for (const g of groups) for (const p of g.paths) owner.set(p, g);
  const links = new Map();
  for (const [path, group] of owner) {
    for (const [target, count] of files.get(path).out) {
      const other = owner.get(target);
      if (!other || other === group) continue;
      // Tests touch everything by design; drawing that buries the real structure.
      if ((group.role === 'tests') !== (other.role === 'tests')) continue;
      const key = `${group.id}\n${other.id}`;
      if (!links.has(key)) links.set(key, { from: group.id, to: other.id, count: 0 });
      links.get(key).count += count;
    }
  }
  return [...links.values()].sort((a, b) => b.count - a.count || `${a.from}${a.to}`.localeCompare(`${b.from}${b.to}`));
}

const EDGES_PER_CARD = 1.4;
const TWO_WAY_SHARE = 0.25;

// The arrows worth drawing. Pairs that use each other become one arrow (two-headed
// when both directions matter), and past a budget only the strongest are kept —
// but every card keeps its strongest, so nothing connected looks isolated. What is
// left out is counted, and always listed in the details of a selected card.
function pickEdges(links, planLinks, cardIds) {
  const pairs = new Map();
  for (const l of links) {
    const key = [l.from, l.to].sort().join('\n');
    const seen = pairs.get(key);
    if (!seen) pairs.set(key, { ...l, back: 0 }); // links come strongest first, so this is the main direction
    else seen.back = l.count;
  }
  for (const p of planLinks) {
    if (!cardIds.has(p.from) || !cardIds.has(p.to)) continue;
    const key = [p.from, p.to].sort().join('\n');
    const seen = pairs.get(key);
    if (!seen) pairs.set(key, { from: p.from, to: p.to, count: 0, back: 0, label: p.label, inferred: true });
    // The label reads in one direction, so its arrow follows it. If the code mostly
    // points the other way, swapping the counts makes the arrow two-headed.
    else if (!seen.label) {
      const flipped = seen.from !== p.from;
      pairs.set(key, { ...seen, from: p.from, to: p.to, count: flipped ? seen.back : seen.count, back: flipped ? seen.count : seen.back, label: p.label });
    }
  }
  const all = [...pairs.values()];
  const budget = Math.max(3, Math.ceil(cardIds.size * EDGES_PER_CARD));
  const connected = new Set();
  const kept = [];
  const later = [];
  for (const e of [...all.filter((x) => x.label), ...all.filter((x) => !x.label)]) {
    if (e.label || !connected.has(e.from) || !connected.has(e.to)) {
      kept.push(e); connected.add(e.from); connected.add(e.to);
    } else later.push(e);
  }
  while (kept.length < budget && later.length) kept.push(later.shift());
  return {
    edges: kept.map(({ back, ...e }) => ({ ...e, label: e.label || '', both: back > 0 && back >= e.count * TWO_WAY_SHARE })),
    hiddenLinks: later.length,
  };
}

// The cards, arrows and breadcrumb for one drill-in path (a list of card ids). A
// path that no longer exists stops at the deepest level that still does.
function viewLevel(files, parts, plan, path = [], folderNotes = new Map()) {
  let groups = parts;
  const trail = [];
  let opened = null;
  for (const id of path) {
    const group = groups.find((g) => g.id === id && g.kind !== 'file');
    if (!group) break;
    trail.push({ id, name: group.name || '', nameKey: group.nameKey, nameArg: group.nameArg });
    groups = openGroup(files, group);
    opened = group;
  }
  const describe = (g) => ({ ...toCard(files, g, folderNotes), outside: trail.length ? outsideLinks(files, parts, g, trail[0].id) : [] });
  const cards = groups.map(describe);
  const links = linkGroups(files, groups);
  const planLinks = trail.length || !plan ? [] : plan.links;
  const { edges, hiddenLinks } = pickEdges(links, planLinks, new Set(cards.map((c) => c.id)));
  return { cards, links, edges, hiddenLinks, trail, opened: opened && describe(opened) };
}

// Which other parts of the project a card inside `homeId` works with.
function outsideLinks(files, parts, group, homeId) {
  const owner = new Map();
  for (const part of parts) if (part.id !== homeId && part.role !== 'tests') for (const p of part.paths) owner.set(p, part);
  const totals = new Map();
  for (const path of group.paths) {
    const file = files.get(path);
    for (const [other, count] of [...file.out, ...file.in]) {
      const part = owner.get(other);
      if (part) totals.set(part, (totals.get(part) || 0) + count);
    }
  }
  return [...totals].sort((a, b) => b[1] - a[1])
    .map(([part, count]) => ({ id: part.id, name: part.name || '', nameKey: part.nameKey, nameArg: part.nameArg, count }));
}

module.exports = {
  ROLES, isTestPath, roleOfPath, humanize, patternScore,
  collectFiles, groupByFolder, topLevelParts, openGroup, linkGroups, pickEdges, viewLevel,
};
