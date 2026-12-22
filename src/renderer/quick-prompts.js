import { t } from '../i18n/index.js';

// --- Quick prompts ---
// Per-project canned messages ("improve this UI", "make this model more
// realistic"), edited under Settings → Sessions and sent from the up-arrow tab at
// the bottom centre of the session view: hovering the tab unfolds the list, a click
// types the prompt into the active session and submits it. Stored in the project itself
// (.vscode/quick-prompts.json, read and written by main/quick-prompts.js).

// Where the prompts of every project lived before they moved into the projects.
const LEGACY_STORE_KEY = 'ide.quickPrompts';
const NO_PROJECT = { project: null, exists: false, unreadable: false, prompts: [] };

const picker = document.getElementById('quick-prompts');
const pickerList = document.getElementById('quick-prompts-list');
const pickerHandle = document.getElementById('quick-prompts-handle');
const settingsGroup = document.getElementById('quick-prompts-settings');
const settingsList = document.getElementById('quick-prompts-rows');
const settingsProject = document.getElementById('quick-prompts-project');
const settingsProjectPrefix = document.getElementById('quick-prompts-for');
const settingsUnreadable = document.getElementById('quick-prompts-unreadable');
const settingsAddBtn = document.getElementById('quick-prompts-add');

// The open project's prompts file as main last reported it.
let stored = NO_PROJECT;
let submitPrompt = () => false;

async function saveCurrentPrompts(prompts) {
  const { project } = stored;
  if (!project) return;
  try {
    const saved = await window.api.saveQuickPrompts({ project, prompts });
    if (saved.project !== stored.project) return;
    stored = saved;
    renderPicker();
  } catch (err) { console.error('[quick-prompts save]', err); }
}

// Move a project's prompts out of the app's storage the first time it is opened.
// A project that already has a file wins: the old entry is just dropped then.
async function moveLegacyPromptsIntoProject(current) {
  let legacy;
  try { legacy = JSON.parse(localStorage.getItem(LEGACY_STORE_KEY)); } catch { return current; }
  const prompts = legacy?.[current.project];
  if (!Array.isArray(prompts) || current.unreadable) return current;
  const moved = await window.api.saveQuickPrompts({ project: current.project, prompts, onlyIfMissing: true });
  // A failed write (read-only folder) keeps the old entry for the next try.
  if (moved.project !== current.project || (prompts.length && !moved.exists)) return moved;
  delete legacy[current.project];
  if (Object.keys(legacy).length) localStorage.setItem(LEGACY_STORE_KEY, JSON.stringify(legacy));
  else localStorage.removeItem(LEGACY_STORE_KEY);
  return moved;
}

// --- Picker (bottom centre of the session view) ---

function translatedEl(tag, className, key) {
  const el = document.createElement(tag);
  el.className = className;
  el.dataset.i18n = key;
  el.textContent = t(key);
  return el;
}

function renderPicker() {
  const { prompts } = stored;
  pickerList.replaceChildren();
  if (!prompts.length) pickerList.append(translatedEl('div', 'qp-empty', 'quickPrompts.empty'));
  for (const text of prompts) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'qp-item';
    item.setAttribute('role', 'menuitem');
    item.textContent = text;
    item.title = text;
    item.onclick = () => sendPrompt(text);
    pickerList.append(item);
  }
  const manage = translatedEl('button', 'qp-item qp-manage', 'quickPrompts.manage');
  manage.type = 'button';
  manage.setAttribute('role', 'menuitem');
  manage.onclick = openPromptSettings;
  pickerList.append(manage);
}

// The menu opens on hover, so after a pick it would stay open under the still-
// hovering cursor; fold it until the pointer leaves so the send reads as done.
function collapseUntilPointerLeaves() {
  picker.classList.add('qp-suppressed');
  picker.addEventListener('mouseleave', () => picker.classList.remove('qp-suppressed'), { once: true });
  if (picker.contains(document.activeElement)) document.activeElement.blur();
}

function sendPrompt(text) {
  collapseUntilPointerLeaves();
  submitPrompt(text);
}

function openPromptSettings() {
  collapseUntilPointerLeaves();
  document.getElementById('settings-btn').click();
  document.querySelector('#settings-dialog .settings-nav-item[data-page="sessions"]')?.click();
  settingsGroup.scrollIntoView({ block: 'nearest' });
}

// Called by sessions' updateSessionBar: the tab belongs to a live session's
// terminal view (an archived one has no input to type into). center.js hides it
// together with the terminals when a file or other overlay takes the centre.
export function showQuickPromptsFor(session) {
  picker.hidden = !session || !!session.archived;
}

// --- Settings editor (Settings → Sessions → Quick prompts) ---

function collectSettingsPrompts() {
  return [...settingsList.querySelectorAll('.qp-row input')].map((input) => input.value);
}

function addSettingsRow(text = '', after = null) {
  const row = document.createElement('div');
  row.className = 'qp-row';
  const input = document.createElement('input');
  input.type = 'text';
  input.spellcheck = false;
  input.value = text;
  input.dataset.i18nPlaceholder = 'settings.quickPromptsPlaceholder';
  input.placeholder = t('settings.quickPromptsPlaceholder');
  input.addEventListener('input', () => saveCurrentPrompts(collectSettingsPrompts()));
  // Enter opens the next row, so a list can be typed out without the mouse.
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    addSettingsRow('', row).focus();
  });
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'qp-remove';
  remove.dataset.i18nTitle = 'settings.quickPromptsRemove';
  remove.title = t('settings.quickPromptsRemove');
  remove.setAttribute('aria-label', remove.title);
  remove.textContent = '×';
  remove.onclick = () => {
    row.remove();
    saveCurrentPrompts(collectSettingsPrompts());
  };
  row.append(input, remove);
  if (after) after.after(row);
  else settingsList.append(row);
  return input;
}

function renderSettingsRows() {
  const { project, unreadable, prompts } = stored;
  settingsList.replaceChildren();
  settingsAddBtn.disabled = !project || unreadable;
  settingsProjectPrefix.hidden = !project;
  settingsUnreadable.hidden = !unreadable;
  if (project) {
    delete settingsProject.dataset.i18n;
    settingsProject.textContent = project.split(/[\\/]/).filter(Boolean).pop();
  } else {
    settingsProject.dataset.i18n = 'settings.quickPromptsNoProject';
    settingsProject.textContent = t('settings.quickPromptsNoProject');
  }
  for (const text of prompts) addSettingsRow(text);
}

// Re-read the open project's file and redraw if it differs from what is shown: it
// can change outside the app (git pull, an editor). Called on startup, on every
// folder change, when settings open and when the picker is hovered.
export async function refreshQuickPrompts() {
  let latest;
  try { latest = await moveLegacyPromptsIntoProject(await window.api.getQuickPrompts()); }
  catch (err) { console.error('[quick-prompts load]', err); latest = NO_PROJECT; }
  if (JSON.stringify(latest) === JSON.stringify(stored)) return;
  stored = latest;
  renderPicker();
  renderSettingsRows();
}

// Drawn from memory first so the dialog opens complete; the redraw also drops rows
// left blank last time (they were never saved).
export function openQuickPromptSettings() {
  renderSettingsRows();
  refreshQuickPrompts();
}

// `submit(text)` types a prompt into the active session and presses Enter; it is
// injected (rather than imported from sessions.js) because sessions.js imports
// showQuickPromptsFor from here.
export function initQuickPrompts({ submit }) {
  submitPrompt = submit;
  settingsAddBtn.onclick = () => addSettingsRow().focus();
  picker.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && picker.contains(document.activeElement)) document.activeElement.blur();
  });
  pickerHandle.onclick = () => pickerList.querySelector('.qp-item')?.focus();
  picker.addEventListener('mouseenter', refreshQuickPrompts);
  renderPicker();
  renderSettingsRows();
  refreshQuickPrompts();
}
