const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createSeenStore } = require('../src/main/seen-images-store');

const image = (label, base64 = 'AAAA') => ({ tool: 'Read', label, at: 1, mimeType: 'image/png', base64 });

test('list omits bytes, get returns them by stable index', () => {
  const store = createSeenStore();
  const first = store.add('s1', image('a.png'));
  store.add('s1', image('b.png'));
  assert.deepEqual(store.list('s1').map((i) => [i.index, i.label, i.bytes, 'base64' in i]), [[1, 'a.png', 4, false], [2, 'b.png', 4, false]]);
  assert.equal(store.get('s1', first).base64, 'AAAA');
  assert.deepEqual(store.list('other'), []);
});

test('the oldest images are dropped past the count and byte caps, keeping indexes stable', () => {
  const store = createSeenStore({ maxImages: 2, maxBytes: 100 });
  for (const label of ['a', 'b', 'c']) store.add('s', image(label));
  assert.deepEqual(store.list('s').map((i) => i.label), ['b', 'c']);
  assert.equal(store.get('s', 1), null);
  store.add('s', image('big', 'x'.repeat(150)));
  assert.deepEqual(store.list('s').map((i) => i.label), ['big']);
  store.drop('s');
  assert.deepEqual(store.list('s'), []);
});
