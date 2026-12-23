const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DiskBackedMap, isUnloaded } = require('../src/main/disk-backed-map');

function counted(stored) {
  const loader = () => { loader.calls++; return new Map(stored); };
  loader.calls = 0;
  return loader;
}

test('DiskBackedMap: key-only reads never load the values', () => {
  const load = counted([['/a', [1]], ['/b', [2]]]);
  const map = new DiskBackedMap(['/a', '/b'], load);
  assert.equal(map.size, 2);
  assert.equal(map.has('/a'), true);
  assert.equal(map.has('/zzz'), false);
  assert.deepEqual([...map.keys()], ['/a', '/b']);
  assert.equal(map.delete('/b'), true);
  assert.equal(load.calls, 0);
  assert.equal(isUnloaded(map), true);
});

test('DiskBackedMap: reading a value loads once, then acts as a plain Map', () => {
  const load = counted([['/a', [1]], ['/b', [2]]]);
  const map = new DiskBackedMap(['/a', '/b'], load);
  assert.deepEqual(map.get('/a'), [1]);
  assert.deepEqual([...map.values()], [[1], [2]]);
  assert.deepEqual([...map], [['/a', [1]], ['/b', [2]]]);
  map.set('/c', [3]);
  assert.deepEqual([...map.entries()].map(([k]) => k), ['/a', '/b', '/c']);
  assert.equal(load.calls, 1);
  assert.equal(isUnloaded(map), false);
});

test('DiskBackedMap: a key deleted before the load stays deleted', () => {
  const map = new DiskBackedMap(['/a', '/b'], counted([['/a', [1]], ['/b', [2]]]));
  map.delete('/a');
  assert.deepEqual([...map], [['/b', [2]]]);
});

test('DiskBackedMap: a key missing from the stored values, or a failed load, gets an empty value', () => {
  const partial = new DiskBackedMap(['/a', '/b'], counted([['/a', [1]]]));
  assert.deepEqual(partial.get('/b'), []);
  const failing = new DiskBackedMap(['/a'], () => { throw new Error('gone'); });
  assert.deepEqual(failing.get('/a'), []);
});

test('isUnloaded: false for plain Maps', () => {
  assert.equal(isUnloaded(new Map()), false);
  assert.equal(isUnloaded(undefined), false);
});

test('DiskBackedMap: idleUnloadMs allows read-only re-offload and reloads on demand', async () => {
  const load = counted([['/a', [1]], ['/b', [2]]]);
  const map = new DiskBackedMap(['/a', '/b'], load, () => [], { idleUnloadMs: 25 });
  assert.deepEqual(map.get('/a'), [1]);
  assert.equal(isUnloaded(map), false);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(isUnloaded(map), true);
  assert.equal(map.has('/a'), true);
  assert.deepEqual(map.get('/b'), [2]);
  assert.equal(load.calls, 2);
  map.pin();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(isUnloaded(map), false);
});

test('DiskBackedMap: an unload in the middle of an iteration reloads the remaining values', () => {
  const stored = [['/a', [1]], ['/b', [2]]];
  const iterations = { iterator: (m) => m, entries: (m) => m.entries(), values: (m) => m.values() };
  for (const [name, iterate] of Object.entries(iterations)) {
    const map = new DiskBackedMap(['/a', '/b'], counted(stored), () => [], { idleUnloadMs: 1000 });
    const seen = [];
    for (const item of iterate(map)) {
      seen.push(item);
      assert.equal(map.unload(), true);
    }
    assert.deepEqual(seen, name === 'values' ? [[1], [2]] : stored, name);
  }
});

test('DiskBackedMap: mutations prevent unloading', () => {
  const load = counted([['/a', [1]]]);
  const map = new DiskBackedMap(['/a'], load, () => [], { idleUnloadMs: 1000 });
  map.set('/b', [2]);
  assert.equal(map.unload(), false);
  assert.equal(isUnloaded(map), false);
});

// Mirrors sessions.js appendEditOp: an in-place push on a loaded value is invisible
// to the map, so the append must be written back through set() to survive idle unload.
test('DiskBackedMap: an op appended and written back through set() is kept', () => {
  const load = counted([['/a', [1]]]);
  const map = new DiskBackedMap(['/a'], load, () => [], { idleUnloadMs: 1000 });
  const ops = map.get('/a');
  ops.push(2);
  map.set('/a', ops);
  assert.equal(map.unload(), false);
  assert.deepEqual(map.get('/a'), [1, 2]);
});
