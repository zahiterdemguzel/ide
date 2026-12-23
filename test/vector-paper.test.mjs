import { test } from 'node:test';
import assert from 'node:assert/strict';
import paper from 'paper/dist/paper-core.js';
import { releaseGroup, unwrapRoot } from '../src/renderer/viewer/asset/vector-paper.js';
import { topmostItems } from '../src/renderer/shared/svg-ops.js';

function newScope() {
  const scope = new paper.PaperScope();
  scope.setup(new scope.Size(100, 100));
  return scope;
}

const square = (scope, x) => new scope.Path.Rectangle(new scope.Rectangle(x, 0, 10, 10));

// What importSVG builds: groups that keep their transform as a matrix.
function importedGroup(scope, children) {
  const group = new scope.Group({ children, applyMatrix: false });
  return group;
}

test('a selected group moves its children once, however deep they are', () => {
  const scope = newScope();
  const inner = square(scope, 20);
  const outer = new scope.Group([square(scope, 0), new scope.Group([inner])]);
  outer.selected = true;
  assert.ok(scope.project.selectedItems.length > 1, 'paper lists the descendants too');
  const items = topmostItems(scope.project.selectedItems);
  assert.deepEqual(items, [outer]);
  for (const it of items) it.translate(new scope.Point(10, 0));
  assert.equal(inner.bounds.x, 30);
});

test('releaseGroup keeps children in place and in order, without the clip path', () => {
  const scope = newScope();
  const below = square(scope, 0);
  const a = square(scope, 5), b = square(scope, 6), clip = square(scope, 0);
  const group = importedGroup(scope, [a, b, clip]);
  clip.clipMask = true;
  group.translate(new scope.Point(100, 0));
  const above = square(scope, 0);
  assert.deepEqual(releaseGroup(group), [a, b]);
  assert.equal(a.bounds.x, 105);
  assert.deepEqual(scope.project.activeLayer.children.slice(), [below, a, b, above]);
});

test('unwrapRoot leaves the artwork in viewBox units', () => {
  const scope = newScope();
  const a = square(scope, 5);
  const root = importedGroup(scope, [a, square(scope, 6)]);
  root.scale(10, new scope.Point(0, 0)); // width=100 viewBox="0 0 10 10"
  unwrapRoot(root, true);
  assert.equal(a.parent, scope.project.activeLayer);
  assert.equal(a.bounds.x, 5);
});

test('unwrapRoot keeps a root whose opacity applies to the whole artwork', () => {
  const scope = newScope();
  const a = square(scope, 5);
  const root = importedGroup(scope, [a]);
  root.opacity = 0.5;
  unwrapRoot(root, true);
  assert.equal(a.parent, root);
});
