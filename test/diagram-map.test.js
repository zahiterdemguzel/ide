const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildGraph } = require('../src/main/diagram-lib');
const { collectFiles, topLevelParts, viewLevel, openGroup, roleOfPath, humanize, patternScore } = require('../src/main/diagram-map');
const { findFindings, findLoops } = require('../src/main/diagram-findings');
const { buildPlanPrompt, parsePlan, isUsablePlan, planDrift } = require('../src/main/diagram-plan');
const { layoutLevel } = require('../src/main/diagram-layout');

const file = (path, imports = [], over = {}) => ({
  path, lang: 'javascript', lines: 10, symbols: [], calls: [], news: [], ...over,
  imports: imports.map((i) => (typeof i === 'string' ? { target: i } : i)),
});
const filesOf = (...records) => collectFiles(buildGraph(records));
const many = (dir, n, imports) => Array.from({ length: n }, (_, i) => file(`${dir}/${String.fromCharCode(97 + (i % 26))}${i}.js`, imports));
const plan = (over) => ({ parts: [], links: [], flows: [], files: [], ...over });

// --- grouping --------------------------------------------------------------

test('a project that all sits in src/ shows what is inside src', () => {
  const files = filesOf(...many('src/ui', 20), ...many('src/api', 20), ...many('src/db', 5));
  assert.deepEqual(topLevelParts(files, null).map((p) => p.name).sort(), ['Api', 'Db', 'Ui']);
});

test('tests are one part of their own, and never draw arrows into the code', () => {
  const files = filesOf(file('src/a.js'), file('src/b.js', ['./a.js']), file('test/a.test.js', ['../src/a.js']));
  const parts = topLevelParts(files, null);
  assert.deepEqual(parts.find((p) => p.id === 'tests').paths, ['test/a.test.js']);
  assert.ok(viewLevel(files, parts, null).links.every((l) => l.from !== 'tests' && l.to !== 'tests'));
});

test('every level stays small, and opening always makes progress down to files', () => {
  const files = filesOf(...many('src/flat', 200), ...many('src/deep/x', 60), ...many('src/deep/y', 40), ...many('lib', 30));
  const walk = (groups, depth) => {
    assert.ok(groups.length <= 12, `${groups.length} cards`);
    assert.ok(depth < 25);
    for (const g of groups) {
      if (g.kind === 'file') continue;
      const inside = openGroup(files, g);
      assert.deepEqual(inside.flatMap((c) => c.paths).sort(), [...g.paths].sort(), 'no file is lost or doubled');
      assert.ok(inside.every((c) => c.kind === 'file' || c.paths.length < g.paths.length));
      walk(inside, depth + 1);
    }
  };
  walk(topLevelParts(files, null), 0);
});

test('files sharing a name prefix are grouped in a flat folder', () => {
  const names = ['cart-view', 'cart-model', 'cart-total', 'user-view', 'user-model', 'user-api'];
  const rest = Array.from({ length: 10 }, (_, i) => `z${i}x`);
  const files = filesOf(...[...names, ...rest].map((n) => file(`src/${n}.js`)));
  const [cart] = topLevelParts(files, null).filter((p) => p.name === 'Cart');
  assert.equal(cart.paths.length, 3);
});

test('a path that no longer exists stops at the deepest level that does', () => {
  const files = filesOf(...many('src/ui', 20), ...many('src/api', 20));
  const level = viewLevel(files, topLevelParts(files, null), null, ['f:src/ui', 'gone']);
  assert.deepEqual(level.trail.map((s) => s.id), ['f:src/ui']);
  assert.equal(level.opened.files.length, 20);
});

test('roleOfPath and humanize', () => {
  assert.equal(roleOfPath('src/ui/shared/x.js'), 'shared');
  assert.equal(roleOfPath('app/api/users/route.ts'), 'server');
  assert.equal(roleOfPath('src/thing.tsx'), 'ui');
  assert.equal(roleOfPath('src/thing.test.tsx'), 'tests');
  assert.equal(humanize('quickPrompts-lib.js'), 'Quick prompts lib');
});

// --- the plan --------------------------------------------------------------

test('patternScore: file beats wildcard beats folder, and wildcards stay in a folder', () => {
  const f = 'src/main/git-parse.js';
  assert.ok(patternScore(f, f) > patternScore('src/main/git-*', f));
  assert.ok(patternScore('src/main/git-*', f) > patternScore('src/main/', f));
  assert.equal(patternScore('src/*', f), 0);
  assert.equal(patternScore('src/mai', f), 0);
  assert.equal(patternScore('a*b*c*d*e*', 'abcde'), 0, 'a pathological pattern is refused, not run');
});

test('a file written after the plan joins its neighbours; a stray one is not hidden', () => {
  const files = filesOf(file('src/ui/a.js'), file('src/ui/new.js'), file('odd/z.js'));
  const parts = topLevelParts(files, plan({ parts: [{ id: 'part:s', name: 'Screens', role: 'ui', paths: ['src/ui/a.js'] }] }));
  assert.deepEqual(parts.find((p) => p.id === 'part:s').paths, ['src/ui/a.js', 'src/ui/new.js']);
  assert.deepEqual(parts.find((p) => p.id === 'rest').paths, ['odd/z.js']);
});

const TWO_PARTS = [{ id: 'part:a', name: 'A', role: 'ui', paths: ['a/'] }, { id: 'part:b', name: 'B', role: 'data', paths: ['b/'] }];
const edgesWith = (files, links) => {
  const p = plan({ parts: TWO_PARTS, links });
  return viewLevel(files, topLevelParts(files, p), p).edges;
};

test('a link only the plan claims is drawn, but marked as inferred', () => {
  const [edge] = edgesWith(filesOf(file('a/x.js'), file('b/y.js')), [{ from: 'part:a', to: 'part:b', label: 'saves to' }]);
  assert.equal(edge.inferred, true);
});

test('a label against the code\'s direction makes a two-headed arrow, not a false one', () => {
  const [edge] = edgesWith(filesOf(file('a/x.js', ['../b/y.js']), file('b/y.js')), [{ from: 'part:b', to: 'part:a', label: 'feeds' }]);
  assert.equal(edge.from, 'part:b');
  assert.equal(edge.both, true);
  assert.ok(!edge.inferred);
});

test('parsePlan keeps what is real and drops what is made up', () => {
  const files = filesOf(file('a/x.js'), file('b/y.js'));
  const raw = `Here you go:\n${JSON.stringify({
    summary: 'An app.',
    parts: [{ id: 'a', name: 'Screens', role: 'ui', summary: 's', paths: ['./a/'] }, { id: 'b', name: 'Data', role: 'nonsense', paths: ['b/y.js'] }, { id: 'c', name: 'Ghost', paths: ['nowhere/'] }],
    links: [{ from: 'a', to: 'b', label: 'saves to' }, { from: 'a', to: 'c', label: 'haunts' }],
    flows: [{ title: 'Save', steps: [{ part: 'a', text: 'Tap.' }, { part: 'c', text: 'Boo.' }, { part: 'b', text: 'Kept.' }] }, { title: 'Short', steps: [{ part: 'a', text: 'One.' }] }],
  })}\nDone.`;
  const parsed = parsePlan(raw, files);
  assert.ok(isUsablePlan(parsed));
  assert.deepEqual(parsed.parts.map((p) => [p.name, p.role]), [['Screens', 'ui'], ['Data', 'logic']]);
  assert.equal(parsed.links.length, 1);
  assert.deepEqual(parsed.flows.map((f) => f.steps.length), [2]);
  files.delete('b/y.js');
  assert.deepEqual(planDrift(parsed, files), { added: 0, removed: 1 });
});

test('parsePlan: an unusable answer is null, never a throw', () => {
  const files = filesOf(file('a.js'));
  for (const raw of ['', 'sorry', '{bad', '{}', '{"parts":[null,3]}', '{"parts":[{"id":"x","name":"X","paths":["zzz"]}]}', null]) {
    assert.equal(parsePlan(raw, files), null);
  }
});

test('the request names files and functions, leaves tests out, and stays bounded', () => {
  const small = filesOf(file('src/cart.js', [], { symbols: [{ kind: 'function', name: 'addToCart', parent: '', line: 1, endLine: 2 }] }), file('test/cart.test.js'));
  const prompt = buildPlanPrompt({ projectName: 'shop', files: small, language: 'Türkçe' });
  assert.match(prompt, /src\/cart\.js \(10 lines\): addToCart/);
  assert.match(prompt, /in Türkçe/);
  assert.doesNotMatch(prompt, /cart\.test/);
  const huge = filesOf(...many(`src/${'long-folder-name'.repeat(4)}`, 3000));
  assert.ok(buildPlanPrompt({ projectName: 'x', files: huge }).length < 80000);
});

// --- findings --------------------------------------------------------------

test('findLoops: finds a circle, and accepts one broken by an on-demand import', () => {
  const loop = filesOf(file('a.js', ['./b.js']), file('b.js', ['./c.js']), file('c.js', ['./a.js']), file('d.js', ['./a.js']));
  assert.deepEqual(findLoops(loop), [['a.js', 'b.js', 'c.js']]);
  assert.deepEqual(findLoops(filesOf(file('a.js', ['./b.js']), file('b.js', [{ target: './a.js', lazy: true }]))), []);
});

test('findFindings: flags very long files and functions, but not tests or generated code', () => {
  const long = { lines: 5000, symbols: [{ kind: 'function', name: 'all', parent: '', line: 1, endLine: 900 }] };
  const found = findFindings(filesOf(file('src/a.js', [], long), file('test/a.test.js', [], long), file('src/lib.min.js', [], long)));
  assert.deepEqual(found.map((f) => [f.kind, f.files[0]]), [['hugeFile', 'src/a.js'], ['hugeFunction', 'src/a.js']]);
});

test('findFindings: a file much of the project relies on is worth knowing about', () => {
  const users = Array.from({ length: 20 }, (_, i) => file(`src/u${i}.js`, ['./core.js']));
  assert.deepEqual(findFindings(filesOf(file('src/core.js'), ...users)).map((f) => [f.kind, f.value]), [['hub', 20]]);
});

// --- layout ----------------------------------------------------------------

const inside = (p, c) => p.x > c.x + 0.5 && p.x < c.x + c.width - 0.5 && p.y > c.y + 0.5 && p.y < c.y + c.height - 0.5;

test('layoutLevel: cards never overlap, and no arrow passes over a card', () => {
  // Fixed pseudo-random graphs of every size a level can have.
  let seed = 7;
  const random = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let n = 1; n <= 12; n++) {
    const cards = Array.from({ length: n }, (_, i) => ({ id: `c${i}`, kind: i % 3 ? 'file' : 'group', role: 'logic' }));
    const edges = [];
    for (let k = 0; k < n * 1.5 && n > 1; k++) {
      const [a, b] = [random(n), random(n)];
      if (a !== b && !edges.some((e) => [e.from, e.to].sort().join() === [`c${a}`, `c${b}`].sort().join())) edges.push({ from: `c${a}`, to: `c${b}`, label: k % 2 ? 'talks to' : '' });
    }
    const map = layoutLevel({ cards, edges });
    assert.equal(map.cards.length, n);
    map.cards.forEach((a, i) => map.cards.slice(i + 1).forEach((b) => assert.ok(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y)));
    for (const e of map.edges) {
      assert.equal(!!e.labelBox, !!e.label);
      for (let i = 1; i < e.points.length; i++) {
        const [p, q] = [e.points[i - 1], e.points[i]];
        assert.ok(p.x === q.x || p.y === q.y, 'arrows run straight along corridors');
        for (let s = 0; s <= 40; s++) {
          const at = { x: p.x + ((q.x - p.x) * s) / 40, y: p.y + ((q.y - p.y) * s) / 40 };
          assert.ok(!map.cards.some((c) => inside(at, c)), `an arrow crosses a card (n=${n})`);
          assert.ok(at.x >= -0.5 && at.x <= map.width + 0.5 && at.y <= map.height + 0.5, 'arrows stay on the map');
        }
      }
    }
    assert.deepEqual(layoutLevel({ cards, edges }), map, 'same input, same picture');
  }
});

test('layoutLevel: a long chain of parts still fits a panel at a readable size', () => {
  const cards = Array.from({ length: 10 }, (_, i) => ({ id: `c${i}`, kind: 'group', role: 'logic' }));
  const map = layoutLevel({ cards, edges: cards.slice(1).map((c, i) => ({ from: cards[i].id, to: c.id, label: 'hands over to' })) });
  assert.ok(map.width <= 1600 && map.height <= 1100, `${map.width}x${map.height}`);
});

test('layoutLevel: an empty level is an empty map', () => {
  assert.deepEqual(layoutLevel({ cards: [], edges: [] }), { cards: [], edges: [], width: 0, height: 0 });
});
