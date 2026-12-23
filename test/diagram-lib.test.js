const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  buildGraph, dedupeEdges, joinRel, simpleName,
  moduleId, symbolId, folderId, externalId, packageId,
} = require('../src/main/diagram-lib');

// Terse builders for extractor records — the tests are about the graph, not
// about restating the record shape a dozen times.
const sym = (name, over = {}) => ({
  kind: 'class', name, parent: '', line: 1, endLine: 2, extends: [], implements: [], ...over,
});
const file = (path, over = {}) => ({ path, lang: 'javascript', symbols: [], imports: [], calls: [], news: [], ...over });

const edgeSet = (graph, kind) => graph.edges
  .filter((e) => e.kind === kind)
  .map((e) => `${e.from} -> ${e.to}`)
  .sort();

// --- containment -----------------------------------------------------------

test('buildGraph: folders, modules and symbols form one containment tree', () => {
  const g = buildGraph([file('src/app/main.js', { symbols: [sym('App'), sym('run', { kind: 'method', parent: 'App' })] })]);
  const ids = new Set(g.nodes.map((n) => n.id));
  assert.ok(ids.has(folderId('src')));
  assert.ok(ids.has(folderId('src/app')));
  assert.ok(ids.has(moduleId('src/app/main.js')));

  const app = g.nodes.find((n) => n.name === 'App');
  const run = g.nodes.find((n) => n.name === 'run');
  assert.equal(app.parent, moduleId('src/app/main.js'));
  assert.equal(run.parent, app.id);
  assert.equal(run.id, symbolId('src/app/main.js', 'App.run'));
  // The folder chain nests rather than sitting flat under the root.
  assert.equal(g.nodes.find((n) => n.id === folderId('src/app')).parent, folderId('src'));
});

test('buildGraph: a member whose declared parent is missing reparents onto its module', () => {
  const g = buildGraph([file('a.js', { symbols: [sym('orphan', { kind: 'method', parent: 'Ghost' })] })]);
  assert.equal(g.nodes.find((n) => n.name === 'orphan').parent, moduleId('a.js'));
});

// --- inheritance -----------------------------------------------------------

test('buildGraph: extends and implements resolve to the defining class', () => {
  const g = buildGraph([
    file('base.js', { symbols: [sym('Animal')] }),
    file('dog.js', {
      symbols: [sym('Dog', { extends: ['Animal'], implements: ['Greeter'] })],
      imports: [{ target: './base.js', package: null }],
    }),
    file('greeter.js', { symbols: [sym('Greeter', { kind: 'interface' })] }),
  ]);
  assert.deepEqual(edgeSet(g, 'extends'), [`${symbolId('dog.js', 'Dog')} -> ${symbolId('base.js', 'Animal')}`]);
  assert.deepEqual(edgeSet(g, 'implements'), [`${symbolId('dog.js', 'Dog')} -> ${symbolId('greeter.js', 'Greeter')}`]);
});

test('buildGraph: an unknown supertype becomes an external node, not a dropped edge', () => {
  const g = buildGraph([file('a.js', { symbols: [sym('Widget', { extends: ['React.Component'] })] })]);
  const ext = g.nodes.find((n) => n.kind === 'external');
  assert.equal(ext.name, 'Component');
  assert.equal(g.edges.find((e) => e.kind === 'extends').to, externalId('Component'));
});

// --- imports ---------------------------------------------------------------

test('buildGraph: relative imports resolve across extension and index forms', () => {
  const g = buildGraph([
    file('src/a.js', {
      imports: [
        { target: './b', package: null },
        { target: '../lib/util.js', package: null },
        { target: './deep', package: null },
      ],
    }),
    file('src/b.js'),
    file('lib/util.js'),
    file('src/deep/index.js'),
  ]);
  assert.deepEqual(edgeSet(g, 'imports'), [
    `${moduleId('src/a.js')} -> ${moduleId('lib/util.js')}`,
    `${moduleId('src/a.js')} -> ${moduleId('src/b.js')}`,
    `${moduleId('src/a.js')} -> ${moduleId('src/deep/index.js')}`,
  ]);
});

test('buildGraph: a bare specifier becomes one package node per package', () => {
  const g = buildGraph([
    file('a.js', { imports: [{ target: 'lodash/fp', package: 'lodash' }, { target: 'lodash', package: 'lodash' }] }),
  ]);
  assert.equal(g.nodes.filter((n) => n.kind === 'package').length, 1);
  const edge = g.edges.find((e) => e.to === packageId('lodash'));
  assert.equal(edge.count, 2, 'the two imports collapse to one edge');
});

test('buildGraph: Godot res:// imports resolve from the project root', () => {
  const g = buildGraph([
    file('src/player.gd', { lang: 'gdscript', imports: [{ target: 'res://src/bullet.gd', package: null }] }),
    file('src/bullet.gd', { lang: 'gdscript' }),
  ]);
  assert.deepEqual(edgeSet(g, 'imports'), [`${moduleId('src/player.gd')} -> ${moduleId('src/bullet.gd')}`]);
});

// --- calls -----------------------------------------------------------------

test('buildGraph: a call is attributed to the calling symbol, not the file', () => {
  const g = buildGraph([file('a.js', {
    symbols: [sym('run', { kind: 'function' }), sym('helper', { kind: 'function' })],
    calls: [{ from: 'run', name: 'helper', line: 3 }],
  })]);
  assert.deepEqual(edgeSet(g, 'calls'), [`${symbolId('a.js', 'run')} -> ${symbolId('a.js', 'helper')}`]);
});

test('buildGraph: a receiver call never resolves to a same-named free function', () => {
  const records = [file('a.js', {
    symbols: [sym('run', { kind: 'function' }), sym('trim', { kind: 'function' })],
    calls: [{ from: 'run', name: 'trim', line: 3, method: true }],
  })];
  assert.deepEqual(edgeSet(buildGraph(records), 'calls'), [], 's.trim() must not hit function trim()');

  // The same call does resolve when a real method by that name exists.
  records[0].symbols.push(sym('Str'), sym('trim', { kind: 'method', parent: 'Str' }));
  assert.equal(buildGraph(records).edges.some((e) => e.kind === 'calls' && e.to === symbolId('a.js', 'Str.trim')), true);
});

test('buildGraph: an ambiguous name resolves to nothing rather than to a guess', () => {
  const g = buildGraph([
    file('a.js', { symbols: [sym('go', { kind: 'function' })] }),
    file('b.js', { symbols: [sym('go', { kind: 'function' })] }),
    file('c.js', { symbols: [sym('caller', { kind: 'function' })], calls: [{ from: 'caller', name: 'go', line: 1 }] }),
  ]);
  assert.deepEqual(edgeSet(g, 'calls'), []);
});

test('buildGraph: an import disambiguates a name defined in two places', () => {
  const g = buildGraph([
    file('a.js', { symbols: [sym('go', { kind: 'function' })] }),
    file('b.js', { symbols: [sym('go', { kind: 'function' })] }),
    file('c.js', {
      symbols: [sym('caller', { kind: 'function' })],
      imports: [{ target: './b.js', package: null }],
      calls: [{ from: 'caller', name: 'go', line: 1 }],
    }),
  ]);
  assert.deepEqual(edgeSet(g, 'calls'), [`${symbolId('c.js', 'caller')} -> ${symbolId('b.js', 'go')}`]);
});

test('buildGraph: a local definition beats an imported one of the same name', () => {
  const g = buildGraph([
    file('lib.js', { symbols: [sym('go', { kind: 'function' })] }),
    file('c.js', {
      symbols: [sym('go', { kind: 'function' }), sym('caller', { kind: 'function' })],
      imports: [{ target: './lib.js', package: null }],
      calls: [{ from: 'caller', name: 'go', line: 1 }],
    }),
  ]);
  assert.deepEqual(edgeSet(g, 'calls'), [`${symbolId('c.js', 'caller')} -> ${symbolId('c.js', 'go')}`]);
});

test('buildGraph: repeated calls collapse into one counted edge', () => {
  const g = buildGraph([file('a.js', {
    symbols: [sym('run', { kind: 'function' }), sym('helper', { kind: 'function' })],
    calls: [1, 2, 3].map((line) => ({ from: 'run', name: 'helper', line })),
  })]);
  const calls = g.edges.filter((e) => e.kind === 'calls');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].count, 3);
});

// --- links need evidence ---------------------------------------------------

const store = () => file('src/store.js', { symbols: [sym('Store'), sym('lookup', { kind: 'method', parent: 'Store' })] });

test('buildGraph: where names must be imported, an un-imported one is not a link', () => {
  const caller = (imports) => file('src/view.js', { imports, calls: [{ from: null, name: 'lookup', method: true, line: 1 }] });
  assert.equal(edgeSet(buildGraph([store(), file('x.js'), caller([{ target: './x.js' }])]), 'calls').length, 0);
  assert.equal(edgeSet(buildGraph([store(), caller([{ target: './store.js' }])]), 'calls').length, 1);
});

test('buildGraph: a classic script with no imports may call a global function', () => {
  const g = buildGraph([
    file('a.js', { symbols: [sym('drawBoard', { kind: 'function' })] }),
    file('b.js', { calls: [{ from: null, name: 'drawBoard', line: 1 }] }),
  ]);
  assert.equal(edgeSet(g, 'calls').length, 1);
});

test('buildGraph: a method name every library has does not link two files', () => {
  const g = buildGraph([
    file('A.cs', { lang: 'c_sharp', symbols: [sym('Bag'), sym('Add', { kind: 'method', parent: 'Bag' }), sym('Unpack', { kind: 'method', parent: 'Bag' })] }),
    file('B.cs', { lang: 'c_sharp', calls: [{ from: null, name: 'Add', method: true, line: 1 }, { from: null, name: 'Unpack', method: true, line: 2 }] }),
  ]);
  assert.deepEqual(edgeSet(g, 'calls'), [`${moduleId('B.cs')} -> ${symbolId('A.cs', 'Bag.Unpack')}`]);
});

// --- imports the way real projects write them ------------------------------

const importsOf = (from, spec, target, lang = 'typescript') => edgeSet(buildGraph([
  file(from, { lang, imports: [{ target: spec, package: 'p' }] }), file(target, { lang }),
]), 'imports').includes(`${moduleId(from)} -> ${moduleId(target)}`);

test('buildGraph: source-root aliases, compiled names and dotted paths resolve', () => {
  assert.ok(importsOf('src/pages/home.tsx', '@/components/card', 'src/components/card.tsx'));
  assert.ok(importsOf('app/page.tsx', '@/lib/db', 'lib/db.ts'));
  assert.ok(importsOf('src/a.ts', './b.js', 'src/b.ts'));
  assert.ok(importsOf('shop/views.py', 'shop.models', 'shop/models.py', 'python'));
  assert.ok(importsOf('shop/api/views.py', '..models', 'shop/models.py', 'python'));
  assert.ok(importsOf('src/main.cpp', 'engine.h', 'include/engine.h', 'cpp'));
  assert.ok(!importsOf('src/a.ts', 'react', 'src/b.ts'));
});

test('dedupeEdges: one eager import makes the relationship eager', () => {
  const [edge] = dedupeEdges([{ from: 'a', to: 'b', kind: 'imports', lazy: true }, { from: 'a', to: 'b', kind: 'imports' }]);
  assert.equal(edge.lazy, undefined);
});

// --- helpers ---------------------------------------------------------------

test('dedupeEdges: same endpoints but different kinds stay separate', () => {
  const out = dedupeEdges([
    { from: 'a', to: 'b', kind: 'calls' },
    { from: 'a', to: 'b', kind: 'imports' },
    { from: 'a', to: 'b', kind: 'calls' },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out.find((e) => e.kind === 'calls').count, 2);
});

test('joinRel resolves . and .. against a repo-relative directory', () => {
  assert.equal(joinRel('src/app', './x.js'), 'src/app/x.js');
  assert.equal(joinRel('src/app', '../lib/y.js'), 'src/lib/y.js');
  assert.equal(joinRel('', './top.js'), 'top.js');
  assert.equal(joinRel('a/b/c', '../../d'), 'a/d');
});

test('simpleName takes the last dotted segment', () => {
  assert.equal(simpleName('a.b.C'), 'C');
  assert.equal(simpleName('C'), 'C');
});
