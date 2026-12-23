// User settings: theme + language. Both persist to localStorage and apply
// instantly. The dialog (gear button in the top toolbar) lets the user switch
// either; the rest of the app reads nothing here — theme flows through CSS
// custom properties and language through data-i18n attributes.
import {
  availableLocales, currentLocale, setLocale, applyTranslations, pickLocale, t,
} from '../i18n/index.js';
import { refreshTermThemes } from './shared/terminal.js';
import { EFFORTS, DEFAULT_EFFORT, effortsForFamily, effortNameForFamily } from './shared/effort-levels.js';
// The badge reads the ladder through here (the model/effort facade), not around it.
export { DEFAULT_EFFORT } from './shared/effort-levels.js';
import {
  SOUNDS, getSound, setSound, playNotification, getVolume, setVolume,
} from './shared/notify.js';
import {
  isSessionDiffBadgeEnabled, setSessionDiffBadge, isContextBadgeEnabled, setContextBadgeEnabled, getContextBadgeMode, setContextBadgeMode, isQuickEffortButtonsEnabled, setQuickEffortButtons, isQuickModelButtonsEnabled, setQuickModelButtons, isEffortStepButtonsEnabled, setEffortStepButtons,
  isOsNotificationsEnabled, setOsNotificationsEnabled, isDoubleSessionEnabled, setDoubleSessionEnabled,
  getQuickModels, setQuickModels,
} from './sessions.js';
import { MAX_QUICK_MODELS, moveItem, quickModelButtonLabel } from './shared/quick-models.js';
import { initCustomModels, refreshCustomModels } from './custom-models.js';
import { initVoice, refreshVoiceSection } from './voice.js';
import { initEditorSettingsSection, refreshEditorSettingsSection } from './editor/settings-section.js';
import { initSettingsNav } from './settings-nav.js';
import { openQuickPromptSettings } from './quick-prompts.js';
import { refreshWorktreeCopySetting } from './worktrees.js';
import { initAgentsSettings, refreshAgentsSettings } from './agents-settings.js';

// Theme registry — the source of truth for the dropdown. Each id must have a
// matching [data-theme="<id>"] block in src/styles/themes.css (except "dark",
// which is the base :root palette and needs no override). Add a theme by adding
// an entry here and its CSS block.
export const THEMES = [
  { id: 'dark', name: 'Dark' },
  { id: 'light', name: 'Light' },
  { id: 'midnight', name: 'Midnight' },
  { id: 'solarized', name: 'Solarized' },
  { id: 'high-contrast', name: 'High Contrast' },
  { id: 'blender', name: 'Blender' },
  { id: 'dracula', name: 'Dracula' },
  { id: 'nord', name: 'Nord' },
  { id: 'monokai', name: 'Monokai' },
  { id: 'one-dark', name: 'One Dark' },
  { id: 'gruvbox', name: 'Gruvbox' },
  { id: 'catppuccin', name: 'Catppuccin Mocha' },
  { id: 'tokyo-night', name: 'Tokyo Night' },
  { id: 'solarized-light', name: 'Solarized Light' },
  { id: 'rose-pine', name: 'Rosé Pine' },
  { id: 'everforest', name: 'Everforest' },
  { id: 'kanagawa', name: 'Kanagawa' },
  { id: 'catppuccin-latte', name: 'Catppuccin Latte' },
];

// Selectable agent models. The id is what the `claude` CLI reads from
// ANTHROPIC_MODEL (main session) / CLAUDE_CODE_SUBAGENT_MODEL (Explore/Plan/
// general-purpose/Task subagents); `default` is the sentinel that sets no env var
// (the CLI resolves the model normally, subagents inheriting the main model). The
// `name` is just shown in the dropdown — labels stay untranslated since they're
// product/model names. Edit this list to expose more models. The main process
// builds the env from the chosen id (see src/main/agent-models.js).
export const MODELS = [
  { id: 'default', name: 'Default (inherit)' },
  { id: 'fable', name: 'Fable' },
  { id: 'opus', name: 'Opus' },
  { id: 'sonnet', name: 'Sonnet' },
  { id: 'haiku', name: 'Haiku' },
];
// The OpenAI Codex CLI's models. A `codex:` id spawns the `codex` binary instead
// of `claude` (see src/main/agent-providers.js), and the session is locked to the
// codex family for life. Offered while "Run GPT in Claude Code" is off (the default).
const CODEX_MODELS = [
  { id: 'codex:astra', name: 'Astra (latest, Codex)' },
  { id: 'codex:sol', name: 'Sol (latest, Codex)' },
  { id: 'codex:terra', name: 'Terra (latest, Codex)' },
  { id: 'codex:luna', name: 'Luna (latest, Codex)' },
];
// Google's Antigravity CLI (`agy`). An `agy:` id spawns the `agy` binary. Each row is a base
// model; its effort level rides separately (the effort badge) and main joins the two into
// the id `agy models` lists (see agyModelWithEffort in src/main/agy-lib.js).
const AGY_MODELS = [
  { id: 'agy:gemini-4-neon', name: 'Neon (Antigravity)' },
  { id: 'agy:gemini-4-hydrogen', name: 'Hydrogen (Antigravity)' },
  // Orchestrator mode: Neon plans, Hydrogen executes. Its stops are baked into the one id.
  { id: 'agy:gemini-pro-orchestrator-neon', name: 'Orchestrator: Neon + Hydrogen (Antigravity)' },
];
// SSB's Evren LLM platform, run through the `claude` CLI (see provider-accounts-lib.js).
// Frozen for life like a local model: the endpoint and model names are baked into the spawn env.
const EVREN_MODELS = [
  { id: 'evren:glm-5.3', name: 'GLM 5.3 (Evren)' },
  { id: 'evren:deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash (Evren)' },
];
// DeepSeek's own API (Anthropic-compatible), run through the `claude` CLI and billed to
// the DeepSeek key active in the account menu. Frozen for life like an Evren model.
const DEEPSEEK_MODELS = [
  { id: 'deepseek:deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
  { id: 'deepseek:deepseek-flash', name: 'DeepSeek V4.1 Flash' },
];
// Claude Code running on a ChatGPT login: the account proxy translates to the Codex
// backend (see chatgpt-translate-lib.js). Frozen for life like an Evren model.
export const CHATGPT_MODELS = [
  { id: 'chatgpt:sol', name: 'Sol (ChatGPT via Claude Code)' },
  { id: 'chatgpt:astra', name: 'Astra (ChatGPT via Claude Code)' },
  { id: 'chatgpt:terra', name: 'Terra (ChatGPT via Claude Code)' },
  { id: 'chatgpt:luna', name: 'Luna (ChatGPT via Claude Code)' },
];
const DEFAULT_MODEL = 'default';

const STORE = {
  theme: 'ide.theme', locale: 'ide.locale',
  model: 'ide.sessionModel', subagentModel: 'ide.subagentModel', commitModel: 'ide.commitModel',
  effort: 'ide.sessionEffort',
  statusLine: 'ide.statusLine',
  // Mirrored to main (settings store), which reads the same key — see GPT_VIA_CLAUDE_CODE_KEY.
  gptViaClaudeCode: 'ide.gptViaClaudeCode',
  toolHooks: 'ide.toolHooks',
  // Read by main (cleanupMode in worktrees-lib.js) when a session is archived or deleted.
  worktreeCleanup: 'ide.worktreeCleanup',
};
const DEFAULT_THEME = 'dark';
const DEFAULT_WORKTREE_CLEANUP = 'archive';

// The per-session token/cost meter (Claude statusLine). Default on; stored here
// but *applied in main* at spawn time, so the value is pushed over IPC. A live
// session keeps the meter it spawned with — the toggle affects the next session.
function isStatusLineEnabled() {
  return localStorage.getItem(STORE.statusLine) !== '0';
}
export function setStatusLineEnabled(on) {
  localStorage.setItem(STORE.statusLine, on ? '1' : '0');
  window.api?.setStatusLineEnabled?.(on);
}

// Whether spawned sessions hook every tool call (default) or only the few tools
// that drive status, asks and edit tracking — the light mode for sessions that
// run many subagents. Applied in main at spawn time, like the token meter.
function isToolHooksEnabled() {
  return localStorage.getItem(STORE.toolHooks) !== '0';
}
export function setToolHooksEnabled(on) {
  localStorage.setItem(STORE.toolHooks, on ? '1' : '0');
  window.api?.setToolHooksEnabled?.(on);
}

// An `ollama:<name>` model id (an installed custom model). Kept as an inline
// check so the renderer doesn't reach into the main-process ollama-models-lib.
const isOllamaId = (v) => typeof v === 'string' && v.startsWith('ollama:');
const isCodexId = (v) => typeof v === 'string' && v.startsWith('codex:');
const isAgyId = (v) => typeof v === 'string' && v.startsWith('agy:');
const isEvrenId = (v) => typeof v === 'string' && v.startsWith('evren:');
const isDeepseekId = (v) => typeof v === 'string' && v.startsWith('deepseek:');
const isChatgptId = (v) => typeof v === 'string' && v.startsWith('chatgpt:');

// Which CLI family a model id runs on — the renderer mirror of the main
// process's agent-providers.modelFamily. A session may only switch models
// within its family (and never off a local model), so every model menu filters
// its rows through switchableModels().
export function modelFamily(id) {
  if (isCodexId(id)) return 'codex';
  if (isAgyId(id)) return 'agy';
  if (isOllamaId(id)) return 'ollama';
  if (isEvrenId(id)) return 'evren';
  if (isDeepseekId(id)) return 'deepseek';
  if (isChatgptId(id)) return 'chatgpt';
  return 'claude';
}
export function switchableModels(currentId) {
  const family = modelFamily(currentId);
  if (family === 'ollama' || family === 'evren' || family === 'deepseek' || family === 'chatgpt') return []; // a local or Evren model is fixed for life
  if (family === 'agy') return AGY_MODELS;
  if (family === 'codex') return CODEX_MODELS; // an older Codex CLI session, hidden from new-session menus
  return getMergedModels().filter((m) => modelFamily(m.id) === family);
}

// The effort ladder a session may pick from — its model's family owns it, so a Codex
// session offers Codex's stops and everything else offers the CLI's. Main enforces the
// same split (set-session-effort), so a stale menu can't sneak a level through.
export function effortsFor(modelId) {
  return effortsForFamily(modelFamily(modelId));
}
export function effortName(id, modelId) {
  return effortNameForFamily(id, modelFamily(modelId));
}

// Installed Ollama custom models, cached for the dropdowns/caret menu/badge.
// Each row is { id: 'ollama:<name>', name, size, req, fit }. Refreshed from main
// on startup, on the Custom Models section, and on the `ollama-models-changed`
// push; consumers re-render off the `ollama-models-updated` window event.
let ollamaModels = [];
export function getOllamaModels() { return ollamaModels; }
async function refreshOllamaModels() {
  try { ollamaModels = (await window.api?.ollamaList?.()) || []; }
  catch { ollamaModels = []; }
  return ollamaModels;
}
// Settings → Agent models → "Run GPT in Claude Code". Off (the default): GPT models
// run on the Codex CLI. On: the same models run inside Claude Code through the proxy.
// Only new sessions follow a change; live ones keep the CLI they started on.
export function isGptViaClaudeCode() {
  return localStorage.getItem(STORE.gptViaClaudeCode) === '1';
}
function setGptViaClaudeCode(on) {
  localStorage.setItem(STORE.gptViaClaudeCode, on ? '1' : '0');
}
// The GPT rows new-session menus offer: one family list, on the chosen route.
function gptModels() { return isGptViaClaudeCode() ? CHATGPT_MODELS : CODEX_MODELS; }

// Puts a GPT model id on the chosen route, keeping its family (`codex:sol` ⇄
// `chatgpt:sol`; an older versioned `codex:gpt-5.4-sol` too). Other ids pass through.
// Mirror of gptModelIdForRoute in src/main/provider-accounts-lib.js.
export function gptModelId(id) {
  if (typeof id !== 'string') return id;
  const family = id.match(/(sol|astra|terra|luna)$/)?.[1] || 'sol';
  if (isGptViaClaudeCode() && isCodexId(id)) return `chatgpt:${family}`;
  if (!isGptViaClaudeCode() && isChatgptId(id)) return `codex:${family}`;
  return id;
}

// The full list the model UIs draw from: static Claude models, Evren, DeepSeek, GPT
// (on the chosen route), then installed Ollama models. Ids are namespaced so they never collide.
export function getMergedModels() { return [...MODELS, ...EVREN_MODELS, ...DEEPSEEK_MODELS, ...gptModels(), ...AGY_MODELS, ...ollamaModels]; }
// Human label for any model id (Claude alias, `codex:<model>` or `ollama:<name>`).
export function modelLabel(id) {
  const known = MODELS.find((m) => m.id === id) || CODEX_MODELS.find((m) => m.id === id) || AGY_MODELS.find((m) => m.id === id) || EVREN_MODELS.find((m) => m.id === id) || DEEPSEEK_MODELS.find((m) => m.id === id) || CHATGPT_MODELS.find((m) => m.id === id);
  if (known) return known.name;
  if (isCodexId(id)) return id.slice('codex:'.length);
  if (isAgyId(id)) return id.slice('agy:'.length);
  if (isOllamaId(id)) return id.slice('ollama:'.length);
  return id;
}

// The default model a new session spawns with, read by sessions.js at creation
// (and pre-filled into the per-session picker). A stored value that's neither a
// known Claude model nor an Ollama id (e.g. a model removed from the list) falls
// back to the inherit default. An uninstalled Ollama id is left as-is here (we
// can't check installs synchronously); the session simply fails to route and the
// user re-picks — the menu self-heals when it re-renders from the live list.
function readModel(key) {
  const v = gptModelId(localStorage.getItem(key));
  return isKnownModel(v) ? v : DEFAULT_MODEL;
}
function isKnownModel(id) {
  return [...MODELS, ...EVREN_MODELS, ...DEEPSEEK_MODELS, ...gptModels(), ...AGY_MODELS].some((m) => m.id === id) || isOllamaId(id);
}
export function getSessionModel() { return readModel(STORE.model); }
// Subagents run inside the `claude` CLI, which has no route to Antigravity.
export function getSubagentModel() {
  const id = readModel(STORE.subagentModel);
  return isAgyId(id) ? DEFAULT_MODEL : id;
}

// Remember the last model chosen from the per-session picker so it sticks as the
// default for the next session. Unknown ids fall back to the inherit default.
export function setSessionModel(id) {
  const v = gptModelId(id);
  localStorage.setItem(STORE.model, isKnownModel(v) ? v : DEFAULT_MODEL);
}

// The last effort chosen from the per-session badge, reused as the starting level for
// the next session. Stored without a family: the ladders overlap, and main clamps what
// doesn't fit (a remembered `max` landing on a Codex session) at creation, so the raw
// last pick is the honest thing to keep here.
export function getSessionEffort() {
  const v = localStorage.getItem(STORE.effort);
  return EFFORTS.some((e) => e.id === v) ? v : DEFAULT_EFFORT;
}

export function setSessionEffort(id) {
  if (EFFORTS.some((e) => e.id === id)) localStorage.setItem(STORE.effort, id);
}

function applyTheme(id) {
  const known = THEMES.some((t) => t.id === id) ? id : DEFAULT_THEME;
  document.documentElement.dataset.theme = known;
  // Terminals render to a canvas and can't pick up the new CSS variables on
  // their own, so push the refreshed palette into every open terminal.
  refreshTermThemes();
}

// Advance to the next theme in the registry (wrapping), persisting and applying
// it. Exposed for the Command Palette's "Color Theme: Next" command so the user
// can flip themes without opening Settings.
export function cycleTheme() {
  const current = document.documentElement.dataset.theme || DEFAULT_THEME;
  const i = THEMES.findIndex((th) => th.id === current);
  const next = THEMES[(i + 1) % THEMES.length].id;
  localStorage.setItem(STORE.theme, next);
  applyTheme(next);
}

// One card per theme, each drawing a miniature window in that theme's own palette
// (the preview carries data-theme, so themes.css scopes the variables to it).
function renderThemeCards(grid, activeId, onPick) {
  const cards = THEMES.map((theme) => {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'theme-card';
    card.setAttribute('role', 'radio');
    card.setAttribute('aria-checked', String(theme.id === activeId));
    card.tabIndex = theme.id === activeId ? 0 : -1;
    card.dataset.themeId = theme.id;
    const preview = document.createElement('span');
    preview.className = 'theme-preview';
    preview.dataset.theme = theme.id;
    preview.innerHTML =
      '<span class="theme-preview-side"><i></i><i></i><i></i></span>' +
      '<span class="theme-preview-main"><i class="accent"></i><i></i><i class="short"></i><i class="green"></i></span>';
    const name = document.createElement('span');
    name.className = 'theme-card-name';
    name.textContent = theme.name;
    card.append(preview, name);
    card.onclick = () => onPick(theme.id);
    return card;
  });
  grid.replaceChildren(...cards);
}

function fillSelect(select, items, value) {
  select.innerHTML = '';
  for (const it of items) {
    const opt = document.createElement('option');
    opt.value = it.value;
    opt.textContent = it.label;
    if (it.value === value) opt.selected = true;
    select.appendChild(opt);
  }
}

export function initSettings() {
  const savedTheme = localStorage.getItem(STORE.theme) || DEFAULT_THEME;
  // First run on this device: seed the language from the system (the browser's
  // language list), falling back to English when none of ours match. Persisting
  // the pick means a later OS-language change won't silently switch the app.
  let savedLocale = localStorage.getItem(STORE.locale);
  if (!savedLocale) {
    savedLocale = pickLocale(navigator.languages || [navigator.language]);
    localStorage.setItem(STORE.locale, savedLocale);
  }

  applyTheme(savedTheme);
  setLocale(savedLocale);
  applyTranslations();
  // Push the saved token-meter preference to main before any session spawns, so
  // the very first session honours it (main defaults on until told otherwise).
  window.api?.setStatusLineEnabled?.(isStatusLineEnabled());
  window.api?.setToolHooksEnabled?.(isToolHooksEnabled());

  const dialog = document.getElementById('settings-dialog');
  const langSel = document.getElementById('settings-language');
  const themeGrid = document.getElementById('settings-theme-grid');
  const soundSel = document.getElementById('settings-sound');
  const volumeInput = document.getElementById('settings-volume');
  const volumeValue = document.getElementById('settings-volume-value');
  const sessionDiffBox = document.getElementById('settings-session-diff');
  const doubleSessionBox = document.getElementById('settings-double-session');
  const statusLineBox = document.getElementById('settings-statusline');
  const contextBadgeBox = document.getElementById('settings-context-badge');
  const contextBadgeModeSel = document.getElementById('settings-context-badge-mode');
  const worktreeCleanupSel = document.getElementById('settings-worktree-cleanup');
  const toolHooksBox = document.getElementById('settings-tool-hooks');
  const gptViaClaudeCodeBox = document.getElementById('settings-gpt-via-claude-code');
  const quickEffortBox = document.getElementById('settings-quick-effort');
  const quickModelBox = document.getElementById('settings-quick-model');
  const effortStepBox = document.getElementById('settings-effort-step');
  const osNotifyBox = document.getElementById('settings-notifications');
  const modelSel = document.getElementById('settings-model');
  const subagentSel = document.getElementById('settings-subagent-model');
  const commitSel = document.getElementById('settings-commit-model');

  langSel.onchange = () => {
    localStorage.setItem(STORE.locale, langSel.value);
    setLocale(langSel.value);
    applyTranslations();
    renderQuickModelEditor();
  };
  const pickTheme = (id) => {
    localStorage.setItem(STORE.theme, id);
    applyTheme(id);
    for (const card of themeGrid.children) {
      const selected = card.dataset.themeId === id;
      card.setAttribute('aria-checked', String(selected));
      card.tabIndex = selected ? 0 : -1;
    }
  };
  // Arrow keys move the selection like a native radio group.
  themeGrid.addEventListener('keydown', (event) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const cards = [...themeGrid.children];
    const current = cards.findIndex((card) => card.getAttribute('aria-checked') === 'true');
    const next = cards[(current + step + cards.length) % cards.length];
    pickTheme(next.dataset.themeId);
    next.focus();
  });
  // Persist the choice and immediately preview it, so picking a sound plays it.
  // "None" persists too and previews as silence (its empty notes play nothing).
  soundSel.onchange = () => {
    setSound(soundSel.value);
    playNotification(soundSel.value);
  };
  // Same persist-then-preview pattern as the sound picker, fired on `change`
  // (handle release) rather than `input` so dragging the slider doesn't replay
  // the chime on every tick.
  const showVolume = () => { volumeValue.textContent = `${volumeInput.value}%`; };
  volumeInput.oninput = showVolume;
  volumeInput.onchange = () => {
    setVolume(Number(volumeInput.value) / 100);
    playNotification(soundSel.value);
  };
  sessionDiffBox.onchange = () => setSessionDiffBadge(sessionDiffBox.checked);
  doubleSessionBox.onchange = () => setDoubleSessionEnabled(doubleSessionBox.checked);
  statusLineBox.onchange = () => setStatusLineEnabled(statusLineBox.checked);
  contextBadgeBox.onchange = () => {
    setContextBadgeEnabled(contextBadgeBox.checked);
    contextBadgeModeSel.disabled = !contextBadgeBox.checked;
  };
  contextBadgeModeSel.onchange = () => setContextBadgeMode(contextBadgeModeSel.value);
  worktreeCleanupSel.onchange = () => localStorage.setItem(STORE.worktreeCleanup, worktreeCleanupSel.value);
  toolHooksBox.onchange = () => setToolHooksEnabled(toolHooksBox.checked);
  gptViaClaudeCodeBox.onchange = () => {
    setGptViaClaudeCode(gptViaClaudeCodeBox.checked);
    // The GPT rows switch route, so saved defaults are re-read onto it.
    setSessionModel(getSessionModel());
    fillModelSelects();
    window.dispatchEvent(new CustomEvent('ollama-models-updated'));
  };
  quickEffortBox.onchange = () => setQuickEffortButtons(quickEffortBox.checked);
  quickModelBox.onchange = () => setQuickModelButtons(quickModelBox.checked);
  effortStepBox.onchange = () => setEffortStepButtons(effortStepBox.checked);
  osNotifyBox.onchange = () => setOsNotificationsEnabled(osNotifyBox.checked);
  // The model defaults apply to the *next* session created (and pre-fill the
  // per-session picker); live sessions keep the model they spawned with.
  modelSel.onchange = () => setSessionModel(modelSel.value);
  subagentSel.onchange = () => localStorage.setItem(STORE.subagentModel, subagentSel.value);
  commitSel.onchange = () => {
    localStorage.setItem(STORE.commitModel, commitSel.value);
    window.api?.settingsStoreChanges?.({ set: { [STORE.commitModel]: commitSel.value } });
  };

  // Fill the default-model dropdowns from the merged list. Kept in one place so an
  // Ollama install/uninstall re-renders them consistently.
  const fillModelSelects = () => {
    const opts = getMergedModels().map((m) => ({ value: m.id, label: modelLabel(m.id) }));
    fillSelect(modelSel, opts, getSessionModel());
    // Codex has no subagent-model override, so codex: rows would be a lie there.
    fillSelect(subagentSel, opts.filter((o) => !['codex', 'agy'].includes(modelFamily(o.value))), getSubagentModel());
    const selected = gptModelId(localStorage.getItem(STORE.commitModel) || 'auto');
    const commitOpts = [
      { value: 'auto', label: t('settings.commitModelAuto') },
      ...opts.filter((o) => o.value !== 'default' && modelFamily(o.value) !== 'agy'),
    ];
    if (!commitOpts.some((o) => o.value === selected)) commitOpts.push({ value: selected, label: modelLabel(selected) });
    fillSelect(commitSel, commitOpts, selected);
    renderQuickModelEditor();
  };

  // The quick-model editor: an ordered list (move up/down, remove) plus an "add" picker
  // offering every model from every platform that isn't already on a button.
  const quickModelList = document.getElementById('settings-quick-model-list');
  const quickModelAdd = document.getElementById('settings-quick-model-add');
  const renderQuickModelEditor = () => {
    const ids = getQuickModels();
    const commit = (next) => { setQuickModels(next); renderQuickModelEditor(); };
    const ICONS = {
      up: '<path d="m6 15 6-6 6 6"/>', down: '<path d="m6 9 6 6 6-6"/>', remove: '<path d="M6 6l12 12M18 6 6 18"/>',
    };
    const iconButton = (icon, label, disabled, onClick) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[icon]}</svg>`;
      b.title = b.ariaLabel = label;
      b.disabled = disabled;
      b.onclick = onClick;
      return b;
    };
    quickModelList.replaceChildren(...ids.map((id, i) => {
      const li = document.createElement('li');
      const index = document.createElement('span');
      index.className = 'qm-index';
      index.textContent = i + 1;
      const name = document.createElement('span');
      name.className = 'qm-name';
      name.textContent = quickModelButtonLabel(modelLabel(gptModelId(id)));
      name.title = modelLabel(gptModelId(id));
      li.append(
        index,
        name,
        iconButton('up', t('settings.quickModelUp'), i === 0, () => commit(moveItem(ids, i, i - 1))),
        iconButton('down', t('settings.quickModelDown'), i === ids.length - 1, () => commit(moveItem(ids, i, i + 1))),
        iconButton('remove', t('settings.quickModelRemove'), false, () => commit(ids.filter((_, j) => j !== i))),
      );
      return li;
    }));
    const full = ids.length >= MAX_QUICK_MODELS;
    const taken = new Set(ids.map(gptModelId));
    const candidates = getMergedModels().filter((m) => m.id !== 'default' && !taken.has(gptModelId(m.id)));
    fillSelect(quickModelAdd, [
      { value: '', label: full ? t('settings.quickModelFull').replace('{max}', MAX_QUICK_MODELS) : t('settings.quickModelAdd') },
      ...candidates.map((m) => ({ value: m.id, label: modelLabel(m.id) })),
    ], '');
    quickModelAdd.disabled = full;
  };
  quickModelAdd.onchange = () => {
    if (quickModelAdd.value) setQuickModels([...getQuickModels(), quickModelAdd.value]);
    renderQuickModelEditor();
  };

  const open = async () => {
    fillSelect(
      langSel,
      availableLocales().map((m) => ({ value: m.code, label: m.name })),
      currentLocale(),
    );
    renderThemeCards(themeGrid, document.documentElement.dataset.theme, pickTheme);
    fillSelect(
      soundSel,
      SOUNDS.map((s) => ({
        value: s.id,
        label: s.id === 'none' ? t('settings.soundNone') : s.name,
      })),
      getSound(),
    );
    volumeInput.value = String(Math.round(getVolume() * 100));
    showVolume();
    // Fill the dropdowns from the cached Ollama list right away so the dialog can
    // open instantly; the refresh below updates them if anything changed.
    fillModelSelects();
    sessionDiffBox.checked = isSessionDiffBadgeEnabled();
    doubleSessionBox.checked = isDoubleSessionEnabled();
    statusLineBox.checked = isStatusLineEnabled();
    contextBadgeBox.checked = isContextBadgeEnabled();
    contextBadgeModeSel.value = getContextBadgeMode();
    worktreeCleanupSel.value = localStorage.getItem(STORE.worktreeCleanup) || DEFAULT_WORKTREE_CLEANUP;
    contextBadgeModeSel.disabled = !contextBadgeBox.checked;
    toolHooksBox.checked = isToolHooksEnabled();
    gptViaClaudeCodeBox.checked = isGptViaClaudeCode();
    quickEffortBox.checked = isQuickEffortButtonsEnabled();
    quickModelBox.checked = isQuickModelButtonsEnabled();
    effortStepBox.checked = isEffortStepButtonsEnabled();
    osNotifyBox.checked = isOsNotificationsEnabled();
    refreshEditorSettingsSection();
    openQuickPromptSettings();
    refreshWorktreeCopySetting();
    refreshAgentsSettings();
    resetSettingsNav();
    dialog.showModal();
    // Refresh installed Ollama models and the Custom Models section after the
    // dialog is up — these touch the (possibly not-yet-running) engine, so keep
    // them off the open path and re-fill the dropdowns when they resolve.
    refreshOllamaModels().then(() => { if (dialog.open) fillModelSelects(); });
    refreshCustomModels();
    // Same reason: it asks main what voice weights are actually on disk.
    refreshVoiceSection();
  };

  document.getElementById('settings-btn').onclick = open;
  document.getElementById('settings-close').onclick = () => dialog.close();
  // Clicking the dimmed backdrop (outside the dialog box) closes it too.
  dialog.addEventListener('mousedown', (event) => {
    if (event.target === dialog) dialog.close();
  });

  // The Custom Models section (install/uninstall Ollama models) lives in its own
  // module; it calls back here to refresh the shared cache when the model set
  // changes, and re-fills the default-model dropdowns if the dialog is open.
  // Voice input (dictate-on-hover) owns its own settings row, IPC and mic capture;
  // it only needs to be started once, from here, like the Custom Models section.
  initVoice();
  initEditorSettingsSection();
  initAgentsSettings();
  const resetSettingsNav = initSettingsNav();

  initCustomModels(async () => {
    await refreshOllamaModels();
    if (dialog.open) fillModelSelects();
  });

  // Keep the shared cache warm from startup so the New-session caret menu lists
  // installed models before the settings dialog is ever opened. A model
  // installed/removed anywhere (incl. from a phone-driven desktop) refreshes it.
  refreshOllamaModels().then(() => window.dispatchEvent(new CustomEvent('ollama-models-updated')));
  window.api?.onOllamaModelsChanged?.(() => {
    refreshOllamaModels().then(() => {
      if (dialog.open) fillModelSelects();
      window.dispatchEvent(new CustomEvent('ollama-models-updated'));
    });
  });
}
