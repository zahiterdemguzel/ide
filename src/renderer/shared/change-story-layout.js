// --- change story: layout, per-step state, captions (pure) ---
// The story (built in the main process by change-story-lib.js) is a flat list of
// scene nodes plus an ordered list of steps. This module decides where every node
// sits and what is visible after step k; the player just paints that state and
// lets CSS transitions do the animating, so stepping backwards is free.

export const CARD_W = 260;
const CARD_HEAD = 34;
const CARD_PAD = 10;
const ITEM_GAP = 8;
const TYPE_HEAD = 26;
const ROW_H = 20;
const FN_H = 26;
const COL_GAP = 140;
const ROW_GAP = 36;

export const TYPE_KINDS = new Set(['class', 'interface', 'enum', 'struct']);
const CALLABLE_KINDS = new Set(['function', 'method', 'constructor']);

// Group scene nodes into file cards: changed files first (in the order the agent
// touched them), then the untouched files a new connection reaches, then the
// external/package box.
function cardsOf(story) {
  const changed = new Set(story.files.map((f) => f.path));
  const byFile = new Map();
  const cardFor = (file) => {
    const key = file || '';
    if (!byFile.has(key)) byFile.set(key, { file: key, changed: changed.has(key), items: [] });
    return byFile.get(key);
  };
  for (const f of story.files) cardFor(f.path);
  for (const n of story.nodes) if (n.kind !== 'module') cardFor(n.file);
  for (const n of story.nodes) if (n.kind === 'module') cardFor(n.file);
  const cards = [...byFile.values()];
  return [...cards.filter((c) => c.changed), ...cards.filter((c) => !c.changed && c.file), ...cards.filter((c) => !c.file)];
}

// Top-level boxes in a card, each with the member rows drawn inside it.
function cardItems(card, story) {
  const inScene = new Set(story.nodes.map((n) => n.id));
  const mine = story.nodes.filter((n) => n.kind !== 'module' && (n.file || '') === card.file);
  const top = mine.filter((n) => !n.parent || !inScene.has(n.parent)).sort(byLine);
  const children = (id) => mine.filter((n) => n.parent === id).sort(byLine);
  return top.map((n) => {
    const rows = [];
    const walk = (id, depth) => { for (const c of children(id)) { rows.push({ node: c, depth }); walk(c.id, depth + 1); } };
    walk(n.id, 0);
    return { node: n, rows };
  });
}

const byLine = (a, b) => (a.line || 0) - (b.line || 0) || a.id.localeCompare(b.id);

function itemHeight(item) {
  if (TYPE_KINDS.has(item.node.kind) || item.rows.length) return TYPE_HEAD + item.rows.length * ROW_H + (item.rows.length ? 6 : 0);
  return FN_H;
}

// Positions for every card, box and row. Changed files fill a masonry of up to
// three columns; the context they connect to sits in a column to the right, so
// most new connections read left to right.
export function layoutStory(story) {
  const cards = cardsOf(story);
  const boxes = new Map(); // node id -> { x, y, w, h, row }
  const placed = [];
  const changedCards = cards.filter((c) => c.changed);
  const contextCards = cards.filter((c) => !c.changed);
  const mainCols = Math.max(1, Math.min(3, Math.ceil(Math.sqrt(changedCards.length))));
  const ctxCols = contextCards.length ? (contextCards.length > 8 ? 2 : 1) : 0;
  const colY = new Array(mainCols + ctxCols).fill(0);

  const place = (card, cols) => {
    let col = cols[0];
    for (const c of cols) if (colY[c] < colY[col]) col = c;
    const x = col * (CARD_W + COL_GAP);
    const y = colY[col];
    const items = cardItems(card, story);
    let cy = y + CARD_HEAD;
    for (const item of items) {
      const h = itemHeight(item);
      const bx = x + CARD_PAD;
      const bw = CARD_W - CARD_PAD * 2;
      boxes.set(item.node.id, { x: bx, y: cy, w: bw, h, row: false });
      item.rows.forEach((r, i) => {
        const indent = 8 + r.depth * 12;
        boxes.set(r.node.id, { x: bx + indent, y: cy + TYPE_HEAD + i * ROW_H, w: bw - indent - 6, h: ROW_H, row: true });
      });
      cy += h + ITEM_GAP;
    }
    const h = Math.max(CARD_HEAD + 6, cy - y + (items.length ? CARD_PAD - ITEM_GAP : 0));
    const moduleNode = story.nodes.find((n) => n.kind === 'module' && n.file === card.file);
    const rect = { x, y, w: CARD_W, h };
    if (moduleNode) boxes.set(moduleNode.id, { ...rect, row: false, card: true });
    placed.push({ ...card, ...rect, id: moduleNode ? moduleNode.id : `card:${card.file}`, items });
    colY[col] = y + h + ROW_GAP;
  };

  const mainIdx = [...Array(mainCols).keys()];
  const ctxIdx = [...Array(ctxCols).keys()].map((i) => i + mainCols);
  for (const c of changedCards) place(c, mainIdx);
  for (const c of contextCards) place(c, ctxIdx.length ? ctxIdx : mainIdx);

  const width = Math.max(CARD_W, ...placed.map((c) => c.x + c.w));
  const height = Math.max(CARD_HEAD, ...placed.map((c) => c.y + c.h));
  return { cards: placed, boxes, width, height };
}

// A curved connector between two boxes, leaving and entering on the facing sides.
export function edgePath(a, b) {
  if (!a || !b) return '';
  const ay = a.y + Math.min(a.h, 40) / 2;
  const by = b.y + Math.min(b.h, 40) / 2;
  const sameColumn = Math.abs(a.x - b.x) < CARD_W / 2;
  if (sameColumn) {
    const x1 = a.x + a.w;
    const x2 = b.x + b.w;
    const bulge = Math.max(x1, x2) + 40 + Math.min(80, Math.abs(ay - by) / 4);
    return `M${x1},${ay} C${bulge},${ay} ${bulge},${by} ${x2},${by}`;
  }
  const rightward = b.x > a.x;
  const x1 = rightward ? a.x + a.w : a.x;
  const x2 = rightward ? b.x : b.x + b.w;
  const dx = Math.max(40, Math.abs(x2 - x1) / 2) * (rightward ? 1 : -1);
  return `M${x1},${ay} C${x1 + dx},${ay} ${x2 - dx},${by} ${x2},${by}`;
}

// What every node and edge looks like after the first `k` steps have played.
//   node/edge state: 'hidden' | 'shown' | 'new' | 'changed' | 'gone'
export function stateAt(story, k) {
  const nodes = new Map();
  const edges = new Map();
  for (const n of story.nodes) nodes.set(n.id, n.status === 'added' ? 'hidden' : 'shown');
  for (const e of story.edges) edges.set(e.id, e.status === 'added' ? 'hidden' : 'shown');
  const n = Math.max(0, Math.min(k, story.steps.length));
  for (let i = 0; i < n; i++) {
    const s = story.steps[i];
    if (s.kind === 'file-add' || s.kind === 'node-add') nodes.set(s.node, 'new');
    else if (s.kind === 'file-touch' || s.kind === 'node-modify') nodes.set(s.node, 'changed');
    else if (s.kind === 'file-remove' || s.kind === 'node-remove') nodes.set(s.node, 'gone');
    else if (s.kind === 'edge-add') edges.set(s.edge, 'new');
    else if (s.kind === 'edge-remove') edges.set(s.edge, 'gone');
  }
  // A connection can reach a symbol a later file adds; show its far end now
  // rather than drawing an arrow into nothing.
  for (const s of story.steps.slice(0, n)) {
    if (s.kind === 'edge-add') {
      for (const id of [s.from, s.to]) if (nodes.get(id) === 'hidden') nodes.set(id, 'shown');
    }
  }
  return { nodes, edges, current: n > 0 ? story.steps[n - 1] : null };
}

// The rectangle the camera should frame for a step.
export function stepFocus(step, boxes) {
  if (!step) return null;
  const rects = (step.edge ? [step.from, step.to] : [step.node]).map((id) => boxes.get(id)).filter(Boolean);
  if (!rects.length) return null;
  const x1 = Math.min(...rects.map((r) => r.x));
  const y1 = Math.min(...rects.map((r) => r.y));
  const x2 = Math.max(...rects.map((r) => r.x + r.w));
  const y2 = Math.max(...rects.map((r) => r.y + r.h));
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

// Transform that frames `rect` in a w×h viewport with some breathing room, never
// zooming in past `maxScale` (a single row would otherwise fill the screen).
export function frameRect(rect, w, h, { pad = 80, maxScale = 1.25, minScale = 0.15 } = {}) {
  if (!rect || !w || !h) return { scale: 1, x: 0, y: 0 };
  const scale = Math.max(minScale, Math.min(maxScale, (w - pad * 2) / Math.max(1, rect.w), (h - pad * 2) / Math.max(1, rect.h)));
  return {
    scale,
    x: w / 2 - (rect.x + rect.w / 2) * scale,
    y: h / 2 - (rect.y + rect.h / 2) * scale,
  };
}

export function displayName(node) {
  if (!node) return '';
  if (node.kind === 'module') return node.name;
  const name = node.qual || node.name;
  return CALLABLE_KINDS.has(node.kind) ? `${name}()` : name;
}

const fileName = (file) => (file ? file.split('/').pop() : '');

// i18n key + params for a step's caption; the caller runs them through t().
export function stepCaption(step, nodesById) {
  const node = nodesById.get(step.node);
  const kindKey = (n) => (n && TYPE_KINDS.has(n.kind) ? n.kind : n && n.kind === 'method' ? 'method' : n && n.kind === 'constructor' ? 'constructor' : 'function');
  switch (step.kind) {
    case 'file-add': return { key: 'story.step.fileAdd', params: { file: step.file } };
    case 'file-touch': return { key: 'story.step.fileTouch', params: { file: step.file } };
    case 'file-remove': return { key: 'story.step.fileRemove', params: { file: step.file } };
    case 'node-add': return { key: `story.step.add.${kindKey(node)}`, params: { name: displayName(node), file: fileName(node && node.file) } };
    case 'node-modify': return { key: 'story.step.modify', params: { name: displayName(node), file: fileName(node && node.file) } };
    case 'node-remove': return { key: 'story.step.remove', params: { name: displayName(node), file: fileName(node && node.file) } };
    case 'edge-add':
    case 'edge-remove': {
      const verb = step.kind === 'edge-add' ? 'add' : 'remove';
      return {
        key: `story.step.${verb}.${step.rel}`,
        params: { from: displayName(nodesById.get(step.from)), to: displayName(nodesById.get(step.to)) },
      };
    }
    default: return { key: step.kind, params: {} };
  }
}

export function fillParams(text, params) {
  return text.replace(/\{(\w+)\}/g, (token, name) => (Object.hasOwn(params, name) ? params[name] : token));
}
