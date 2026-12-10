// The default quick-model buttons must point at models the app actually lists, or a click would
// spawn a session on an id main doesn't know.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_QUICK_MODELS, MAX_QUICK_MODELS, normalizeQuickModels, parseQuickModels, moveItem,
  quickModelButtonLabel, quickModelDragEffort,
} from '../src/renderer/shared/quick-models.js';

// settings.js touches the DOM on import, so read its model ids from source instead.
const settingsSource = readFileSync(new URL('../src/renderer/settings.js', import.meta.url), 'utf8');
const listedIds = new Set([...settingsSource.matchAll(/\{ id: '([^']+)', name:/g)].map((m) => m[1]));

test('default buttons are Sol, Astra, Haiku, Sonnet, Opus, Fable and all listed', () => {
  assert.deepEqual(DEFAULT_QUICK_MODELS, ['codex:sol', 'codex:astra', 'haiku', 'sonnet', 'opus', 'fable']);
  assert.ok(DEFAULT_QUICK_MODELS.length <= MAX_QUICK_MODELS);
  for (const id of DEFAULT_QUICK_MODELS) assert.ok(listedIds.has(id), id);
  for (const id of DEFAULT_QUICK_MODELS.filter((m) => m.startsWith('codex:'))) {
    assert.ok(listedIds.has(id.replace('codex:', 'chatgpt:')), `${id} has no CHATGPT_MODELS twin`);
  }
});

test('model button drag shifts up to High, down to Low, or stays at Mid', () => {
  for (const [delta, effort] of [[-50, 'high'], [-12, 'high'], [-11, 'medium'], [0, 'medium'], [11, 'medium'], [12, 'low'], [50, 'low']]) {
    assert.equal(quickModelDragEffort(delta), effort, `vertical movement ${delta}px`);
  }
});

test('normalizeQuickModels caps at 6, drops duplicates and junk, falls back to defaults', () => {
  assert.equal(MAX_QUICK_MODELS, 6);
  assert.deepEqual(normalizeQuickModels(['a', 'a', '', 3, 'b']), ['a', 'b']);
  assert.deepEqual(normalizeQuickModels(['a', 'b', 'c', 'd', 'e', 'f', 'g']), ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.deepEqual(normalizeQuickModels([]), []);
  assert.deepEqual(normalizeQuickModels('nope'), DEFAULT_QUICK_MODELS);
  assert.deepEqual(parseQuickModels('{bad json'), DEFAULT_QUICK_MODELS);
  assert.deepEqual(parseQuickModels('["x","ollama:y"]'), ['x', 'ollama:y']);
});

test('moveItem reorders without mutating and ignores out-of-range moves', () => {
  const list = ['a', 'b', 'c'];
  assert.deepEqual(moveItem(list, 0, 1), ['b', 'a', 'c']);
  assert.deepEqual(moveItem(list, 2, 1), ['a', 'c', 'b']);
  assert.equal(moveItem(list, 0, -1), list);
  assert.equal(moveItem(list, 2, 3), list);
  assert.deepEqual(list, ['a', 'b', 'c']);
});

test('button labels drop the parenthetical qualifier', () => {
  assert.equal(quickModelButtonLabel('Sol (latest, Codex)'), 'Sol');
  assert.equal(quickModelButtonLabel('DeepSeek V4 Pro'), 'DeepSeek V4 Pro');
  assert.equal(quickModelButtonLabel('(odd)'), '(odd)');
});
