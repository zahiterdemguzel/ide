// --- change story (pure) ---
// Turns "the project before an agent's changes" and "the project after them"
// into an ordered list of structural steps — created this class, added this
// method, connected it to that function — which the renderer replays as an
// animated diagram. Both sides are full diagram graphs (diagram-lib buildGraph),
// so names resolve across files exactly the way the Diagram panel resolves them.
//
// Only what the change touched is kept: the changed files' added / removed /
// modified symbols, the types that contain them, and the far ends of every edge
// that was added or removed (as dimmed "context").

const STORY_EDGE_KINDS = new Set(['imports', 'extends', 'implements', 'calls', 'instantiates']);
const CALLABLE_KINDS = new Set(['function', 'method', 'constructor']);
const MAX_STEPS = 400;
const MAX_NODES = 220;

const edgeKey = (e) => `${e.from}|${e.kind}|${e.to}`;

// The source lines a symbol spans, whitespace-normalized so a re-indent alone is
// not reported as a change.
function bodyOf(text, node) {
  if (text == null || !node.line) return '';
  const lines = text.split(/\r?\n/);
  const end = node.endLine && node.endLine >= node.line ? node.endLine : node.line;
  return lines.slice(node.line - 1, end).map((l) => l.trim()).filter(Boolean).join('\n');
}

function isSymbol(node) {
  return node && node.kind !== 'folder' && node.kind !== 'module' && node.kind !== 'package' && node.kind !== 'external';
}

// Nodes and edges of one graph, indexed for diffing.
function indexGraph(graph) {
  const nodes = new Map(graph.nodes.map((n) => [n.id, n]));
  const edges = new Map();
  for (const e of graph.edges) if (STORY_EDGE_KINDS.has(e.kind)) edges.set(edgeKey(e), e);
  return { nodes, edges };
}

// What changed between the two graphs, restricted to the changed files.
//   files: [{ path, before: string|null, after: string|null, binary? }]
function diffGraphs(before, after, files) {
  const changed = new Set(files.map((f) => f.path));
  const textBefore = new Map(files.map((f) => [f.path, f.before]));
  const textAfter = new Map(files.map((f) => [f.path, f.after]));
  const b = indexGraph(before);
  const a = indexGraph(after);
  const inChanged = (n) => n && changed.has(n.file);

  const added = [];
  const removed = [];
  const modified = [];
  for (const n of a.nodes.values()) {
    if (!isSymbol(n) || !inChanged(n)) continue;
    const old = b.nodes.get(n.id);
    if (!old) { added.push(n); continue; }
    if (CALLABLE_KINDS.has(n.kind) && bodyOf(textBefore.get(n.file), old) !== bodyOf(textAfter.get(n.file), n)) modified.push(n);
  }
  for (const n of b.nodes.values()) {
    if (isSymbol(n) && inChanged(n) && !a.nodes.has(n.id)) removed.push(n);
  }

  const touches = (graph, e) => inChanged(graph.nodes.get(e.from)) || inChanged(graph.nodes.get(e.to));
  const addedEdges = [...a.edges.values()].filter((e) => !b.edges.has(edgeKey(e)) && touches(a, e));
  const removedEdges = [...b.edges.values()].filter((e) => !a.edges.has(edgeKey(e)) && touches(b, e));
  return { added, removed, modified, addedEdges, removedEdges, beforeNodes: b.nodes, afterNodes: a.nodes };
}

function fileStatus(f) {
  if (f.before == null && f.after != null) return 'added';
  if (f.before != null && f.after == null) return 'deleted';
  return f.binary ? 'binary' : 'modified';
}

const byLine = (x, y) => (x.line || 0) - (y.line || 0) || x.id.localeCompare(y.id);

// Order the diff into a narrative, one changed file at a time (in the order the
// agent first touched them): the file appears, then each new symbol in source
// order with the connections it makes right after it, then changed bodies, then
// any remaining new connections, then removals (children before parents, so a
// class empties before it goes).
function buildStory(before, after, files) {
  const d = diffGraphs(before, after, files);
  const scene = new Map(); // id -> scene node
  const status = new Map([
    ...d.added.map((n) => [n.id, 'added']),
    ...d.removed.map((n) => [n.id, 'removed']),
    ...d.modified.map((n) => [n.id, 'modified']),
  ]);
  const nodeOf = (id) => d.afterNodes.get(id) || d.beforeNodes.get(id);

  // A symbol needs its containing type in the scene to be drawn inside it.
  function include(id) {
    if (scene.has(id)) return;
    const n = nodeOf(id);
    if (!n || n.kind === 'folder') return;
    const parent = n.parent && isSymbol(nodeOf(n.parent)) ? n.parent : null;
    if (parent) include(parent);
    scene.set(id, {
      id, kind: n.kind, name: n.name, qual: n.qual || n.name, file: n.file || null,
      line: n.line || null, signature: n.signature || null, parent,
      status: status.get(id) || 'context',
    });
  }

  const steps = [];
  const usedEdges = new Set();
  const edgeId = (e) => edgeKey(e);
  const stepEdge = (e, kind) => {
    const key = `${kind}:${edgeId(e)}`;
    if (usedEdges.has(key)) return;
    usedEdges.add(key);
    include(e.from); include(e.to);
    steps.push({ kind, edge: edgeId(e), from: e.from, to: e.to, rel: e.kind });
  };
  const addedFrom = new Map();
  for (const e of d.addedEdges) {
    if (!addedFrom.has(e.from)) addedFrom.set(e.from, []);
    addedFrom.get(e.from).push(e);
  }
  const removedIds = new Set(d.removed.map((n) => n.id));

  for (const f of files) {
    const fstatus = fileStatus(f);
    const mid = `m:${f.path}`;
    include(mid);
    if (!scene.has(mid)) scene.set(mid, { id: mid, kind: 'module', name: f.path.split('/').pop(), qual: f.path, file: f.path, line: 1, parent: null, status: 'context' });
    const fileKind = { added: 'add', deleted: 'remove' }[fstatus] || 'touch';
    scene.get(mid).status = { add: 'added', remove: 'removed', touch: 'modified' }[fileKind];
    steps.push({ kind: `file-${fileKind}`, node: mid, file: f.path, binary: !!f.binary });

    const mine = (list) => list.filter((n) => n.file === f.path).sort(byLine);
    for (const n of mine(d.added)) {
      include(n.id);
      steps.push({ kind: 'node-add', node: n.id });
      for (const e of addedFrom.get(n.id) || []) stepEdge(e, 'edge-add');
    }
    for (const n of mine(d.modified)) {
      include(n.id);
      steps.push({ kind: 'node-modify', node: n.id });
      for (const e of addedFrom.get(n.id) || []) stepEdge(e, 'edge-add');
    }
    for (const e of d.addedEdges) {
      const from = nodeOf(e.from);
      if (from && from.file === f.path) stepEdge(e, 'edge-add');
    }
    // An edge that vanished along with one of its endpoints goes with the node.
    for (const e of d.removedEdges) {
      const from = nodeOf(e.from);
      if (from && from.file === f.path && !removedIds.has(e.from) && !removedIds.has(e.to)) stepEdge(e, 'edge-remove');
    }
    const gone = mine(d.removed).sort((x, y) => depth(y, nodeOf) - depth(x, nodeOf) || byLine(x, y));
    for (const n of gone) {
      include(n.id);
      steps.push({ kind: 'node-remove', node: n.id });
    }
  }
  // New connections made from an untouched file — a name that now resolves to
  // something this change created.
  for (const e of d.addedEdges) stepEdge(e, 'edge-add');

  const edges = [];
  const seenEdge = new Set();
  for (const s of steps) {
    if (!s.edge || seenEdge.has(s.edge)) continue;
    seenEdge.add(s.edge);
    edges.push({ id: s.edge, from: s.from, to: s.to, kind: s.rel, status: s.kind === 'edge-add' ? 'added' : 'removed' });
  }

  const truncated = steps.length > MAX_STEPS || scene.size > MAX_NODES;
  return {
    files: files.map((f) => ({ path: f.path, status: fileStatus(f) })),
    nodes: [...scene.values()].slice(0, MAX_NODES),
    edges,
    steps: steps.slice(0, MAX_STEPS),
    truncated,
    summary: summarize(d, files),
  };
}

function depth(node, nodeOf) {
  let n = 0;
  let cur = node;
  while (cur && cur.parent && n < 20) { cur = nodeOf(cur.parent); n++; }
  return n;
}

function summarize(d, files) {
  const count = (list, kinds) => list.filter((n) => kinds.includes(n.kind)).length;
  const TYPE = ['class', 'interface', 'enum', 'struct'];
  const FN = ['function', 'method', 'constructor'];
  return {
    files: files.length,
    typesAdded: count(d.added, TYPE),
    functionsAdded: count(d.added, FN),
    functionsChanged: d.modified.length,
    removed: d.removed.length,
    connections: d.addedEdges.length,
  };
}

module.exports = { buildStory, diffGraphs, bodyOf, fileStatus };
