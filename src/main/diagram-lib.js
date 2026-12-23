// --- diagram: code graph assembly (pure) ---
// Turns the per-file extraction records produced by diagram-extract.js into one
// language-agnostic graph: every folder, file, type and member, and every
// relationship that could be resolved. diagram-map.js groups that graph into the
// parts the Diagram panel draws; change-story-lib.js diffs two of them. No fs, no
// electron, no tree-sitter — data in, data out.

const TYPE_KINDS = new Set(['class', 'interface', 'enum', 'struct']);
const CALLABLE_KINDS = new Set(['function', 'method', 'constructor']);
const METHOD_KINDS = new Set(['method', 'constructor']);

const EXPLICIT_IMPORT_LANGS = new Set(['javascript', 'typescript', 'tsx', 'python']);

// Names every standard library also has. Calling one says nothing about which
// class is meant, so it is never enough on its own to link two files.
const COMMON_METHOD_NAMES = new Set([
  'add', 'append', 'clear', 'close', 'contains', 'copy', 'count', 'create', 'delete', 'equals', 'find', 'format', 'get',
  'init', 'insert', 'join', 'load', 'max', 'min', 'open', 'parse', 'pop', 'print', 'push', 'put', 'read', 'remove', 'replace',
  'reset', 'run', 'save', 'send', 'set', 'size', 'sort', 'split', 'start', 'stop', 'tostring', 'trim', 'update', 'write',
]);

// --- ids -------------------------------------------------------------------
// Repo-relative paths always use '/', so plain string math beats path.* here
// (and keeps this module free of node builtins).

const folderId = (dir) => `d:${dir}`;
const moduleId = (file) => `m:${file}`;
const symbolId = (file, qual) => `s:${file}#${qual}`;
const externalId = (name) => `x:${name}`;
const packageId = (name) => `p:${name}`;

function dirOf(file) {
  const i = file.lastIndexOf('/');
  return i < 0 ? '' : file.slice(0, i);
}

function baseOf(file) {
  const i = file.lastIndexOf('/');
  return i < 0 ? file : file.slice(i + 1);
}

// The last segment of a dotted/qualified name — what a cross-file reference is
// almost always written as at the use site.
function simpleName(qual) {
  const i = qual.lastIndexOf('.');
  return i < 0 ? qual : qual.slice(i + 1);
}

// --- build -----------------------------------------------------------------

// `files` is the extractor output: [{ path, lang, symbols, imports, calls, news }].
// See diagram-extract.js for the record shape. Returns the complete graph plus
// the warnings the extractors raised (unsupported language, parse failure, ...).
function buildGraph(files, { warnings = [] } = {}) {
  const nodes = new Map(); // id -> node
  const edges = [];
  const add = (node) => { if (!nodes.has(node.id)) nodes.set(node.id, node); return nodes.get(node.id); };
  const link = (from, to, kind, meta) => { if (from && to && from !== to) edges.push({ from, to, kind, ...meta }); };

  // Folder chain, so the overview view can nest modules inside compound boxes.
  function ensureFolders(dir) {
    if (!dir) return null;
    const parts = dir.split('/');
    let parent = null;
    let acc = '';
    for (const part of parts) {
      acc = acc ? acc + '/' + part : part;
      const id = folderId(acc);
      add({ id, kind: 'folder', name: part, file: acc, parent });
      parent = id;
    }
    return parent;
  }

  // --- nodes: modules, folders, symbols
  const byFile = new Map(); // file -> { moduleId, symbols: Map<qual, id> }
  for (const rec of files) {
    const mid = moduleId(rec.path);
    add({ id: mid, kind: 'module', name: baseOf(rec.path), file: rec.path, line: 1, lines: rec.lines || 0, lang: rec.lang, about: rec.about, parent: ensureFolders(dirOf(rec.path)) });
    const symbols = new Map();
    byFile.set(rec.path, { moduleId: mid, symbols });

    for (const sym of rec.symbols) {
      const qual = sym.parent ? `${sym.parent}.${sym.name}` : sym.name;
      const id = symbolId(rec.path, qual);
      symbols.set(qual, id);
      add({
        id, kind: sym.kind, name: sym.name, qual,
        file: rec.path, line: sym.line, endLine: sym.endLine, lang: rec.lang,
        about: sym.about, signature: sym.signature, visibility: sym.visibility, static: sym.static,
        parent: sym.parent ? symbolId(rec.path, sym.parent) : mid,
      });
    }
  }

  // A symbol's declared parent may itself be missing (a method whose enclosing
  // class the grammar didn't surface). Reparent those onto the module so no node
  // dangles outside the containment tree.
  for (const node of nodes.values()) {
    if (node.parent && !nodes.has(node.parent)) node.parent = byFile.get(node.file)?.moduleId ?? null;
    if (node.parent) link(node.parent, node.id, 'contains');
  }

  // --- resolution index: simple name -> candidate node ids
  const byName = new Map();
  for (const node of nodes.values()) {
    if (node.kind === 'folder' || node.kind === 'module') continue;
    const key = node.name;
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(node.id);
  }

  // Resolve a name written inside `file` to a definition, in order of how much
  // the evidence is worth: the same file, then a file this one actually imports,
  // then a globally unique match, then the same folder. Anything still ambiguous
  // resolves to nothing — a missing edge is much cheaper than a wrong one. The
  // last two are guesses (`guess`), only made where a file can really reach
  // another one without importing it.
  function resolve(name, file, want, visible, guess = true) {
    const cands = (byName.get(simpleName(name)) || []).filter((id) => !want || want.has(nodes.get(id).kind));
    if (!cands.length) return null;
    const only = (list) => (list.length === 1 ? list[0] : null);
    const here = cands.filter((id) => nodes.get(id).file === file);
    if (here.length) return only(here);
    if (visible && visible.size) {
      const imported = cands.filter((id) => visible.has(nodes.get(id).file));
      if (imported.length) return only(imported);
    }
    if (!guess) return null;
    if (cands.length === 1) return cands[0];
    return only(cands.filter((id) => dirOf(nodes.get(id).file) === dirOf(file)));
  }

  // --- edges: imports (first, because what a file imports is the evidence the
  // call and inheritance resolution below leans on)
  const visibleFiles = new Map(); // file -> Set of files it imports
  for (const rec of files) {
    const from = moduleId(rec.path);
    const visible = new Set();
    visibleFiles.set(rec.path, visible);
    for (const imp of rec.imports || []) {
      const target = resolveImport(imp.target, rec.path, byFile, rec.lang);
      if (target) { link(from, target, 'imports', imp.lazy ? { lazy: true } : undefined); visible.add(nodes.get(target).file); }
      else if (imp.package) link(from, add({ id: packageId(imp.package), kind: 'package', name: imp.package }).id, 'imports', { external: true });
    }
  }

  // --- edges: inheritance
  for (const rec of files) {
    for (const sym of rec.symbols) {
      const qual = sym.parent ? `${sym.parent}.${sym.name}` : sym.name;
      const from = symbolId(rec.path, qual);
      for (const [kind, names] of [['extends', sym.extends], ['implements', sym.implements]]) {
        for (const name of names || []) {
          const target = resolve(name, rec.path, TYPE_KINDS, visibleFiles.get(rec.path));
          if (target) link(from, target, kind);
          else link(from, add({ id: externalId(simpleName(name)), kind: 'external', name: simpleName(name) }).id, kind, { external: true });
        }
      }
    }
  }

  // Where every cross-file name has to be imported, a name that isn't can't be a
  // link: without this, each `map.get()` in the project points at whichever class
  // happens to be the only one defining get(). A file with no imports at all may be
  // a classic <script>, whose plain names are global — but never its `x.foo()`s.
  const mayGuess = (rec, viaReceiver) => !EXPLICIT_IMPORT_LANGS.has(rec.lang) || (!viaReceiver && !(rec.imports || []).length);

  // --- edges: calls and instantiations
  for (const rec of files) {
    const visible = visibleFiles.get(rec.path);
    for (const [list, kind, want] of [[rec.calls, 'calls', CALLABLE_KINDS], [rec.news, 'instantiates', TYPE_KINDS]]) {
      for (const use of list || []) {
        const from = use.from ? symbolId(rec.path, use.from) : moduleId(rec.path);
        if (!nodes.has(from)) continue;
        // `x.foo()` can only be a method. Without this, every `s.trim()` in the
        // project would hang an edge on a top-level helper named trim().
        const target = resolve(use.name, rec.path, use.method ? METHOD_KINDS : want, visible,
          mayGuess(rec, use.method) && !(kind === 'calls' && COMMON_METHOD_NAMES.has(use.name.toLowerCase())));
        if (target) link(from, target, kind, { line: use.line });
        else if (kind === 'instantiates') {
          link(from, add({ id: externalId(use.name), kind: 'external', name: use.name }).id, kind, { external: true });
        }
      }
    }
  }

  return {
    nodes: [...nodes.values()],
    edges: dedupeEdges(edges),
    warnings,
    stats: countKinds(files, nodes),
  };
}

// An import specifier -> the module node it names, or null for a real package.
// Extensionless and directory-index forms both have to be tried, since every
// language in scope writes at least one of them.
const IMPORT_SUFFIXES = [
  '', '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.vue', '.svelte', '.py', '.gd', '.css', '.scss',
  '/index.js', '/index.jsx', '/index.ts', '/index.tsx', '/__init__.py',
];

function resolveImport(spec, fromFile, byFile, lang) {
  if (!spec) return null;
  for (const base of importBases(spec, fromFile, lang)) {
    for (const suffix of IMPORT_SUFFIXES) {
      const hit = byFile.get(base + suffix);
      if (hit) return hit.moduleId;
    }
    // TypeScript's ESM style names the *compiled* file: './x.js' is x.ts on disk.
    const compiled = /^(.*)\.jsx?$/.exec(base);
    const source = compiled && (byFile.get(compiled[1] + '.ts') || byFile.get(compiled[1] + '.tsx'));
    if (source) return source.moduleId;
  }
  return null;
}

// Every repo path (before extensions) a specifier could mean, best guess first.
function importBases(spec, fromFile, lang) {
  const here = dirOf(fromFile);
  if (lang === 'python') {
    const [, dots, dotted] = /^(\.*)(.*)$/.exec(spec);
    const rel = dotted.replace(/\./g, '/');
    if (dots) return [joinRel(here, '../'.repeat(dots.length - 1) + rel)];
    return ancestorDirs(here).map((dir) => joinRel(dir, rel));
  }
  if (spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..') return [joinRel(here, spec)];
  if (spec.startsWith('res://')) return [spec.slice('res://'.length)]; // Godot project-root paths
  if (spec.startsWith('/')) return [spec.slice(1), `public${spec}`, `src${spec}`];
  // `@/components/x`: the source-root alias of most web templates. The alias
  // target lives in a config we don't read, so try each folder above the file.
  if (/^[@~]\//.test(spec)) {
    const rel = spec.slice(2);
    return ancestorDirs(here).flatMap((dir) => [joinRel(dir, rel), joinRel(dir, `src/${rel}`), joinRel(dir, `app/${rel}`)]);
  }
  if (lang === 'cpp') return [joinRel(here, spec), ...ancestorDirs(here).flatMap((dir) => [joinRel(dir, spec), joinRel(dir, `include/${spec}`)])];
  return []; // bare specifier: a package, not a file in this repo
}

// 'a/b' -> ['a/b', 'a', '']
function ancestorDirs(dir) {
  const out = [dir];
  for (let cur = dir; cur; ) { cur = dirOf(cur); out.push(cur); }
  return out;
}

// Resolve `./a/../b` against a directory, on repo-relative '/' paths only.
function joinRel(dir, spec) {
  const out = dir ? dir.split('/') : [];
  for (const part of spec.split('/')) {
    if (part === '.' || part === '') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

// Collapse parallel edges of the same kind into one carrying a `count`, so a
// method calling another fifty times draws one line, not fifty.
function dedupeEdges(edges) {
  const seen = new Map();
  for (const e of edges) {
    const key = `${e.kind} ${e.from} ${e.to}`;
    const hit = seen.get(key);
    if (hit) {
      hit.count++;
      if (!e.lazy) delete hit.lazy; // one eager import makes the whole relationship eager
    }
    else seen.set(key, { ...e, count: 1 });
  }
  return [...seen.values()];
}

function countKinds(files, nodes) {
  const kinds = {};
  for (const n of nodes.values()) kinds[n.kind] = (kinds[n.kind] || 0) + 1;
  const langs = {};
  for (const f of files) langs[f.lang] = (langs[f.lang] || 0) + 1;
  return { files: files.length, kinds, langs };
}

module.exports = {
  TYPE_KINDS, CALLABLE_KINDS,
  folderId, moduleId, symbolId, externalId, packageId,
  dirOf, baseOf, simpleName, joinRel,
  buildGraph, dedupeEdges,
};
