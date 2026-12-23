import { t } from '../../../i18n/index.js';
import { cardChange } from '../../shared/diagram-view.js';
import { el, fill, titleOf } from './canvas.js';

// --- diagram sidebar ---
// The words next to the map. It always answers "what am I looking at?": the whole
// project when nothing is selected, the selected card, or the current step of a
// walkthrough. It only builds DOM; every action goes back through `actions`, so
// index.js stays the one place that knows what the panel is showing.

const MAX_FILES_LISTED = 14;
const MAX_FINDINGS_SHOWN = 5;

// The folder too: a project has many an index.js.
const shortPath = (file) => file.split('/').slice(-2).join('/');

function button(className, text, onClick) {
  const node = el('button', className, text);
  node.type = 'button';
  node.onclick = onClick;
  return node;
}

function section(title, ...children) {
  const node = el('section', 'dg-side-section');
  node.append(el('h3', '', title), ...children);
  return node;
}

const paragraph = (text, className = '') => el('p', className, text);

function rows(items) {
  const node = el('div', 'dg-rows');
  node.append(...items);
  return node;
}

// `note` is an optional sentence under the label.
function row(label, detail, onClick, className = '', note = '') {
  const node = button(`dg-row ${className}`, '', onClick);
  node.append(el('span', 'dg-row-label', label), el('span', 'dg-row-detail', detail));
  node.title = note || label;
  if (note) node.append(el('span', 'dg-row-note', note));
  return node;
}

export function createSidebar(host, actions) {
  function show(...children) {
    host.replaceChildren(...children.filter(Boolean));
  }

  // --- the project as a whole

  function explainCard(state) {
    const box = el('div', 'dg-explain');
    const running = state.explaining;
    const go = button('dg-primary', t(running ? 'diagram.explain.running' : 'diagram.explain.button'), actions.explain);
    go.disabled = running;
    box.append(el('h3', '', t('diagram.explain.title')), paragraph(t('diagram.explain.text')), go);
    if (state.explainError) box.append(paragraph(state.explainError, 'dg-error'));
    box.append(paragraph(t('diagram.explain.privacy'), 'dg-fine'));
    return box;
  }

  // The plan is a snapshot; say how old it is instead of letting it drift silently.
  function planAge(state) {
    const { drift } = state.map.plan;
    const moved = drift.added + drift.removed;
    const box = el('div', 'dg-plan-age');
    box.append(el('span', '', moved ? fill('diagram.explain.drift', { n: moved }) : t('diagram.explain.current')));
    const again = button('dg-link-btn', t(state.explaining ? 'diagram.explain.running' : 'diagram.explain.update'), actions.explain);
    again.disabled = state.explaining;
    box.append(again);
    if (state.explainError) box.append(paragraph(state.explainError, 'dg-error'));
    return box;
  }

  function changesSection(state) {
    if (!state.changed.size) return null;
    const parts = state.map.project.parts
      .map((p) => ({ part: p, change: cardChange(p.files, state.changed) }))
      .filter((x) => x.change.count)
      .sort((a, b) => b.change.count - a.change.count);
    if (!parts.length) return null;
    return section(t('diagram.changes.title'), paragraph(t('diagram.changes.text'), 'dg-fine'), rows(parts.map(({ part, change }) => row(
      titleOf(part),
      change.isNew ? t('diagram.badge.new') : fill('diagram.badge.changed', { n: change.count }),
      () => actions.selectPart(part.id),
      'is-changed',
    ))));
  }

  function findingBox(finding) {
    const params = { file: shortPath(finding.files[0]), n: finding.value, name: finding.name || '' };
    const box = el('details', `dg-finding is-${finding.severity}`);
    const files = finding.files.map((f) => button('dg-path', f, () => actions.openFile(f, finding.line)));
    box.append(
      el('summary', '', fill(`diagram.finding.${finding.kind}`, params)),
      paragraph(t(`diagram.finding.${finding.kind}.why`)),
      ...files,
      button('dg-secondary', t(finding.kind === 'hub' ? 'diagram.ask.protect' : 'diagram.ask.fix'), () => actions.askFix(finding)),
    );
    box.addEventListener('toggle', () => { if (box.open && finding.partId) actions.pointAt(finding.partId); });
    return box;
  }

  function findingsSection(findings) {
    if (!findings.length) return null;
    const boxes = findings.map(findingBox);
    const rest = boxes.splice(MAX_FINDINGS_SHOWN);
    if (!rest.length) return section(t('diagram.findings.title'), ...boxes);
    const more = el('details', 'dg-more-findings');
    more.append(el('summary', '', fill('diagram.findings.more', { n: rest.length })), ...rest);
    return section(t('diagram.findings.title'), ...boxes, more);
  }

  function showProject(state) {
    const { project, plan } = state.map;
    show(
      el('h2', '', state.projectName),
      paragraph((plan && plan.summary) || project.about, 'dg-lead'),
      paragraph(fill('diagram.size', { files: project.files.toLocaleString(), lines: project.lines.toLocaleString(), parts: project.parts.length }), 'dg-fine'),
      plan ? planAge(state) : paragraph(fill('diagram.notes.source', { n: Object.keys(project.notes).length, total: project.files }), 'dg-fine'),
      changesSection(state),
      plan && plan.flows.length
        ? section(t('diagram.flows.title'), rows(plan.flows.map((flow, i) => row(flow.title, '▶', () => actions.playFlow(i)))))
        : null,
      findingsSection(project.findings) || section(t('diagram.findings.title'), paragraph(t('diagram.findings.none'), 'dg-fine')),
      // Last on purpose: the map is complete without it, and it costs AI allowance.
      plan ? null : explainCard(state),
    );
  }

  // --- one card

  function connections(state, card) {
    const titles = new Map(state.map.cards.map((c) => [c.id, c.title]));
    const linkRow = (id, count) => row(titles.get(id), fill('diagram.links', { n: count }), () => actions.select(id));
    const uses = state.map.links.filter((l) => l.from === card.id);
    const usedBy = state.map.links.filter((l) => l.to === card.id);
    const described = state.map.edges.filter((e) => e.label && (e.from === card.id || e.to === card.id));
    return [
      described.length && section(t('diagram.worksWith'), rows(described.map((e) => {
        const other = e.from === card.id ? e.to : e.from;
        return row(`${titles.get(e.from)} ${e.label} ${titles.get(e.to)}`, e.inferred ? t('diagram.inferredShort') : '', () => actions.select(other), 'is-sentence');
      }))),
      uses.length && section(t('diagram.uses'), rows(uses.map((l) => linkRow(l.to, l.count)))),
      usedBy.length && section(t('diagram.usedBy'), rows(usedBy.map((l) => linkRow(l.from, l.count)))),
      card.outside.length && section(t('diagram.outside'), rows(card.outside.map((o) => row(titleOf(o), fill('diagram.links', { n: o.count }), () => actions.selectPart(o.id))))),
    ].filter(Boolean);
  }

  function filesSection(state, card) {
    const changedFirst = [...card.files].sort((a, b) => state.changed.has(b) - state.changed.has(a));
    const listed = changedFirst.slice(0, MAX_FILES_LISTED).map((f) => {
      const kind = state.changed.get(f);
      return row(shortPath(f), kind ? t(`diagram.file.${kind}`) : '', () => actions.openFile(f), kind ? 'is-changed' : '', state.map.project.notes[f]);
    });
    const more = card.files.length - listed.length;
    return section(fill('diagram.files', { n: card.files.length }), rows(listed), more > 0 && paragraph(fill('diagram.moreFiles', { n: more }), 'dg-fine'));
  }

  // `card` is either selected on the map, or the part the map is showing the
  // inside of — which only differs in where "back" goes and in having no way in.
  function showCard(state, card) {
    const isFile = card.kind === 'file';
    const { opened, trail } = state.map;
    const isOpened = card === opened;
    const parent = isOpened ? trail[trail.length - 2] : opened;
    const findings = state.map.project.findings.filter((f) => f.files.some((x) => card.files.includes(x)));
    const buttons = el('div', 'dg-actions');
    if (isFile) buttons.append(button('dg-primary', t('diagram.openCode'), () => actions.openFile(card.files[0])));
    else if (!isOpened) buttons.append(button('dg-primary', t('diagram.openPart'), () => actions.open(card.id)));
    buttons.append(
      button('dg-secondary', t('diagram.ask.explain'), () => actions.askExplain(card)),
    );
    show(
      button('dg-back', parent ? `‹ ${titleOf(parent)}` : t('diagram.backToOverview'), isOpened ? actions.goUp : actions.clear),
      el('span', `dg-role role-${card.role}`, t(`diagram.role.${card.role}`)),
      el('h2', '', card.title),
      paragraph(card.summary || (isFile ? card.files[0] : fill('diagram.includes', { list: card.highlights.join(', ') })), 'dg-lead'),
      isFile && card.summary ? paragraph(card.files[0], 'dg-fine') : null,
      paragraph(isFile ? fill('diagram.lines', { n: card.lines }) : fill('diagram.partSize', { files: card.files.length, lines: card.lines.toLocaleString() }), 'dg-fine'),
      buttons,
      card.abilities.length ? section(t('diagram.abilities'), rows(card.abilities.map((a) => row(a.label, '', () => actions.openFile(card.files[0], a.line), '', a.about)))) : null,
      ...connections(state, card),
      findingsSection(findings),
      isFile ? null : filesSection(state, card),
    );
  }

  // --- a walkthrough

  function showFlow(state) {
    const flow = state.map.plan.flows[state.flow.index];
    const names = new Map(state.map.cards.map((c) => [c.id, c.title]));
    const steps = flow.steps.map((step, i) => {
      const node = button(`dg-step${i === state.flow.step ? ' is-now' : ''}`, '', () => actions.goToStep(i));
      const words = el('span', 'dg-step-words');
      words.append(el('strong', '', names.get(step.part) || ''), el('span', '', step.text));
      node.append(el('span', 'dg-step-number', String(i + 1)), words);
      if (i === state.flow.step) node.setAttribute('aria-current', 'step');
      return node;
    });
    const nav = el('div', 'dg-actions');
    const back = button('dg-secondary', t('diagram.flows.back'), () => actions.goToStep(state.flow.step - 1));
    const next = button('dg-primary', t('diagram.flows.next'), () => actions.goToStep(state.flow.step + 1));
    back.disabled = state.flow.step === 0;
    next.disabled = state.flow.step === flow.steps.length - 1;
    nav.append(back, next);
    show(button('dg-back', t('diagram.backToOverview'), actions.clear), el('h2', '', flow.title), el('div', 'dg-steps'), nav);
    host.querySelector('.dg-steps').append(...steps);
  }

  return {
    // Keep the scroll position when the same subject is redrawn (a live refresh),
    // and start at the top when it changes.
    render(state) {
      const card = (state.selected && state.map.cards.find((c) => c.id === state.selected)) || state.map.opened;
      const subject = state.flow ? `flow:${state.flow.index}` : card ? card.id : 'project';
      const hadFocus = host.contains(document.activeElement);
      const scroll = host.dataset.subject === subject ? host.scrollTop : 0;
      const openFindings = new Set(host.dataset.subject === subject
        ? [...host.querySelectorAll('.dg-finding[open] > summary, .dg-more-findings[open] > summary')].map((s) => s.textContent) : []);
      if (state.flow) showFlow(state);
      else if (card) showCard(state, card);
      else showProject(state);
      for (const summary of host.querySelectorAll('.dg-finding > summary, .dg-more-findings > summary')) summary.parentElement.open = openFindings.has(summary.textContent);
      host.dataset.subject = subject;
      host.scrollTop = scroll;
      // The pressed button was just replaced; keep the keyboard in the panel.
      if (hadFocus) host.focus({ preventScroll: true });
    },
  };
}
