import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fitTransform, zoomAt, centerOn, transformAttr, transformCss, edgePath, fitLabel,
  matchCards, changedFiles, cardChange, neighbourhood, fixRequest, explainRequest,
  MIN_SCALE, MAX_SCALE,
} from '../src/renderer/shared/diagram-view.js';

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);

// --- viewport --------------------------------------------------------------

test('fitTransform scales a large diagram down and centres it', () => {
  const t = fitTransform({ width: 1000, height: 500 }, 500, 500, 0);
  near(t.scale, 0.5);
  near(t.x, 0);
  near(t.y, 125);
});

test('fitTransform never magnifies past 1:1', () => {
  const t = fitTransform({ width: 100, height: 50 }, 1000, 1000, 0);
  assert.equal(t.scale, 1);
});

test('fitTransform survives an empty diagram', () => {
  assert.deepEqual(fitTransform({ width: 0, height: 0 }, 800, 600), { scale: 1, x: 0, y: 0 });
});

test('zoomAt clamps to the scale limits', () => {
  assert.equal(zoomAt({ scale: MAX_SCALE, x: 0, y: 0 }, 10, 0, 0).scale, MAX_SCALE);
  assert.equal(zoomAt({ scale: MIN_SCALE, x: 0, y: 0 }, 0.01, 0, 0).scale, MIN_SCALE);
});

test('centerOn puts a node rect in the middle of the viewport', () => {
  const t = centerOn({ scale: 2 }, { x: 100, y: 50, width: 40, height: 20 }, 800, 600);
  // the rect centre is (120, 60) in diagram space; at scale 2 that is (240,120)
  near(t.x, 400 - 240);
  near(t.y, 300 - 120);
  assert.equal(t.scale, 2);
});

test('transformAttr emits translate-then-scale, the order the SVG expects', () => {
  assert.equal(transformAttr({ x: 10, y: 20, scale: 1.5 }), 'translate(10 20) scale(1.5)');
});

// --- edges -----------------------------------------------------------------

test('edgePath draws a straight line for two points', () => {
  assert.equal(edgePath([{ x: 0, y: 0 }, { x: 10, y: 0 }]), 'M 0 0 L 10 0');
});

test('edgePath rounds each bend with a quadratic', () => {
  const d = edgePath([{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 50, y: 50 }], 6);
  assert.match(d, /^M 0 0 /);
  assert.match(d, /Q 50 0/, 'the corner point becomes the control point');
  assert.match(d, /L 50 50$/);
});

test('edgePath never rounds more than half a segment', () => {
  // Segments of length 4 with radius 6 would otherwise overshoot the corner.
  const d = edgePath([{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 4 }], 6);
  assert.match(d, /L 2 0 Q 4 0 4 2/);
});

test('edgePath is empty for a degenerate route', () => {
  assert.equal(edgePath([]), '');
  assert.equal(edgePath([{ x: 1, y: 1 }]), '');
  assert.equal(edgePath(undefined), '');
});

test('fitLabel truncates from the end, or from the start for paths', () => {
  assert.equal(fitLabel('short', 200), 'short');
  assert.equal(fitLabel('abcdefghij', 6.6 * 5), 'abcd…');
  assert.equal(fitLabel('abcdefghij', 6.6 * 5, 6.6, true), '…ghij');
  assert.equal(fitLabel('', 100), '');
  assert.equal(fitLabel(undefined, 100), '');
});

test('transformCss moves in pixels, then scales', () => {
  assert.equal(transformCss({ x: 5, y: -3, scale: 0.5 }), 'translate(5px, -3px) scale(0.5)');
});

// --- the map's cards -------------------------------------------------------

const card = (over) => ({ id: 'x', title: 'Cart', summary: '', files: ['src/cart.js'], abilities: [], ...over });

test('matchCards: null without a search; finds names, descriptions, files and abilities', () => {
  const cards = [card(), card({ id: 'y', title: 'Sign-in', summary: 'Lets people log in', files: ['src/auth.js'], abilities: [{ name: 'resetPassword', label: 'Reset password' }] })];
  assert.equal(matchCards(cards, '  '), null);
  assert.deepEqual([...matchCards(cards, 'cart')], ['x']);
  assert.deepEqual([...matchCards(cards, 'LOG IN')], ['y']);
  assert.deepEqual([...matchCards(cards, 'auth.js')], ['y']);
  assert.deepEqual([...matchCards(cards, 'reset p')], ['y']);
  assert.equal(matchCards(cards, 'zebra').size, 0);
});

test('changedFiles: merges staged and unstaged, and drops deleted files', () => {
  const status = { ok: true, staged: [{ status: 'A', file: 'a' }, { status: 'M', file: 'gone' }], unstaged: [{ status: 'M', file: 'a' }, { status: '?', file: 'b' }, { status: 'D', file: 'gone' }], conflicts: [{ status: 'UU', file: 'c' }] };
  assert.deepEqual([...changedFiles(status)], [['a', 'new'], ['b', 'new'], ['c', 'changed']]);
  assert.equal(changedFiles({ ok: false }).size, 0);
  assert.equal(changedFiles(null).size, 0);
});

test('cardChange: a card is new only when everything in it is', () => {
  const changed = new Map([['a', 'new'], ['b', 'changed']]);
  assert.deepEqual(cardChange(['a'], changed), { count: 1, isNew: true });
  assert.deepEqual(cardChange(['a', 'b'], changed), { count: 2, isNew: false });
  assert.deepEqual(cardChange(['z'], changed), { count: 0, isNew: false });
});

test('neighbourhood: the card and both directions of its links', () => {
  assert.deepEqual([...neighbourhood('b', [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }, { from: 'c', to: 'd' }])].sort(), ['a', 'b', 'c']);
});

test('requests to an agent name the files and protect behaviour', () => {
  assert.match(fixRequest({ kind: 'loop', files: ['a.js', 'b.js'] }), /- a\.js\n- b\.js[\s\S]*behaviour exactly the same/);
  assert.match(fixRequest({ kind: 'hugeFunction', files: ['a.js'], name: 'run', line: 4, value: 300 }), /run in a\.js \(line 4\)/);
  assert.match(fixRequest({ kind: 'hub', files: ['a.js'], value: 30 }), /Don't change its behaviour/);
  const request = explainRequest(card({ files: Array.from({ length: 30 }, (_, i) => `f${i}.js`) }));
  assert.match(request, /and 5 more files/);
  assert.match(request, /Don't change any files/);
});
