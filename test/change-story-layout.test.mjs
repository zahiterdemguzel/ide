import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  layoutStory, stateAt, stepFocus, frameRect, stepCaption, fillParams, displayName, edgePath, CARD_W,
} from '../src/renderer/shared/change-story-layout.js';

// A small story shaped like change-story-lib's output: a new file with a class
// and a method that calls a function in an untouched file.
const story = {
  files: [{ path: 'src/store.js', status: 'added' }],
  nodes: [
    { id: 'm:src/store.js', kind: 'module', name: 'store.js', file: 'src/store.js', line: 1, parent: null, status: 'added' },
    { id: 's:src/store.js#Store', kind: 'class', name: 'Store', qual: 'Store', file: 'src/store.js', line: 1, parent: null, status: 'added' },
    { id: 's:src/store.js#Store.save', kind: 'method', name: 'save', qual: 'Store.save', file: 'src/store.js', line: 2, parent: 's:src/store.js#Store', status: 'added' },
    { id: 's:util.js#fmt', kind: 'function', name: 'fmt', qual: 'fmt', file: 'util.js', line: 1, parent: null, status: 'context' },
  ],
  edges: [{ id: 'e1', from: 's:src/store.js#Store.save', to: 's:util.js#fmt', kind: 'calls', status: 'added' }],
  steps: [
    { kind: 'file-add', node: 'm:src/store.js', file: 'src/store.js' },
    { kind: 'node-add', node: 's:src/store.js#Store' },
    { kind: 'node-add', node: 's:src/store.js#Store.save' },
    { kind: 'edge-add', edge: 'e1', from: 's:src/store.js#Store.save', to: 's:util.js#fmt', rel: 'calls' },
  ],
};

test('layoutStory: changed files on the left, context to the right, members inside their class', () => {
  const l = layoutStory(story);
  assert.deepEqual(l.cards.map((c) => [c.file, c.changed]), [['src/store.js', true], ['util.js', false]]);
  const [changed, context] = l.cards;
  assert.ok(context.x > changed.x);
  const cls = l.boxes.get('s:src/store.js#Store');
  const method = l.boxes.get('s:src/store.js#Store.save');
  assert.equal(method.row, true);
  assert.ok(method.y > cls.y && method.y + method.h <= cls.y + cls.h);
  assert.ok(cls.x >= changed.x && cls.x + cls.w <= changed.x + CARD_W);
  assert.equal(l.boxes.get('m:src/store.js').card, true);
});

test('stateAt: added things start hidden and appear as their step plays', () => {
  assert.equal(stateAt(story, 0).nodes.get('s:src/store.js#Store'), 'hidden');
  assert.equal(stateAt(story, 0).nodes.get('s:util.js#fmt'), 'shown');
  assert.equal(stateAt(story, 0).edges.get('e1'), 'hidden');
  const mid = stateAt(story, 2);
  assert.equal(mid.nodes.get('s:src/store.js#Store'), 'new');
  assert.equal(mid.nodes.get('s:src/store.js#Store.save'), 'hidden');
  assert.equal(mid.current.kind, 'node-add');
  const end = stateAt(story, 99);
  assert.equal(end.edges.get('e1'), 'new');
  assert.equal(end.current.kind, 'edge-add');
});

test('stateAt: modify and remove steps', () => {
  const s = {
    files: [{ path: 'a.js', status: 'modified' }],
    nodes: [
      { id: 'a', kind: 'function', name: 'a', file: 'a.js', status: 'modified' },
      { id: 'b', kind: 'function', name: 'b', file: 'a.js', status: 'removed' },
    ],
    edges: [{ id: 'e', from: 'a', to: 'b', kind: 'calls', status: 'removed' }],
    steps: [{ kind: 'node-modify', node: 'a' }, { kind: 'edge-remove', edge: 'e', from: 'a', to: 'b', rel: 'calls' }, { kind: 'node-remove', node: 'b' }],
  };
  assert.equal(stateAt(s, 0).nodes.get('b'), 'shown');
  assert.equal(stateAt(s, 0).edges.get('e'), 'shown');
  const end = stateAt(s, 3);
  assert.equal(end.nodes.get('a'), 'changed');
  assert.equal(end.nodes.get('b'), 'gone');
  assert.equal(end.edges.get('e'), 'gone');
});

test('stepFocus frames both ends of an edge; frameRect centres and caps the zoom', () => {
  const l = layoutStory(story);
  const rect = stepFocus(story.steps[3], l.boxes);
  const a = l.boxes.get('s:src/store.js#Store.save');
  const b = l.boxes.get('s:util.js#fmt');
  assert.equal(rect.x, Math.min(a.x, b.x));
  assert.equal(rect.x + rect.w, Math.max(a.x + a.w, b.x + b.w));
  const t = frameRect({ x: 0, y: 0, w: 10, h: 10 }, 800, 600);
  assert.equal(t.scale, 1.25);
  assert.equal(t.x, 400 - 5 * 1.25);
  assert.equal(stepFocus(null, l.boxes), null);
});

test('captions name what happened', () => {
  const byId = new Map(story.nodes.map((n) => [n.id, n]));
  assert.deepEqual(stepCaption(story.steps[1], byId), { key: 'story.step.add.class', params: { name: 'Store', file: 'store.js' } });
  assert.deepEqual(stepCaption(story.steps[2], byId), { key: 'story.step.add.method', params: { name: 'Store.save()', file: 'store.js' } });
  assert.deepEqual(stepCaption(story.steps[3], byId), { key: 'story.step.add.calls', params: { from: 'Store.save()', to: 'fmt()' } });
  assert.equal(fillParams('{from} now calls {to} {x}', { from: 'a', to: 'b' }), 'a now calls b {x}');
  assert.equal(displayName(byId.get('m:src/store.js')), 'store.js');
});

test('edgePath bends around when both ends sit in one column', () => {
  const a = { x: 0, y: 0, w: 100, h: 20 };
  assert.match(edgePath(a, { x: 300, y: 50, w: 100, h: 20 }), /^M100,10 C/);
  assert.match(edgePath(a, { x: 0, y: 100, w: 100, h: 20 }), /^M100,10 C1\d\d,/);
  assert.equal(edgePath(a, null), '');
});
