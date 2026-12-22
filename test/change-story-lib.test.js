const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildGraph } = require('../src/main/diagram-lib');
const { buildStory, bodyOf, fileStatus } = require('../src/main/change-story-lib');
const { storyFileFromBlobs } = require('../src/main/change-story-files');

const sym = (name, over = {}) => ({
  kind: 'class', name, parent: '', line: 1, endLine: 2, extends: [], implements: [], ...over,
});
const rec = (path, over = {}) => ({ path, lang: 'javascript', symbols: [], imports: [], calls: [], news: [], ...over });

const kinds = (story) => story.steps.map((s) => `${s.kind}:${s.node || `${s.from}>${s.to}`}`);

test('buildStory: a new class, its method and the call it makes come in narrative order', () => {
  const util = rec('util.js', { symbols: [sym('fmt', { kind: 'function', line: 1, endLine: 1 })] });
  const before = buildGraph([util]);
  const after = buildGraph([util, rec('store.js', {
    symbols: [
      sym('Store', { line: 1, endLine: 5 }),
      sym('save', { kind: 'method', parent: 'Store', line: 2, endLine: 4 }),
    ],
    calls: [{ from: 'Store.save', name: 'fmt', line: 3 }],
  })]);
  const story = buildStory(before, after, [{ path: 'store.js', before: null, after: 'class Store {}' }]);
  assert.deepEqual(kinds(story), [
    'file-add:m:store.js',
    'node-add:s:store.js#Store',
    'node-add:s:store.js#Store.save',
    'edge-add:s:store.js#Store.save>s:util.js#fmt',
  ]);
  const fmt = story.nodes.find((n) => n.id === 's:util.js#fmt');
  assert.equal(fmt.status, 'context');
  assert.equal(story.nodes.find((n) => n.id === 's:store.js#Store.save').parent, 's:store.js#Store');
  assert.equal(story.summary.typesAdded, 1);
  assert.equal(story.summary.functionsAdded, 1);
  assert.equal(story.summary.connections, 1);
});

test('buildStory: a changed body is a modify step, an unchanged sibling is left out', () => {
  const beforeText = 'function a() {\n  return 1;\n}\nfunction b() {\n  return 2;\n}\n';
  const afterText = 'function a() {\n  return 42;\n}\nfunction b() {\n  return 2;\n}\n';
  const symbols = [sym('a', { kind: 'function', line: 1, endLine: 3 }), sym('b', { kind: 'function', line: 4, endLine: 6 })];
  const g = buildGraph([rec('f.js', { symbols })]);
  const story = buildStory(g, g, [{ path: 'f.js', before: beforeText, after: afterText }]);
  assert.deepEqual(kinds(story), ['file-touch:m:f.js', 'node-modify:s:f.js#a']);
  assert.ok(!story.nodes.some((n) => n.name === 'b'));
});

test('buildStory: removals go children-first and take their edges with them', () => {
  const before = buildGraph([rec('a.js', {
    symbols: [sym('Old', { line: 1, endLine: 4 }), sym('run', { kind: 'method', parent: 'Old', line: 2, endLine: 3 }), sym('helper', { kind: 'function', line: 6, endLine: 7 })],
    calls: [{ from: 'Old.run', name: 'helper', line: 2 }],
  })]);
  const after = buildGraph([rec('a.js', { symbols: [sym('helper', { kind: 'function', line: 1, endLine: 2 })] })]);
  const beforeText = 'class Old {\n run() { helper(); }\n}\n}\n\nfunction helper() {\n}\n';
  const afterText = 'function helper() {\n}\n';
  const story = buildStory(before, after, [{ path: 'a.js', before: beforeText, after: afterText }]);
  assert.deepEqual(kinds(story), ['file-touch:m:a.js', 'node-remove:s:a.js#Old.run', 'node-remove:s:a.js#Old']);
  assert.equal(story.edges.length, 0);
});

test('buildStory: a removed connection between surviving symbols is its own step', () => {
  const symbols = [sym('a', { kind: 'function', line: 1, endLine: 2 }), sym('b', { kind: 'function', line: 3, endLine: 4 })];
  const before = buildGraph([rec('f.js', { symbols, calls: [{ from: 'a', name: 'b', line: 1 }] })]);
  const after = buildGraph([rec('f.js', { symbols })]);
  const text = 'same\nsame\nsame\nsame\n';
  const story = buildStory(before, after, [{ path: 'f.js', before: text, after: text }]);
  assert.deepEqual(kinds(story), ['file-touch:m:f.js', 'edge-remove:s:f.js#a>s:f.js#b']);
  assert.equal(story.edges[0].status, 'removed');
});

test('buildStory: a new import between files and a deleted file', () => {
  const before = buildGraph([rec('a.js'), rec('b.js'), rec('gone.js')]);
  const after = buildGraph([rec('a.js', { imports: [{ target: './b', package: null }] }), rec('b.js')]);
  const story = buildStory(before, after, [
    { path: 'a.js', before: '', after: "require('./b')" },
    { path: 'gone.js', before: 'x', after: null },
  ]);
  assert.deepEqual(kinds(story), ['file-touch:m:a.js', 'edge-add:m:a.js>m:b.js', 'file-remove:m:gone.js']);
  assert.deepEqual(story.files.map((f) => f.status), ['modified', 'deleted']);
});

test('bodyOf ignores indentation-only changes', () => {
  const n = { line: 2, endLine: 3 };
  assert.equal(bodyOf('x\n  foo()\n  bar()\n', n), bodyOf('x\n\tfoo()\n    bar()\n', n));
  assert.equal(bodyOf(null, n), '');
});

test('fileStatus and storyFileFromBlobs', () => {
  assert.equal(fileStatus({ before: null, after: 'x' }), 'added');
  assert.equal(fileStatus({ before: 'x', after: null }), 'deleted');
  assert.equal(fileStatus({ before: 'x', after: 'y' }), 'modified');
  const bin = storyFileFromBlobs('img.png', null, Buffer.from([0x89, 0x50, 0x00, 0x01]));
  assert.deepEqual(bin, { path: 'img.png', before: null, after: '', binary: true });
  assert.equal(fileStatus(bin), 'added');
  assert.deepEqual(storyFileFromBlobs('a.js', 'old', 'new'), { path: 'a.js', before: 'old', after: 'new', binary: false });
});
