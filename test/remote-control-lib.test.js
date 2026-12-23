const { test } = require('node:test');
const assert = require('node:assert');
const {
  clampCaptureSize, clampFps, clampQuality, keyCandidates, normalizeMods,
  toControlOps, normalizeCursor, clampRegion, regionSourceSize, cropRect, injectionSpace, enqueueControlOp, trackHeldButtons, releaseOps,
  MIN_CAP, MAX_CAP, DEFAULT_FPS, DEFAULT_QUALITY, MAX_TEXT,
} = require('../src/main/remote-control-lib');

const W = 2560; const H = 1600;

test('clampCaptureSize bounds and defaults garbage', () => {
  assert.deepEqual(clampCaptureSize({ width: 480, height: 300 }), { width: 480, height: 300 });
  assert.deepEqual(clampCaptureSize({ width: 9999, height: -5 }), { width: MAX_CAP, height: MIN_CAP });
  assert.deepEqual(clampCaptureSize(null), { width: MIN_CAP, height: MIN_CAP });
  assert.deepEqual(clampCaptureSize({ width: 'x', height: NaN }), { width: MIN_CAP, height: MIN_CAP });
});

test('clampFps and clampQuality clamp and default', () => {
  assert.equal(clampFps(3), 3);
  assert.equal(clampFps(100), 10);
  assert.equal(clampFps(undefined), DEFAULT_FPS);
  assert.equal(clampQuality(55), 55);
  assert.equal(clampQuality(5), 20);
  assert.equal(clampQuality('nope'), DEFAULT_QUALITY);
});

test('keyCandidates knows nav keys, letters, digits, F-keys, modifiers', () => {
  assert.deepEqual(keyCandidates('up'), ['Up']);
  assert.deepEqual(keyCandidates('Enter'), ['Enter', 'Return']);
  assert.deepEqual(keyCandidates('meta'), ['LeftSuper', 'LeftWin', 'LeftCmd']);
  assert.deepEqual(keyCandidates('a'), ['A']);
  assert.deepEqual(keyCandidates('7'), ['Num7', 'Digit7']);
  assert.deepEqual(keyCandidates('f5'), ['F5']);
  assert.equal(keyCandidates('nonsense'), null);
  assert.equal(keyCandidates(42), null);
});

test('normalizeMods keeps canonical order and drops unknowns', () => {
  assert.deepEqual(normalizeMods(['shift', 'CTRL', 'bogus']), ['ctrl', 'shift']);
  assert.deepEqual(normalizeMods(['meta']), ['meta']);
  assert.deepEqual(normalizeMods('ctrl'), []);
  assert.deepEqual(normalizeMods(null), []);
});

test('move maps normalized coords to clamped screen px', () => {
  assert.deepEqual(toControlOps({ k: 'move', x: 0.5, y: 0.5 }, W, H), [{ op: 'move', x: 1280, y: 800 }]);
  // 1.0 lands on the last pixel, not one past it
  assert.deepEqual(toControlOps({ k: 'move', x: 1, y: 1 }, W, H), [{ op: 'move', x: W - 1, y: H - 1 }]);
  assert.deepEqual(toControlOps({ k: 'move', x: 1.2, y: 0.5 }, W, H), []);
  assert.deepEqual(toControlOps({ k: 'move', x: NaN, y: 0 }, W, H), []);
});

test('tap moves then clicks; honours button, double and mods', () => {
  assert.deepEqual(toControlOps({ k: 'tap', x: 0, y: 0 }, W, H), [
    { op: 'move', x: 0, y: 0 },
    { op: 'click', button: 'left', count: 1, mods: [] },
  ]);
  const ops = toControlOps({ k: 'tap', x: 0.5, y: 0.5, button: 'right', double: true, mods: ['ctrl'] }, W, H);
  assert.deepEqual(ops[1], { op: 'click', button: 'right', count: 2, mods: ['ctrl'] });
  // unknown button falls back to left rather than being dropped
  assert.equal(toControlOps({ k: 'tap', x: 0.5, y: 0.5, button: 'x1' }, W, H)[1].button, 'left');
});

test('down/up press and release, with optional move', () => {
  assert.deepEqual(toControlOps({ k: 'down', x: 0.25, y: 0.25 }, W, H), [
    { op: 'move', x: 640, y: 400 },
    { op: 'button-down', button: 'left' },
  ]);
  assert.deepEqual(toControlOps({ k: 'up' }, W, H), [{ op: 'button-up', button: 'left' }]);
});

test('scroll rounds deltas and drops empty or malformed scrolls', () => {
  assert.deepEqual(toControlOps({ k: 'scroll', dx: 0, dy: -12.6 }, W, H), [{ op: 'scroll', dx: 0, dy: -13 }]);
  assert.deepEqual(toControlOps({ k: 'scroll', dx: 0, dy: 0 }, W, H), []);
  assert.deepEqual(toControlOps({ k: 'scroll', dx: 'x', dy: 3 }, W, H), []);
});

test('key becomes a combo of mods then key; unknown key drops', () => {
  assert.deepEqual(toControlOps({ k: 'key', key: 'Up' }, W, H), [{ op: 'combo', keys: ['up'] }]);
  assert.deepEqual(toControlOps({ k: 'key', key: 'c', mods: ['meta', 'shift'] }, W, H), [
    { op: 'combo', keys: ['shift', 'meta', 'c'] },
  ]);
  assert.deepEqual(toControlOps({ k: 'key', key: 'wat' }, W, H), []);
});

test('text types plainly, but a single modified char is a combo', () => {
  assert.deepEqual(toControlOps({ k: 'text', text: 'hello' }, W, H), [{ op: 'type', text: 'hello' }]);
  assert.deepEqual(toControlOps({ k: 'text', text: 'c', mods: ['ctrl'] }, W, H), [
    { op: 'combo', keys: ['ctrl', 'c'] },
  ]);
  // a modified char with no key mapping still types rather than vanishing
  assert.deepEqual(toControlOps({ k: 'text', text: '@', mods: ['ctrl'] }, W, H), [{ op: 'type', text: '@' }]);
  assert.equal(toControlOps({ k: 'text', text: 'x'.repeat(MAX_TEXT + 5) }, W, H)[0].text.length, MAX_TEXT);
  assert.deepEqual(toControlOps({ k: 'text', text: '' }, W, H), []);
});

test('garbage items map to nothing', () => {
  assert.deepEqual(toControlOps(null, W, H), []);
  assert.deepEqual(toControlOps({ k: 'explode' }, W, H), []);
  assert.deepEqual(toControlOps('tap', W, H), []);
});

test('normalizeCursor maps into 0..1 and nulls outside the display', () => {
  const b = { x: 0, y: 0, width: 1280, height: 800 };
  assert.deepEqual(normalizeCursor({ x: 640, y: 400 }, b), { cx: 0.5, cy: 0.5 });
  assert.equal(normalizeCursor({ x: -10, y: 400 }, b), null);
  assert.equal(normalizeCursor({ x: 1281, y: 400 }, b), null);
  // a secondary display offset still normalizes against its own bounds
  assert.deepEqual(normalizeCursor({ x: 1920 + 960, y: 540 }, { x: 1920, y: 0, width: 1920, height: 1080 }), { cx: 0.5, cy: 0.5 });
  assert.equal(normalizeCursor({ x: 5, y: 5 }, null), null);
});

test('clampRegion clamps into 0..1, collapses full/invalid to null', () => {
  assert.deepEqual(clampRegion({ x: 0.25, y: 0.25, w: 0.5, h: 0.5 }), { x: 0.25, y: 0.25, w: 0.5, h: 0.5 });
  // out-of-bounds origin slides back so the rect stays inside the screen
  assert.deepEqual(clampRegion({ x: 0.9, y: -0.2, w: 0.5, h: 0.5 }), { x: 0.5, y: 0, w: 0.5, h: 0.5 });
  // near-full rect (float drift from the phone) is just full screen
  assert.equal(clampRegion({ x: 0, y: 0.001, w: 0.999, h: 0.998 }), null);
  assert.equal(clampRegion(null), null);
  assert.equal(clampRegion({ x: 0.1, y: 0.1, w: NaN, h: 0.5 }), null);
  // tiny rect grows to the minimum size instead of a degenerate capture
  const tiny = clampRegion({ x: 0.5, y: 0.5, w: 0.001, h: 0.001 });
  assert.ok(tiny.w >= 0.02 && tiny.h >= 0.02);
});

test('regionSourceSize scales the full-screen capture so the crop hits the requested width, capped at native', () => {
  const cap = { width: 640, height: 400 };
  const screen = { w: 2560, h: 1600 };
  // half-width region: source is 2x the requested width, aspect kept
  assert.deepEqual(regionSourceSize({ x: 0, y: 0, w: 0.5, h: 0.5 }, cap, screen), { width: 1280, height: 800 });
  // deep zoom would exceed native px — capped at the screen itself
  assert.deepEqual(regionSourceSize({ x: 0, y: 0, w: 0.1, h: 0.1 }, cap, screen), { width: 2560, height: 1600 });
  assert.equal(regionSourceSize(null, cap, screen), null);
  assert.equal(regionSourceSize({ x: 0, y: 0, w: 0.5, h: 0.5 }, cap, { w: 0, h: 0 }), null);
});

test('cropRect maps a region to integer pixels inside the image', () => {
  assert.deepEqual(cropRect({ x: 0.25, y: 0.5, w: 0.5, h: 0.25 }, 1280, 800),
    { x: 320, y: 400, width: 640, height: 200 });
  // rounding can push the rect past the edge — it slides back in bounds
  const r = cropRect({ x: 0.667, y: 0.667, w: 0.334, h: 0.334 }, 999, 777);
  assert.ok(r.x + r.width <= 999 && r.y + r.height <= 777);
  assert.ok(r.width >= 1 && r.height >= 1);
});

test('injectionSpace uses logical points on macOS and physical px elsewhere', () => {
  const retina = { bounds: { x: 1728, y: 0, width: 1728, height: 1117 }, scaleFactor: 2 };
  assert.deepEqual(injectionSpace(retina, 'darwin'),
    { origin: { x: 1728, y: 0 }, size: { w: 1728, h: 1117 } });
  assert.deepEqual(injectionSpace(retina, 'win32'),
    { origin: { x: 3456, y: 0 }, size: { w: 3456, h: 2234 } });
});

test('enqueueControlOp collapses consecutive moves', () => {
  const queue = [];
  const skipped = new Map();
  enqueueControlOp(queue, { op: 'move', x: 1, y: 1 }, 4, skipped);
  enqueueControlOp(queue, { op: 'move', x: 2, y: 2 }, 4, skipped);
  assert.deepEqual(queue, [{ op: 'move', x: 2, y: 2 }]);
});

test('enqueueControlOp drops moves, then scrolls, before anything paired', () => {
  const queue = [
    { op: 'button-down', button: 'left' }, { op: 'scroll', dy: 1, dx: 0 },
    { op: 'move', x: 0, y: 0 }, { op: 'button-up', button: 'left' },
  ];
  const skipped = new Map();
  enqueueControlOp(queue, { op: 'click', button: 'left' }, 4, skipped);
  assert.deepEqual(queue.map((o) => o.op), ['button-down', 'scroll', 'button-up', 'click']);
  enqueueControlOp(queue, { op: 'type', text: 'a' }, 4, skipped);
  assert.deepEqual(queue.map((o) => o.op), ['button-down', 'button-up', 'click', 'type']);
});

test('enqueueControlOp never splits a press from its release when full of pairs', () => {
  const pair = (button) => [{ op: 'button-down', button }, { op: 'button-up', button }];
  const queue = [...pair('left'), ...pair('right')];
  const skipped = new Map();
  // A press that can't fit is refused, and so is its matching release later.
  assert.equal(enqueueControlOp(queue, { op: 'button-down', button: 'middle' }, 4, skipped), false);
  assert.equal(enqueueControlOp(queue, { op: 'button-up', button: 'middle' }, 4, skipped), false);
  assert.equal(queue.length, 4);
  assert.equal(skipped.get('middle'), 0);
  // A release whose press is already queued always gets in.
  queue.splice(3, 1); queue.push({ op: 'button-down', button: 'left' });
  assert.equal(enqueueControlOp(queue, { op: 'button-up', button: 'left' }, 4, skipped), true);
  assert.equal(queue[queue.length - 1].op, 'button-up');
});

test('a button still held when control stops is released, a finished click is not', () => {
  const held = new Set();
  for (const op of [
    { op: 'button-down', button: 'right' }, { op: 'button-up', button: 'right' },
    { op: 'button-down', button: 'left' }, { op: 'move', x: 1, y: 1 },
  ]) trackHeldButtons(held, op);
  const releases = releaseOps(held);
  assert.deepEqual(releases, [{ op: 'button-up', button: 'left' }]);
  trackHeldButtons(held, releases[0]);
  assert.deepEqual(releaseOps(held), []);
});
