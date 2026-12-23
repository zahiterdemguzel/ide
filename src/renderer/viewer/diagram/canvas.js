import { t } from '../../../i18n/index.js';
import { edgePath } from '../../shared/diagram-view.js';

// --- diagram painter ---
// Turns one laid-out level of the map into DOM: arrows in an SVG, cards as real
// elements on top of it so text wraps and cards take keyboard focus. Every
// position and size came from the main process; nothing here computes geometry.

const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(name, attrs = {}) {
  const node = document.createElementNS(SVG_NS, name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}

export function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

export const fill = (key, params) => t(key).replace(/\{(\w+)\}/g, (token, name) => (name in params ? params[name] : token));

// What a card, part or breadcrumb is called: its own name, or a translated phrase.
export function titleOf({ name, nameKey, nameArg }) {
  if (!nameKey) return name;
  if (nameKey === 'diagram.group.loose' && !nameArg) return t('diagram.group.main');
  return fill(nameKey, { dir: nameArg });
}

function arrowMarker(id) {
  const marker = svgEl('marker', { id, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 11, markerHeight: 11, markerUnits: 'userSpaceOnUse', orient: 'auto-start-reverse' });
  marker.append(svgEl('path', { d: 'M 1 1 L 9 5 L 1 9 z' }));
  return marker;
}

export function createCanvas(host) {
  const stage = el('div', 'dg-stage');
  const svg = svgEl('svg', { class: 'dg-links' });
  const defs = svgEl('defs');
  defs.append(arrowMarker('dg-arrow'), arrowMarker('dg-arrow-on'));
  const links = svgEl('g');
  svg.append(defs, links);
  const labels = el('div', 'dg-labels');
  const cards = el('div', 'dg-cards');
  stage.append(svg, labels, cards);
  host.append(stage);

  function render(map) {
    svg.setAttribute('width', map.width);
    svg.setAttribute('height', map.height);
    links.replaceChildren(...map.edges.map(drawLink));
    labels.replaceChildren(...map.edges.filter((e) => e.label && e.labelBox).map(drawLabel));
    const focusedId = cards.contains(document.activeElement) ? document.activeElement.dataset.id : null;
    cards.replaceChildren(...map.cards.map(drawCard));
    // A live redraw must not throw the keyboard off the card it was on.
    if (focusedId) [...cards.children].find((c) => c.dataset.id === focusedId)?.focus({ preventScroll: true });
  }

  // `focus` is the set of card ids that matter right now (a selection's
  // neighbours, search hits, a walkthrough step), or null. The rest is dimmed
  // rather than hidden, so the surroundings stay readable.
  function highlight({ focus = null, selected = null } = {}) {
    stage.classList.toggle('has-focus', !!focus);
    for (const card of cards.children) {
      card.classList.toggle('is-focus', !!focus && focus.has(card.dataset.id));
      card.classList.toggle('is-selected', card.dataset.id === selected);
    }
    for (const link of [...links.children, ...labels.children]) {
      const { from, to } = link.dataset;
      const on = !!focus && focus.has(from) && focus.has(to) && (!selected || from === selected || to === selected);
      link.classList.toggle('is-focus', on);
      if (link.dataset.arrow) setArrows(link, on ? 'dg-arrow-on' : 'dg-arrow');
    }
  }

  // Mark what changed since the last commit, and what is being written right now.
  function showActivity(changeOf, touchedIds) {
    for (const card of cards.children) {
      const change = changeOf(card.dataset.id);
      const badge = card.querySelector('.dg-badge');
      badge.hidden = !change.count;
      badge.textContent = change.isNew ? t('diagram.badge.new') : fill('diagram.badge.changed', { n: change.count });
      card.classList.toggle('is-changed', change.count > 0);
      card.classList.toggle('is-touched', touchedIds.has(card.dataset.id));
    }
  }

  return { stage, render, highlight, showActivity };
}

function setArrows(path, marker) {
  path.setAttribute('marker-end', `url(#${marker})`);
  if (path.dataset.arrow === 'both') path.setAttribute('marker-start', `url(#${marker})`);
}

function drawLink(edge) {
  const path = svgEl('path', {
    d: edgePath(edge.points, 10),
    class: `dg-link${edge.inferred ? ' is-inferred' : ''}`,
    // Busier connections are drawn heavier, within reason.
    'stroke-width': edge.count ? Math.min(3.2, 1.3 + Math.log10(edge.count) * 0.8) : 1.4,
    'data-from': edge.from, 'data-to': edge.to, 'data-arrow': edge.both ? 'both' : 'one',
  });
  setArrows(path, 'dg-arrow');
  return path;
}

function drawLabel(edge) {
  const label = el('div', 'dg-label', edge.label);
  const { x, y, width, height } = edge.labelBox;
  Object.assign(label.style, { left: `${x}px`, top: `${y}px`, width: `${width}px`, height: `${height}px` });
  label.dataset.from = edge.from;
  label.dataset.to = edge.to;
  label.title = edge.inferred ? t('diagram.inferred') : edge.label;
  return label;
}

const ROOMY_HEIGHT = 100;

function drawCard(card) {
  const node = el('div', `dg-card is-${card.kind} role-${card.role}`);
  Object.assign(node.style, { left: `${card.x}px`, top: `${card.y}px`, width: `${card.width}px`, height: `${card.height}px` });
  node.dataset.id = card.id;
  node.tabIndex = 0;
  node.setAttribute('role', 'button');
  node.setAttribute('aria-label', card.title);

  const head = el('div', 'dg-card-head');
  const badge = el('span', 'dg-badge');
  badge.hidden = true;
  head.append(el('span', 'dg-role', t(`diagram.role.${card.role}`)), badge);
  node.append(head, el('div', 'dg-card-title', card.title));

  if (card.kind === 'file') {
    node.append(el('div', 'dg-card-meta', fill('diagram.lines', { n: card.lines })));
    if (card.height > ROOMY_HEIGHT) node.append(el('div', 'dg-card-text', card.summary || card.abilities.slice(0, 4).map((a) => a.label).join(', ')));
  } else {
    node.append(el('div', 'dg-card-text', card.summary || (card.highlights.length ? fill('diagram.includes', { list: card.highlights.join(', ') }) : '')));
    const open = el('span', 'dg-card-open', fill('diagram.openFiles', { n: card.files.length }));
    open.title = t('diagram.openPart');
    node.append(open);
  }
  return node;
}
