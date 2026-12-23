// Pure geometry and formatting for the Diagram panel. The DOM half lives in
// src/renderer/viewer/diagram/ — everything here is numbers and strings so it
// can be unit-tested without a browser.
//
// Coordinates: the layout arrives from the main process in *diagram space*
// (origin top-left, y down, one unit = one CSS pixel at zoom 1). Panning and
// zooming are one transform on the element that holds the whole drawing.

// The transform that fits a diagram of `size` into a viewport of `vw`x`vh`, with
// a margin, never magnifying past 1:1 (a two-box diagram blown up to fill a
// 4K panel looks broken, not helpful).
export function fitTransform(size, vw, vh, margin = 24) {
  const w = size.width || 0;
  const h = size.height || 0;
  if (!w || !h || !vw || !vh) return { scale: 1, x: 0, y: 0 };
  const scale = Math.min((vw - margin * 2) / w, (vh - margin * 2) / h, 1);
  return { scale, x: (vw - w * scale) / 2, y: (vh - h * scale) / 2 };
}

export const MIN_SCALE = 0.05;
export const MAX_SCALE = 4;

const clampScale = (s) => Math.max(MIN_SCALE, Math.min(MAX_SCALE, s));

// Zoom about a fixed point (the cursor), so the thing under the pointer stays
// under the pointer — the behaviour every map and canvas app has trained users
// to expect.
export function zoomAt(t, factor, px, py) {
  const scale = clampScale(t.scale * factor);
  const k = scale / t.scale;
  return { scale, x: px - (px - t.x) * k, y: py - (py - t.y) * k };
}

// The transform that puts `rect` (diagram space) in the middle of the viewport
// at the current scale — what "reveal this node" needs.
export function centerOn(t, rect, vw, vh) {
  return {
    scale: t.scale,
    x: vw / 2 - (rect.x + rect.width / 2) * t.scale,
    y: vh / 2 - (rect.y + rect.height / 2) * t.scale,
  };
}

export const transformAttr = (t) => `translate(${t.x} ${t.y}) scale(${t.scale})`;
export const transformCss = (t) => `translate(${t.x}px, ${t.y}px) scale(${t.scale})`;

// An SVG path through ELK's bend points. Corners are rounded by pulling the
// path in along both incident segments — orthogonal routes with hard 90° angles
// read as a circuit board, which fights the rest of the app's soft edges.
export function edgePath(points, radius = 6) {
  if (!points || points.length < 2) return '';
  if (points.length === 2) return `M ${round(points[0].x)} ${round(points[0].y)} L ${round(points[1].x)} ${round(points[1].y)}`;
  let d = `M ${round(points[0].x)} ${round(points[0].y)}`;
  for (let i = 1; i < points.length - 1; i++) {
    const prev = points[i - 1];
    const cur = points[i];
    const next = points[i + 1];
    const r = Math.min(radius, dist(prev, cur) / 2, dist(cur, next) / 2);
    const a = along(cur, prev, r);
    const b = along(cur, next, r);
    d += ` L ${round(a.x)} ${round(a.y)} Q ${round(cur.x)} ${round(cur.y)} ${round(b.x)} ${round(b.y)}`;
  }
  const last = points[points.length - 1];
  return d + ` L ${round(last.x)} ${round(last.y)}`;
}

const round = (n) => Math.round(n * 10) / 10;
const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);

// The point `r` away from `from`, heading towards `to`.
function along(from, to, r) {
  const d = dist(from, to);
  if (!d) return { x: from.x, y: from.y };
  return { x: from.x + ((to.x - from.x) / d) * r, y: from.y + ((to.y - from.y) / d) * r };
}

// Trim a label to fit a box of `width` at the given character width, keeping the
// end of a path (the distinctive part) rather than the start.
export function fitLabel(text, width, charW = 6.6, keepEnd = false) {
  const max = Math.max(1, Math.floor(width / charW));
  if (!text || text.length <= max) return text || '';
  return keepEnd ? '…' + text.slice(text.length - max + 1) : text.slice(0, max - 1) + '…';
}

// The ids of the cards a search matches, by name, description or any file inside
// them; null means "no search active", which is not the same as "no hits".
export function matchCards(cards, query) {
  const q = (query || '').trim().toLowerCase();
  if (!q) return null;
  const has = (text) => String(text || '').toLowerCase().includes(q);
  return new Set(cards
    .filter((c) => has(c.title) || has(c.summary) || c.files.some(has) || c.abilities.some((a) => has(a.name) || has(a.label)))
    .map((c) => c.id));
}

// Changed paths from `git status`: path -> 'new' | 'changed'. A deleted file is
// not on the map any more, so it has nothing to mark.
export function changedFiles(status) {
  const out = new Map();
  if (!status || !status.ok) return out;
  for (const { status: code, file } of [...status.staged, ...status.unstaged, ...status.conflicts]) {
    if (code === 'D') { out.delete(file); continue; }
    if (out.get(file) !== 'new') out.set(file, code === '?' || code === 'A' ? 'new' : 'changed');
  }
  return out;
}

// How much of a card changed: { count, isNew } — `isNew` when all of it is.
export function cardChange(files, changed) {
  const hits = files.filter((f) => changed.has(f));
  return { count: hits.length, isNew: hits.length > 0 && hits.length === files.length && hits.every((f) => changed.get(f) === 'new') };
}

// A card and everything it is directly connected to, for highlighting.
export function neighbourhood(id, links) {
  const ids = new Set([id]);
  for (const l of links) {
    if (l.from === id) ids.add(l.to);
    if (l.to === id) ids.add(l.from);
  }
  return ids;
}

// --- requests handed to an agent -------------------------------------------
// Written in English whatever the UI language: they are read by the agent.

const fileList = (files) => files.map((f) => `- ${f}`).join('\n');

const FIX_REQUESTS = {
  loop: (f) => `These files import each other in a circle, so none of them can be understood or changed on its own:\n${fileList(f.files)}\n\nUntangle the circle: move what they share into its own module or invert the weaker dependency.`,
  hugeFile: (f) => `${f.files[0]} has grown to ${f.value} lines and does too many jobs. Split it into smaller files that each have one clear purpose.`,
  hugeFunction: (f) => `The function ${f.name} in ${f.files[0]} (line ${f.line}) is ${f.value} lines long. Break it into smaller, well-named pieces.`,
  hub: (f) => `${f.value} other files depend on ${f.files[0]}, so any mistake in it spreads widely. Check that it has solid tests for the behaviour the others rely on, and add the missing ones. Don't change its behaviour.`,
};

export function fixRequest(finding) {
  const request = FIX_REQUESTS[finding.kind](finding);
  return finding.kind === 'hub' ? request
    : `${request} Keep the app's behaviour exactly the same, run the tests if there are any, and finish with a short plain-language summary of what you changed.`;
}

const MAX_LISTED_FILES = 25;
export function explainRequest(card) {
  const more = card.files.length - MAX_LISTED_FILES;
  return `Explain the "${card.title}" part of this project to me in plain language. I don't read code. Cover what it does for the user, how it works step by step, what it depends on, and anything risky or unfinished. Don't change any files.\n\nIt is made of:\n${fileList(card.files.slice(0, MAX_LISTED_FILES))}${more > 0 ? `\n- and ${more} more files next to these` : ''}`;
}
