// --- diagram: layout (pure) ---
// Places one level of the map (diagram-map.js viewLevel) and routes its arrows.
//
// A level has at most a dozen cards, and they have to be readable without zooming.
// A graph-layout engine turns a chain of parts into a long ladder; this uses a
// plain grid instead, which always fills the panel. Arrows run only through the
// corridors between rows and columns, so one can never pass over a card.
//
// Everything is deterministic and ignores how strong a link is, so while an agent
// works the cards stay put unless a connection appears or disappears.
//
// The card sizes live here only: the renderer draws at the size it is handed.

const CARD_SIZE = {
  group: { width: 250, height: 138 },
  file: { width: 210, height: 72 },
  describedFile: { width: 230, height: 128 }, // room for the sentence its comment gives
};

const LABEL_CHAR_WIDTH = 6.2;
const LABEL_PADDING = 14;
const LABEL_HEIGHT = 18;
const labelWidth = (edge) => (edge.label ? Math.ceil(edge.label.length * LABEL_CHAR_WIDTH + LABEL_PADDING) : 0);

const LANE = 14;               // distance between two arrows running side by side
const LABELLED_LANE = 24;      // the same, where labels sit on them
const CORRIDOR_PADDING = 20;   // room for the arrowhead before a card
const PANEL = { width: 1100, height: 760 }; // a typical panel, for choosing the shape
const MAX_COLUMNS = 5;

// --- placement -------------------------------------------------------------

const segmentsCross = (a, b, c, d) => {
  const side = (p, q, r) => Math.sign((q.col - p.col) * (r.row - p.row) - (q.row - p.row) * (r.col - p.col));
  return side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0;
};

// How hard an arrangement is to read: long arrows, arrows against the reading
// direction, and crossings cost; supporting parts are nudged to the bottom.
function placementCost(cells, cards, links, rows) {
  let cost = 0;
  for (const { from, to } of links) {
    const a = cells[from];
    const b = cells[to];
    const down = b.row - a.row;
    const across = Math.abs(b.col - a.col);
    cost += across + Math.abs(down) * 1.2;
    if (down < 0) cost += 0.8;
    if (Math.abs(down) > 1) cost += 1.5;
    if (!down && across > 1) cost += 1;
  }
  for (let i = 0; i < links.length; i++) {
    for (let j = i + 1; j < links.length; j++) {
      if (segmentsCross(cells[links[i].from], cells[links[i].to], cells[links[j].from], cells[links[j].to])) cost += 1.5;
    }
  }
  cards.forEach((card, i) => {
    if (card.role === 'tests' || card.role === 'tooling') cost += (rows - 1 - cells[i].row) * 0.6;
  });
  return cost;
}

// Start with whatever is used least on top, then keep making the best swap.
function placeCards(cards, links, columns) {
  const rows = Math.ceil(cards.length / columns);
  const spots = Array.from({ length: rows * columns }, (_, i) => ({ row: Math.floor(i / columns), col: i % columns }));
  const lead = cards.map(() => 0);
  for (const { from, to } of links) { lead[from]++; lead[to]--; }
  const order = cards.map((_, i) => i).sort((a, b) => lead[b] - lead[a] || a - b);
  const held = [...order, ...Array(spots.length - cards.length).fill(-1)]; // spot -> card, -1 = empty
  const cells = cards.map(() => null);
  const seat = (spot) => { if (held[spot] >= 0) cells[held[spot]] = spots[spot]; };
  const swap = (a, b) => { [held[a], held[b]] = [held[b], held[a]]; seat(a); seat(b); };
  held.forEach((_, spot) => seat(spot));

  let cost = placementCost(cells, cards, links, rows);
  for (;;) {
    let best = null;
    for (let a = 0; a < held.length; a++) {
      for (let b = a + 1; b < held.length; b++) {
        if (held[a] < 0 && held[b] < 0) continue;
        swap(a, b);
        const next = placementCost(cells, cards, links, rows);
        swap(a, b);
        if (next < cost - 1e-9 && (!best || next < best.cost - 1e-9)) best = { a, b, cost: next };
      }
    }
    if (!best) return { cells, rows, cost };
    swap(best.a, best.b);
    cost = best.cost;
  }
}

// --- routing ---------------------------------------------------------------

// Give overlapping spans different lanes. Mutates each item's `lane`; returns how
// many lanes were needed.
function assignLanes(items, gap) {
  const lanes = [];
  for (const item of [...items].sort((a, b) => a.start - b.start || a.end - b.end)) {
    let lane = lanes.findIndex((end) => end + gap <= item.start);
    if (lane < 0) lane = lanes.push(-Infinity) - 1;
    lanes[lane] = item.end;
    item.lane = lane;
  }
  return lanes.length;
}

function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
}

// Corridor r runs below row r; aisle c runs right of column c. A route is one of:
//   beside   neighbours in a row, nothing to write on it: straight across
//   single   one corridor: neighbouring rows, or the same row from below
//   double   two corridors joined by an aisle, for anything further apart
function planRoute(edge, a, b) {
  const label = labelWidth(edge);
  if (a.row === b.row) {
    if (Math.abs(a.col - b.col) === 1 && !label) return { kind: 'beside' };
    return { kind: 'single', corridors: [a.row], fromSide: 'bottom', toSide: 'bottom', label };
  }
  const down = b.row > a.row;
  const sides = down ? { fromSide: 'bottom', toSide: 'top' } : { fromSide: 'top', toSide: 'bottom' };
  const first = down ? a.row : a.row - 1;
  const last = down ? b.row - 1 : b.row;
  if (first === last) return { kind: 'single', corridors: [first], label, ...sides };
  return { kind: 'double', corridors: [first, last], aisle: b.col < a.col ? a.col - 1 : a.col, label, ...sides };
}

function arrange(cards, edges, links, columns, size) {
  const { cells, rows, cost } = placeCards(cards, links, columns);
  const routes = edges.map((edge, i) => ({ ...planRoute(edge, cells[links[i].from], cells[links[i].to]), ...links[i], index: i }));

  // Aisles first: how many arrows share one decides where the columns are.
  const doubles = routes.filter((r) => r.kind === 'double');
  const aisleWidth = Array(columns).fill(CORRIDOR_PADDING * 2 + LANE);
  for (const [aisle, group] of groupBy(doubles, (r) => r.aisle)) {
    const spans = group.map((r) => ({ route: r, start: Math.min(...r.corridors), end: Math.max(...r.corridors) }));
    const lanes = assignLanes(spans, 0.5);
    aisleWidth[aisle] = CORRIDOR_PADDING * 2 + lanes * LANE;
    for (const s of spans) s.route.aisleLane = s.lane;
  }
  aisleWidth[columns - 1] = doubles.some((r) => r.aisle === columns - 1) ? aisleWidth[columns - 1] : 0;
  const columnX = [];
  let width = 0;
  for (let c = 0; c < columns; c++) { columnX.push(width); width += size.width + aisleWidth[c]; }
  for (const r of doubles) r.aisleX = columnX[r.aisle] + size.width + CORRIDOR_PADDING + (r.aisleLane + 0.5) * LANE;

  // Ends on the same side of a card spread out, ordered by where they lead.
  const centerX = (i) => columnX[cells[i].col] + size.width / 2;
  const ends = routes.filter((r) => r.kind !== 'beside').flatMap((r) => [
    { route: r, end: 'fromX', card: r.from, side: r.fromSide, toward: r.aisleX ?? centerX(r.to) },
    { route: r, end: 'toX', card: r.to, side: r.toSide, toward: r.aisleX ?? centerX(r.from) },
  ]);
  for (const group of groupBy(ends, (e) => `${e.card}:${e.side}`).values()) {
    group.sort((a, b) => a.toward - b.toward || a.route.index - b.route.index);
    group.forEach((e, i) => { e.route[e.end] = columnX[cells[e.card].col] + (size.width * (i + 1)) / (group.length + 1); });
  }

  // Then the corridors: every horizontal run, widened to hold its label.
  const runs = [];
  for (const r of routes) {
    if (r.kind === 'beside') continue;
    const spans = r.kind === 'single' ? [[r.fromX, r.toX]] : [[r.fromX, r.aisleX], [r.aisleX, r.toX]];
    const longest = spans.length > 1 && Math.abs(spans[1][1] - spans[1][0]) > Math.abs(spans[0][1] - spans[0][0]) ? 1 : 0;
    r.runs = spans.map(([x1, x2], i) => {
      const label = i === longest ? r.label : 0;
      const middle = (x1 + x2) / 2;
      const run = { corridor: r.corridors[i], label, middle, start: Math.min(x1, x2, middle - label / 2), end: Math.max(x1, x2, middle + label / 2) };
      runs.push(run);
      return run;
    });
  }
  const corridorHeight = Array(rows).fill(CORRIDOR_PADDING * 2);
  for (const [corridor, group] of groupBy(runs, (r) => r.corridor)) {
    const lanes = assignLanes(group, LANE);
    const laneHeight = group.some((r) => r.label) ? LABELLED_LANE : LANE;
    corridorHeight[corridor] = CORRIDOR_PADDING * 2 + lanes * laneHeight;
    for (const r of group) r.offset = CORRIDOR_PADDING + (r.lane + 0.5) * laneHeight;
  }
  if (!runs.some((r) => r.corridor === rows - 1)) corridorHeight[rows - 1] = 0;
  const rowY = [];
  let height = 0;
  for (let r = 0; r < rows; r++) { rowY.push(height); height += size.height + corridorHeight[r]; }

  const left = Math.min(0, ...runs.map((r) => r.start));
  const right = Math.max(width, ...runs.map((r) => r.end));
  const at = (x, y) => ({ x: x - left, y });
  const runY = (run) => rowY[run.corridor] + size.height + run.offset;
  const edgeY = (card, side) => rowY[cells[card].row] + (side === 'bottom' ? size.height : 0);

  function pointsOf(r) {
    if (r.kind === 'beside') {
      const y = rowY[cells[r.from].row] + size.height / 2;
      const rightward = cells[r.to].col > cells[r.from].col;
      return [at(columnX[cells[r.from].col] + (rightward ? size.width : 0), y), at(columnX[cells[r.to].col] + (rightward ? 0 : size.width), y)];
    }
    const start = at(r.fromX, edgeY(r.from, r.fromSide));
    const end = at(r.toX, edgeY(r.to, r.toSide));
    const [first, second] = r.runs.map(runY);
    const bends = r.kind === 'single'
      ? [at(r.fromX, first), at(r.toX, first)]
      : [at(r.fromX, first), at(r.aisleX, first), at(r.aisleX, second), at(r.toX, second)];
    return r.kind === 'single' && r.fromX === r.toX ? [start, end] : [start, ...bends, end];
  }

  function labelBoxOf(r) {
    const run = r.label && r.runs.find((x) => x.label);
    if (!run) return null;
    return { ...at(run.middle - run.label / 2, runY(run) - LABEL_HEIGHT / 2), width: run.label, height: LABEL_HEIGHT };
  }

  return {
    cost,
    width: Math.ceil(right - left),
    height: Math.ceil(height),
    cards: cards.map((card, i) => ({ ...card, ...at(columnX[cells[i].col], rowY[cells[i].row]), ...size })),
    edges: edges.map((edge, i) => ({ ...edge, points: pointsOf(routes[i]), labelBox: labelBoxOf(routes[i]) })),
  };
}

// How large the map can be shown in the panel; 1 = full size.
const shownScale = ({ width, height }) => Math.min(PANEL.width / width, PANEL.height / height, 1);
const SAME_SCALE = 0.05; // below this difference in size, the tidier arrangement wins

// One size per level: groups need the most room, and files only as much as they say.
function sizeFor(cards) {
  if (cards.some((c) => c.kind !== 'file')) return CARD_SIZE.group;
  return cards.some((c) => c.summary) ? CARD_SIZE.describedFile : CARD_SIZE.file;
}

// { cards, edges } -> the same with positions, sizes and arrow points added.
function layoutLevel({ cards, edges }) {
  if (!cards.length) return { cards: [], edges: [], width: 0, height: 0 };
  const size = sizeFor(cards);
  const indexOf = new Map(cards.map((c, i) => [c.id, i]));
  const links = edges.map((e) => ({ from: indexOf.get(e.from), to: indexOf.get(e.to) }));
  let best = null;
  for (let columns = 1; columns <= Math.min(MAX_COLUMNS, cards.length); columns++) {
    const next = arrange(cards, edges, links, columns, size);
    const gain = best ? shownScale(next) - shownScale(best) : 1;
    if (gain > SAME_SCALE || (Math.abs(gain) <= SAME_SCALE && next.cost < best.cost)) best = next;
  }
  const { cost: _cost, ...layout } = best;
  return layout;
}

module.exports = { layoutLevel };
