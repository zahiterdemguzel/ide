import { t } from '../../i18n/index.js';
import { zoomAt, transformAttr, fitTransform, fitLabel } from '../shared/diagram-view.js';
import {
  layoutStory, edgePath, stateAt, stepFocus, frameRect, stepCaption, fillParams, displayName, TYPE_KINDS,
} from '../shared/change-story-layout.js';

// --- change story player ---
// Replays one agent's change as an animated diagram inside the session Diff
// dialog: files appear, classes and functions grow into them, arrows draw in as
// connections are made. Each step only flips data-state attributes (computed by
// stateAt); the motion itself is CSS transitions, so scrubbing backwards and
// jumping around the timeline cost nothing extra.

const SVG_NS = 'http://www.w3.org/2000/svg';
const STEP_MS = 1500;
const CAMERA_MS = 650;
const AGENT_GAP_MS = 1800;
const SPEEDS = [0.5, 1, 2, 4];

const STEP_ICON = {
  'file-add': '+', 'node-add': '+', 'edge-add': '→',
  'file-touch': '~', 'node-modify': '~',
  'file-remove': '−', 'node-remove': '−', 'edge-remove': '⇢',
};

function el(tag, attrs = {}, parent = null) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (parent) parent.appendChild(node);
  return node;
}

function h(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function iconButton(label, glyph) {
  const b = h('button', 'cs-btn', glyph);
  b.title = label;
  b.setAttribute('aria-label', label);
  return b;
}

const ease = (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

// host: the element to fill. hooks:
//   agents()            -> [{ id, name, additions, deletions }] sessions with changes
//   loadStory(id)       -> Promise<{ ok, story, error }>
//   goToAgent(id)       -> switch the app to that session
//   openFile(file, line)
export function createStoryPlayer(host, hooks) {
  const root = h('div', 'cs-player');
  const bar = h('div', 'cs-agentbar');
  const agentLabel = h('span', 'cs-agent-label', t('story.agent'));
  const agentSelect = h('select', 'cs-agent-select');
  const goBtn = h('button', 'cs-go', t('story.goToAgent'));
  const allBtn = h('button', 'cs-all', t('story.playAll'));
  allBtn.setAttribute('aria-pressed', 'false');
  const summary = h('span', 'cs-summary');
  bar.append(agentLabel, agentSelect, goBtn, allBtn, summary);

  const main = h('div', 'cs-main');
  const stage = h('div', 'cs-stage');
  const svg = el('svg', { class: 'cs-svg' });
  const defs = el('defs', {}, svg);
  for (const kind of ['new', 'gone', 'shown']) {
    const m = el('marker', { id: `cs-arrow-${kind}`, viewBox: '0 0 10 10', refX: '9', refY: '5', markerWidth: '7', markerHeight: '7', orient: 'auto-start-reverse' }, defs);
    el('path', { d: 'M0,0 L10,5 L0,10 z', class: `cs-arrow cs-arrow-${kind}` }, m);
  }
  const world = el('g', { class: 'cs-world' }, svg);
  stage.appendChild(svg);
  const caption = h('div', 'cs-caption');
  const notice = h('div', 'cs-notice');
  notice.hidden = true;
  stage.append(caption, notice);
  const list = h('ol', 'cs-steps');
  main.append(stage, list);

  const controls = h('div', 'cs-controls');
  const firstBtn = iconButton(t('story.restart'), '⏮');
  const prevBtn = iconButton(t('story.prev'), '◀');
  const playBtn = iconButton(t('story.play'), '▶');
  playBtn.classList.add('cs-play');
  const nextBtn = iconButton(t('story.next'), '▶');
  nextBtn.classList.add('cs-next');
  const lastBtn = iconButton(t('story.end'), '⏭');
  const progress = h('input', 'cs-progress');
  progress.type = 'range';
  progress.min = '0';
  const counter = h('span', 'cs-counter');
  const speedBtn = h('button', 'cs-speed', '1×');
  speedBtn.title = t('story.speed');
  const fitBtn = h('button', 'cs-fit', t('story.fit'));
  controls.append(firstBtn, prevBtn, playBtn, nextBtn, lastBtn, progress, counter, speedBtn, fitBtn);

  root.append(bar, main, controls);
  host.appendChild(root);

  let story = null;
  let agentId = null;
  let layout = null;
  let nodesById = new Map();
  let k = 0;
  let playing = false;
  let playAll = false;
  let timer = 0;
  let speedIdx = 1;
  let follow = true;
  let cam = { scale: 1, x: 0, y: 0 };
  let camAnim = 0;
  let loadToken = 0;
  const nodeEls = new Map();
  const edgeEls = new Map();
  const stepEls = [];

  // --- camera
  function applyCam() { world.setAttribute('transform', transformAttr(cam)); }
  function moveCam(target, ms = CAMERA_MS) {
    cancelAnimationFrame(camAnim);
    const from = { ...cam };
    const start = performance.now();
    const tick = (now) => {
      const p = Math.min(1, (now - start) / ms);
      const e = ease(p);
      cam = { scale: from.scale + (target.scale - from.scale) * e, x: from.x + (target.x - from.x) * e, y: from.y + (target.y - from.y) * e };
      applyCam();
      if (p < 1) camAnim = requestAnimationFrame(tick);
    };
    camAnim = requestAnimationFrame(tick);
  }
  function fitAll(animate = true) {
    if (!layout) return;
    const target = fitTransform({ width: layout.width, height: layout.height }, stage.clientWidth, stage.clientHeight, 40);
    if (animate) moveCam(target); else { cam = target; applyCam(); }
  }
  function frameStep(step) {
    if (!follow || !layout) return;
    const rect = stepFocus(step, layout.boxes);
    if (rect) moveCam(frameRect(rect, stage.clientWidth, stage.clientHeight, { pad: 120 }));
  }

  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    follow = false;
    cancelAnimationFrame(camAnim);
    const r = stage.getBoundingClientRect();
    cam = zoomAt(cam, Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)), e.clientX - r.left, e.clientY - r.top);
    applyCam();
  }, { passive: false });
  let drag = null;
  stage.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.button !== 1) return;
    // Capturing the pointer would retarget the dblclick that opens a symbol.
    if (e.button === 0 && e.target.closest('.cs-node.is-link')) return;
    follow = false;
    cancelAnimationFrame(camAnim);
    drag = { x: e.clientX, y: e.clientY, ox: cam.x, oy: cam.y };
    stage.setPointerCapture(e.pointerId);
    stage.classList.add('is-panning');
  });
  stage.addEventListener('pointermove', (e) => {
    if (!drag) return;
    cam = { ...cam, x: drag.ox + e.clientX - drag.x, y: drag.oy + e.clientY - drag.y };
    applyCam();
  });
  const endDrag = (e) => {
    if (!drag) return;
    drag = null;
    try { stage.releasePointerCapture(e.pointerId); } catch { /* already released */ }
    stage.classList.remove('is-panning');
  };
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);

  // --- painting
  function paintScene() {
    world.textContent = '';
    nodeEls.clear();
    edgeEls.clear();
    layout = layoutStory(story);
    const cardLayer = el('g', { class: 'cs-cards' }, world);
    const nodeLayer = el('g', { class: 'cs-nodes' }, world);
    const edgeLayer = el('g', { class: 'cs-edges' }, world);
    const changedFiles = new Set(story.files.map((f) => f.path));

    for (const card of layout.cards) {
      const g = el('g', { class: `cs-card${card.changed ? ' is-changed-file' : ' is-context'}`, 'data-id': card.id }, cardLayer);
      el('rect', { x: card.x, y: card.y, width: card.w, height: card.h, rx: 10 }, g);
      const name = card.file ? card.file.split('/').pop() : t('story.external');
      const dir = card.file && card.file.includes('/') ? card.file.slice(0, card.file.lastIndexOf('/')) : '';
      el('text', { x: card.x + 12, y: card.y + 15, class: 'cs-card-title' }, g).textContent = fitLabel(name, card.w - 24, 7.2);
      if (dir) el('text', { x: card.x + 12, y: card.y + 28, class: 'cs-card-dir' }, g).textContent = fitLabel(dir, card.w - 24, 5.6, true);
      if (changedFiles.has(card.file)) nodeEls.set(card.id, g);
      else g.dataset.state = 'shown';
    }

    for (const n of story.nodes) {
      if (n.kind === 'module') continue;
      const box = layout.boxes.get(n.id);
      if (!box) continue;
      const g = el('g', { class: `cs-node kind-${n.kind}${box.row ? ' is-row' : ''}`, 'data-id': n.id }, nodeLayer);
      el('rect', { x: box.x, y: box.y, width: box.w, height: box.row ? box.h - 2 : box.h, rx: box.row ? 4 : 6 }, g);
      const isType = !box.row && (TYPE_KINDS.has(n.kind) || box.h > 26);
      const label = box.row ? displayName({ ...n, qual: n.name }) : displayName(n);
      const tag = TYPE_KINDS.has(n.kind) ? n.kind : '';
      const textY = box.y + (box.row ? 13 : 17);
      el('text', { x: box.x + 8, y: textY, class: isType ? 'cs-type-name' : 'cs-node-name' }, g).textContent = fitLabel(label, box.w - 16 - (tag ? 60 : 0), box.row ? 6 : 6.8);
      if (tag) el('text', { x: box.x + box.w - 8, y: textY, class: 'cs-kind-tag', 'text-anchor': 'end' }, g).textContent = tag;
      if (n.file && n.line) {
        g.classList.add('is-link');
        g.addEventListener('dblclick', () => hooks.openFile(n.file, n.line));
      }
      nodeEls.set(n.id, g);
    }

    for (const e of story.edges) {
      const path = el('path', { class: `cs-edge rel-${e.kind}`, d: edgePath(layout.boxes.get(e.from), layout.boxes.get(e.to)) }, edgeLayer);
      edgeEls.set(e.id, path);
    }
    // Lengths are only known once the paths are in the DOM; the draw-in effect
    // animates stroke-dashoffset from the full length down to zero.
    for (const path of edgeEls.values()) {
      const len = Math.ceil(path.getTotalLength ? path.getTotalLength() : 400) || 400;
      path.style.strokeDasharray = `${len} ${len}`;
      path.style.setProperty('--len', len);
    }
  }

  function paintSteps() {
    list.textContent = '';
    stepEls.length = 0;
    story.steps.forEach((step, i) => {
      const li = h('li', `cs-step step-${step.kind}`);
      li.append(h('span', 'cs-step-icon', STEP_ICON[step.kind] || '•'), h('span', 'cs-step-text', captionText(step)));
      li.onclick = () => { pause(); goTo(i + 1); };
      const target = step.node ? nodesById.get(step.node) : nodesById.get(step.from);
      if (target && target.file) {
        li.title = t('story.openHint');
        li.ondblclick = () => hooks.openFile(target.file, target.line || 1);
      }
      list.appendChild(li);
      stepEls.push(li);
    });
  }

  function captionText(step) {
    const { key, params } = stepCaption(step, nodesById);
    return fillParams(t(key), params);
  }

  function render(moveCamera = true) {
    if (!story) return;
    const s = stateAt(story, k);
    for (const [id, g] of nodeEls) {
      g.dataset.state = s.nodes.get(id) || 'shown';
      g.classList.toggle('is-current', !!s.current && (s.current.node === id || s.current.from === id || s.current.to === id));
    }
    for (const [id, p] of edgeEls) {
      const st = s.edges.get(id) || 'shown';
      p.dataset.state = st;
      p.setAttribute('marker-end', st === 'hidden' ? '' : `url(#cs-arrow-${st === 'gone' ? 'gone' : st === 'new' ? 'new' : 'shown'})`);
      p.classList.toggle('is-current', !!s.current && s.current.edge === id);
    }
    stepEls.forEach((li, i) => {
      li.classList.toggle('done', i < k);
      li.classList.toggle('current', i === k - 1);
    });
    const cur = stepEls[k - 1];
    if (cur) cur.scrollIntoView({ block: 'nearest' });
    caption.textContent = s.current ? captionText(s.current) : t('story.beforeCaption');
    caption.dataset.kind = s.current ? s.current.kind : '';
    progress.max = String(story.steps.length);
    progress.value = String(k);
    counter.textContent = `${k} / ${story.steps.length}`;
    prevBtn.disabled = k === 0;
    firstBtn.disabled = k === 0;
    nextBtn.disabled = k >= story.steps.length;
    lastBtn.disabled = k >= story.steps.length;
    if (moveCamera) {
      if (s.current) frameStep(s.current);
      else if (follow) fitAll();
    }
  }

  // --- playback
  function goTo(n, moveCamera = true) {
    k = Math.max(0, Math.min(n, story ? story.steps.length : 0));
    render(moveCamera);
  }
  function scheduleNext() {
    clearTimeout(timer);
    if (!playing || !story) return;
    if (k >= story.steps.length) {
      if (playAll) { timer = setTimeout(nextAgent, AGENT_GAP_MS); return; }
      pause();
      // Pull back to the whole picture once the story is told.
      if (follow) setTimeout(() => fitAll(), 400);
      return;
    }
    timer = setTimeout(() => { goTo(k + 1); scheduleNext(); }, STEP_MS / SPEEDS[speedIdx]);
  }
  function play() {
    if (!story || !story.steps.length) return;
    if (k >= story.steps.length) goTo(0);
    playing = true;
    follow = true;
    playBtn.textContent = '❚❚';
    playBtn.title = t('story.pause');
    scheduleNext();
  }
  function pause() {
    playing = false;
    clearTimeout(timer);
    playBtn.textContent = '▶';
    playBtn.title = t('story.play');
  }

  function nextAgent() {
    const agents = hooks.agents();
    const idx = agents.findIndex((a) => a.id === agentId);
    const next = agents[idx + 1];
    if (!next) { setPlayAll(false); pause(); fitAll(); return; }
    show(next.id, { autoplay: true });
  }
  function setPlayAll(on) {
    playAll = on;
    allBtn.setAttribute('aria-pressed', String(on));
    allBtn.classList.toggle('active', on);
  }

  playBtn.onclick = () => (playing ? pause() : play());
  prevBtn.onclick = () => { pause(); goTo(k - 1); };
  nextBtn.onclick = () => { pause(); goTo(k + 1); };
  firstBtn.onclick = () => { pause(); goTo(0); };
  lastBtn.onclick = () => { pause(); goTo(story ? story.steps.length : 0, false); follow = true; fitAll(); };
  progress.oninput = () => { pause(); goTo(Number(progress.value)); };
  speedBtn.onclick = () => {
    speedIdx = (speedIdx + 1) % SPEEDS.length;
    speedBtn.textContent = `${SPEEDS[speedIdx]}×`;
    if (playing) scheduleNext();
  };
  fitBtn.onclick = () => { follow = true; fitAll(); };
  goBtn.onclick = () => { if (agentId != null) hooks.goToAgent(agentId); };
  allBtn.onclick = () => {
    const agents = hooks.agents();
    if (!agents.length) return;
    setPlayAll(!playAll);
    if (playAll) show(agents[0].id, { autoplay: true });
  };
  agentSelect.onchange = () => { setPlayAll(false); show(agentSelect.value, { autoplay: true }); };
  root.tabIndex = -1;
  root.addEventListener('keydown', (e) => {
    if (e.target === agentSelect) return;
    if (e.key === ' ') { e.preventDefault(); playBtn.click(); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); nextBtn.click(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); prevBtn.click(); }
  });

  function fillAgents() {
    const agents = hooks.agents();
    agentSelect.textContent = '';
    for (const a of agents) {
      const opt = h('option', null, `${a.name}  (+${a.additions} −${a.deletions})`);
      opt.value = a.id;
      agentSelect.appendChild(opt);
    }
    if (agentId != null && !agents.some((a) => a.id === agentId)) {
      const opt = h('option', null, t('story.thisAgent'));
      opt.value = agentId;
      agentSelect.prepend(opt);
    }
    agentSelect.value = agentId;
    allBtn.disabled = agents.length < 2;
  }

  function showNotice(text) {
    notice.textContent = text;
    notice.hidden = false;
    caption.textContent = '';
  }

  function summaryText(sum) {
    const parts = [
      [sum.files, 'story.sum.files'], [sum.typesAdded, 'story.sum.types'], [sum.functionsAdded, 'story.sum.functions'],
      [sum.functionsChanged, 'story.sum.changed'], [sum.connections, 'story.sum.connections'], [sum.removed, 'story.sum.removed'],
    ];
    return parts.filter(([n]) => n > 0).map(([n, key]) => fillParams(t(key), { n })).join(' · ');
  }

  // Load and (optionally) start playing one agent's story.
  async function show(id, { autoplay = true } = {}) {
    pause();
    agentId = id;
    fillAgents();
    const token = ++loadToken;
    story = null;
    world.textContent = '';
    list.textContent = '';
    summary.textContent = '';
    notice.hidden = true;
    caption.textContent = t('story.loading');
    let r = null;
    try { r = await hooks.loadStory(id); } catch (e) { r = { ok: false, error: e.message }; }
    if (token !== loadToken) return;
    if (!r || !r.ok) { showNotice(r && r.error ? r.error : t('story.failed')); return; }
    if (!r.story || !r.story.steps.length) {
      showNotice(t('story.empty'));
      if (playAll) timer = setTimeout(nextAgent, AGENT_GAP_MS);
      return;
    }
    story = r.story;
    nodesById = new Map(story.nodes.map((n) => [n.id, n]));
    summary.textContent = summaryText(story.summary) + (story.truncated ? ` · ${t('story.truncated')}` : '');
    paintScene();
    paintSteps();
    follow = true;
    k = 0;
    render(false);
    fitAll(false);
    root.focus({ preventScroll: true });
    if (autoplay) setTimeout(() => { if (token === loadToken) play(); }, 700);
  }

  return {
    show,
    get agentId() { return agentId; },
    destroy() {
      pause();
      setPlayAll(false);
      loadToken++;
      cancelAnimationFrame(camAnim);
      root.remove();
    },
  };
}
