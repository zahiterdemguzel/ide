// --- diagram: "worth a look" (pure) ---
// Structural problems someone can act on without reading code. Each finding is
// data only — { kind, severity, files, value } — because the renderer phrases it
// (and translates it) and builds the request that hands it to an agent.
//
// Everything here is measured from the code, never guessed by a model, and the
// thresholds are generous: a list that cries wolf stops being read.

const HUGE_FILE_LINES = 1000;
const HUGE_FUNCTION_LINES = 200;
const HUB_MIN_USERS = 15;
const HUB_SHARE = 0.2;
const MAX_PER_KIND = 4;

const CODE_LANGS = new Set(['javascript', 'typescript', 'tsx', 'python', 'java', 'c_sharp', 'cpp', 'gdscript']);
const GENERATED = /(\.min\.|\.d\.ts$|\.generated\.|(^|\/)(vendor|third_party|generated)\/)/;

// Groups of files that import each other in a circle (Tarjan's strongly connected
// components, iterative so a deep project can't overflow the stack). Imports made
// on demand are left out: they are how a circle is deliberately broken.
function findLoops(files) {
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const loops = [];
  let next = 0;
  const enter = (path) => {
    index.set(path, next); low.set(path, next); next++;
    stack.push(path); onStack.add(path);
    return { path, targets: [...files.get(path).eagerImports], at: 0 };
  };
  for (const start of files.keys()) {
    if (index.has(start)) continue;
    const work = [enter(start)];
    while (work.length) {
      const frame = work[work.length - 1];
      if (frame.at < frame.targets.length) {
        const target = frame.targets[frame.at++];
        if (!index.has(target)) work.push(enter(target));
        else if (onStack.has(target)) low.set(frame.path, Math.min(low.get(frame.path), index.get(target)));
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent) low.set(parent.path, Math.min(low.get(parent.path), low.get(frame.path)));
      if (low.get(frame.path) !== index.get(frame.path)) continue;
      const loop = [];
      let member;
      do { member = stack.pop(); onStack.delete(member); loop.push(member); } while (member !== frame.path);
      if (loop.length > 1) loops.push(loop.sort());
    }
  }
  return loops.sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
}

function findFindings(files) {
  const code = [...files.values()].filter((f) => f.role !== 'tests' && CODE_LANGS.has(f.lang) && !GENERATED.test(f.path));
  const loops = findLoops(files).slice(0, MAX_PER_KIND)
    .map((members) => ({ kind: 'loop', severity: 'warn', files: members, value: members.length }));

  const hugeFiles = code.filter((f) => f.lines >= HUGE_FILE_LINES)
    .sort((a, b) => b.lines - a.lines).slice(0, MAX_PER_KIND)
    .map((f) => ({ kind: 'hugeFile', severity: 'warn', files: [f.path], value: f.lines }));

  const hugeFunctions = code
    .flatMap((f) => f.symbols.filter((s) => s.kind === 'function' || s.kind === 'method')
      .map((s) => ({ file: f.path, name: s.name, line: s.line, length: s.endLine - s.line + 1 })))
    .filter((s) => s.length >= HUGE_FUNCTION_LINES)
    .sort((a, b) => b.length - a.length).slice(0, MAX_PER_KIND)
    .map((s) => ({ kind: 'hugeFunction', severity: 'warn', files: [s.file], value: s.length, name: s.name, line: s.line }));

  const users = (f) => [...f.in.keys()].filter((p) => files.get(p).role !== 'tests').length;
  const hubs = code.map((f) => ({ file: f.path, users: users(f) }))
    .filter((h) => h.users >= HUB_MIN_USERS && h.users >= code.length * HUB_SHARE)
    .sort((a, b) => b.users - a.users).slice(0, MAX_PER_KIND)
    .map((h) => ({ kind: 'hub', severity: 'info', files: [h.file], value: h.users }));

  // The worst of each kind first, so the top of the list shows every kind.
  const kinds = [loops, hugeFiles, hugeFunctions, hubs];
  return Array.from({ length: MAX_PER_KIND }, (_, rank) => kinds.map((k) => k[rank]).filter(Boolean)).flat()
    .map((f) => ({ ...f, id: `${f.kind}:${f.files[0]}${f.name ? `#${f.name}` : ''}` }));
}

module.exports = { findLoops, findFindings, HUGE_FILE_LINES, HUGE_FUNCTION_LINES };
