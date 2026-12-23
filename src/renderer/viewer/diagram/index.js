import { t, currentLocale, availableLocales } from '../../../i18n/index.js';
import { noticeDialog } from '../../shared/confirm.js';
import { matchCards, changedFiles, cardChange, neighbourhood, fixRequest, explainRequest } from '../../shared/diagram-view.js';
import { createCanvas, el, fill, titleOf } from './canvas.js';
import { createSidebar } from './sidebar.js';
import { createViewport } from './viewport.js';

// --- diagram panel ---
// A map of the project for someone who doesn't read its code: a few cards for the
// parts of the app, arrows for how they work together, and a sidebar that says it
// in words. While agents work it keeps itself current and marks what they touch.
//
// Nothing is parsed or laid out here. The main process (src/main/diagram.js)
// indexes the repo and lays a level out; this module holds what the user is
// looking at — the opened path, the selection, a walkthrough — and paints it.

const view = document.getElementById('diagram-view');
const body = document.getElementById('diagram-body');
const statusEl = document.getElementById('diagram-status');
const searchInput = document.getElementById('diagram-search');
const crumbBar = document.getElementById('diagram-crumbs');

const canvas = createCanvas(body);
const viewport = createViewport(canvas.stage, body);

const LIVE_REFRESH_DELAY = 1200; // let a burst of writes settle before re-indexing
const TOUCHED_FOR = 6000;        // how long a card glows after a file in it was written

const EMPTY_VIEW = { path: [], selected: null, flow: null };
let shown = { ...EMPTY_VIEW };
let map = null;             // the level on screen
let changed = new Map();    // path -> 'new' | 'changed', from git
const touched = new Map();  // path -> when it was last written
let projectName = '';
let explaining = false;
let explainError = '';
let open = false;
let indexing = null;        // the running refresh, so bursts don't stack up
let drawToken = 0;          // a slow answer for a level the user already left is dropped

const sidebar = createSidebar(document.getElementById('diagram-side'), {
  select, selectPart, clear, goUp, playFlow, goToStep, explain, openFile,
  open: openCard,
  pointAt: (partId) => { if (!shown.path.length && !shown.selected) canvas.highlight({ focus: new Set([partId]) }); },
  askFix: (finding) => askAgent(fixRequest(finding)),
  askExplain: (card) => askAgent(explainRequest(card)),
});

// --- painting --------------------------------------------------------------

function setStatus(text, kind = '') {
  statusEl.textContent = text || '';
  statusEl.className = kind;
  statusEl.hidden = !text;
}

// The status line says what the map leaves out, so a tidy picture is never
// mistaken for the whole truth.
function describe() {
  const { warnings, unlinkedLanguages } = map.project;
  if (!map.cards.length) { setStatus(t('diagram.empty')); return; }
  const parts = [];
  if (unlinkedLanguages.length) parts.push(fill('diagram.unlinked', { list: unlinkedLanguages.join(', ') }));
  if (map.hiddenLinks) parts.push(fill('diagram.hiddenLinks', { n: map.hiddenLinks }));
  if (map.edges.some((e) => e.inferred)) parts.push(t('diagram.inferred'));
  if (warnings.length) parts.push(fill('diagram.warnings', { n: warnings.length }));
  setStatus(parts.join(' · '), warnings.length ? 'is-warn' : '');
}

function renderCrumbs() {
  const trail = [{ title: projectName, path: [] }, ...map.trail.map((step, i) => ({
    title: titleOf(step), path: map.trail.slice(0, i + 1).map((s) => s.id),
  }))];
  crumbBar.replaceChildren(...trail.flatMap((crumb, i) => {
    const node = el('button', 'dg-crumb', crumb.title);
    node.type = 'button';
    node.disabled = i === trail.length - 1;
    node.onclick = () => goTo(crumb.path);
    return i ? [el('span', 'dg-crumb-sep', '›'), node] : [node];
  }));
}

function paintActivity() {
  const now = Date.now();
  for (const [file, at] of touched) if (now - at > TOUCHED_FOR) touched.delete(file);
  const byId = new Map(map.cards.map((c) => [c.id, c]));
  const touchedIds = new Set(map.cards.filter((c) => c.files.some((f) => touched.has(f))).map((c) => c.id));
  canvas.showActivity((id) => cardChange(byId.get(id).files, changed), touchedIds);
}

function paintHighlight() {
  if (shown.flow) {
    const { part } = map.plan.flows[shown.flow.index].steps[shown.flow.step];
    canvas.highlight({ focus: new Set([part]), selected: part });
  } else if (shown.selected) {
    // Drawn arrows can include links only the AI described, so follow both.
    canvas.highlight({ focus: neighbourhood(shown.selected, [...map.links, ...map.edges]), selected: shown.selected });
  } else {
    canvas.highlight({ focus: matchCards(map.cards, searchInput.value) });
  }
}

function paint() {
  if (!map) return;
  paintHighlight();
  paintActivity();
  sidebar.render({ map, changed, projectName, explaining, explainError, selected: shown.selected, flow: shown.flow });
}

// --- data ------------------------------------------------------------------

// Fetch and draw the level the user is on. `keepView` leaves the camera alone, for
// redrawing what is already on screen.
async function draw({ keepView = false } = {}) {
  const token = ++drawToken;
  const res = await window.api.diagramMap({ path: shown.path });
  if (token !== drawToken) return;
  if (!res || !res.ok) {
    setStatus((res && res.error) || t('diagram.failed'), 'is-error');
    return;
  }
  map = res.map;
  for (const card of [...map.cards, map.opened].filter(Boolean)) card.title = titleOf(card);
  // The project may have changed under the user: keep only what still exists.
  shown.path = map.trail.map((step) => step.id);
  if (!map.cards.some((c) => c.id === shown.selected)) shown.selected = null;
  if (shown.flow && !(map.plan && map.plan.flows[shown.flow.index]?.steps[shown.flow.step])) shown.flow = null;
  canvas.render(map);
  renderCrumbs();
  describe(); // before fitting: the status line takes its height from the map
  viewport.load(map, keepView);
  paint();
}

async function index({ force, keepView }) {
  view.classList.add('is-busy');
  if (!keepView) setStatus(t('diagram.indexing'), 'is-busy');
  try {
    const [built, status] = await Promise.all([window.api.diagramBuild({ force }), window.api.gitStatus().catch(() => null)]);
    if (!built || !built.ok) {
      setStatus((built && built.error) || t('diagram.failed'), 'is-error');
      return;
    }
    changed = changedFiles(status);
    await draw({ keepView });
  } finally {
    view.classList.remove('is-busy');
  }
}

// Re-read the project from disk, then draw. One at a time: a request that arrives
// meanwhile runs once more afterwards, so the last write is never missed.
let again = null;
function refresh({ force = false, keepView = false } = {}) {
  if (indexing) {
    again = { force: force || !!again?.force, keepView: keepView && (again?.keepView ?? true) };
    return indexing;
  }
  indexing = index({ force, keepView }).finally(() => {
    indexing = null;
    const next = again;
    again = null;
    if (next && open) return refresh(next);
    return undefined;
  });
  return indexing;
}

// --- moving around ---------------------------------------------------------

function goTo(path, selected = null) {
  shown = { path, selected, flow: null };
  searchInput.value = '';
  return draw();
}

function openCard(id) {
  const card = map.cards.find((c) => c.id === id);
  if (!card) return;
  if (card.kind === 'file') openFile(card.files[0]);
  else goTo([...shown.path, id]);
}

function select(id) {
  shown.selected = id;
  shown.flow = null;
  paint();
}

// Select one of the project's parts, wherever the user currently is.
function selectPart(id) {
  if (shown.path.length) goTo([], id);
  else select(id);
}

function clear() {
  shown.selected = null;
  shown.flow = null;
  paint();
}

function goUp() {
  goTo(shown.path.slice(0, -1));
}

async function playFlow(index) {
  if (shown.path.length) await goTo([]);
  shown.selected = null;
  shown.flow = { index, step: 0 };
  goToStep(0);
}

function goToStep(step) {
  const { steps } = map.plan.flows[shown.flow.index];
  shown.flow.step = Math.max(0, Math.min(steps.length - 1, step));
  paint();
  const card = map.cards.find((c) => c.id === steps[shown.flow.step].part);
  if (card) viewport.reveal(card);
}

// --- actions that leave the panel ------------------------------------------

// Both modules are imported lazily: center.js is what loads this one, so a static
// import would close the cycle at load time.
async function openFile(file, line = 1) {
  const { openFromTree } = await import('../center.js');
  openFromTree(file, { line });
}

// Always a fresh session: the request stands on its own, and typing it into the
// open one could land in the middle of another agent's work.
async function askAgent(text) {
  const { newSessionWithPrompt } = await import('../../sessions.js');
  newSessionWithPrompt(text);
}

// --- the AI explanation ----------------------------------------------------

const EXPLAIN_ERRORS = { 'no-account': 'diagram.explain.noAccount', unusable: 'diagram.explain.unusable' };

async function explain() {
  if (explaining) return;
  explaining = true;
  explainError = '';
  paint();
  const askedFor = projectName;
  const language = availableLocales().find((l) => l.code === currentLocale())?.name || 'English';
  let res;
  try { res = await window.api.diagramExplain({ language }); } catch (err) { res = { ok: false, error: err.message }; }
  explaining = false;
  if (askedFor !== projectName) { paint(); return; }
  if (res.ok) {
    if (open) await goTo([]);
    return;
  }
  explainError = EXPLAIN_ERRORS[res.reason] ? t(EXPLAIN_ERRORS[res.reason]) : fill('diagram.explain.failed', { error: res.error || '' }).trim();
  paint();
}

// --- input -----------------------------------------------------------------

const cardUnder = (e) => e.target.closest('.dg-card')?.dataset.id;

body.addEventListener('click', (e) => {
  if (!map) return;
  const id = cardUnder(e);
  if (!id) clear();
  else if (e.target.closest('.dg-card-open')) openCard(id);
  else select(id);
});
body.addEventListener('dblclick', (e) => { const id = cardUnder(e); if (id) openCard(id); });

// Enter opens, Space selects, Escape backs out one step at a time.
view.addEventListener('keydown', (e) => {
  if (!map || e.target === searchInput) return;
  const id = cardUnder(e);
  if (id && e.key === 'Enter') openCard(id);
  else if (id && e.key === ' ') select(id);
  else if (shown.flow && e.key === 'ArrowRight') goToStep(shown.flow.step + 1);
  else if (shown.flow && e.key === 'ArrowLeft') goToStep(shown.flow.step - 1);
  else if (e.key === 'Escape' && (shown.selected || shown.flow)) clear();
  else if (e.key === 'Escape' && shown.path.length) goUp();
  else return;
  e.preventDefault();
  e.stopPropagation();
});

searchInput.addEventListener('input', () => {
  if (!map) return;
  shown.selected = null;
  shown.flow = null;
  paint();
  const hits = matchCards(map.cards, searchInput.value);
  const first = hits && map.cards.find((c) => hits.has(c.id));
  if (first) viewport.reveal(first);
});
searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { searchInput.value = ''; paint(); }
});

document.getElementById('diagram-refresh').onclick = () => refresh({ force: true, keepView: true });
document.getElementById('diagram-fit').onclick = () => viewport.fit();
document.getElementById('diagram-zoom-in').onclick = () => viewport.zoomBy(1.25);
document.getElementById('diagram-zoom-out').onclick = () => viewport.zoomBy(0.8);

// Warnings are one click away rather than crowding the status line.
statusEl.onclick = () => {
  const warnings = map ? map.project.warnings : [];
  if (warnings.length) noticeDialog({ title: t('diagram.warningsTitle'), message: warnings.join('\n') });
};

// --- staying current -------------------------------------------------------

let liveTimer = 0;
window.api.onTreeChanged((paths) => {
  if (!open || !map) return;
  const now = Date.now();
  for (const file of paths || []) touched.set(file, now);
  if (paths) {
    paintActivity();
    setTimeout(() => { if (open && map) paintActivity(); }, TOUCHED_FOR + 100);
  }
  clearTimeout(liveTimer);
  liveTimer = setTimeout(() => { if (open) refresh({ keepView: true }); }, LIVE_REFRESH_DELAY);
});

// Another project (or worktree) took over: nothing on screen applies to it.
window.api.onFolderChanged(() => {
  if (open) startProject();
  else map = null;
});

// --- lifecycle -------------------------------------------------------------

async function startProject() {
  const repo = await window.api.getMainRepoPath();
  const name = repo ? repo.split(/[\\/]/).filter(Boolean).pop() : '';
  if (name !== projectName) shown = { ...EMPTY_VIEW };
  projectName = name;
  explainError = '';
  touched.clear();
  if (!repo) { setStatus(t('diagram.noProject')); return; }
  await refresh();
}

// Opening always re-indexes: a map that quietly describes an older version of the
// project is worse than none. Where the user was is kept.
export async function openDiagram() {
  view.style.display = 'flex';
  open = true;
  await startProject();
}

export function hideDiagram() {
  view.style.display = 'none';
  open = false;
  clearTimeout(liveTimer);
}

export function isDiagramOpen() { return open; }

// The command palette's "Refresh diagram" — a no-op unless the panel is showing.
export function refreshDiagram() { if (open) refresh({ force: true, keepView: true }); }
