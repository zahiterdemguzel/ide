import { t } from '../i18n/index.js';
import { openDialog } from './shared/dialog.js';
import { promptText } from './shared/prompt.js';
import { confirmDialog } from './shared/confirm.js';
import {
  createTerminal, FitAddon, attachClipboard, trackTermTheme, untrackTermTheme, attachRenderer,
} from './shared/terminal.js';
import { registerTerminalLinks } from './terminal-links.js';
import {
  fiveHourUtilization, switchPromptKey, rankSwitchTargets, usageLevel, accountInitials, reloginPromptKey,
  autoSwitchKey, pickAutoSwitchTarget, rowUsageWindows,
  formatUsd, parseUsdInput, accountProviderForModel,
} from './shared/account-switch.js';
import { budgetLeftText, budgetTooltip, refreshUsageMeter } from './usage-meter.js';

// --- toolbar account switcher (multiple Claude accounts) ---
// A pill left of the usage meter names the active Claude account; its menu lists
// every account with its 5-hour usage, switches with one click, and adds or signs
// in accounts. Each account is its own Claude Code config folder in main (see
// src/main/accounts.js), so switching never signs anyone out. When the active
// account crosses 95% of its 5-hour window, the user is asked whether to switch;
// at 98% of any window it switches on its own, but only to an account the user
// left allowed for auto-switching (toggled per account in the menu).

const switcher = document.getElementById('account-switcher');
const button = document.getElementById('account-btn');
const avatar = document.getElementById('account-avatar');
const nameLabel = document.getElementById('account-name');
const menu = document.getElementById('account-menu');

let state = { activeId: '', accounts: [] };
let accountsLoaded = false; // the pill stays hidden until the first list, so it never flashes "Sign in"
let sessionProvider = 'claude'; // account provider of the currently open session
let firstLoad = Promise.resolve(); // settles once the account list has been read
let usageById = {};
const LOGIN_POLL_MS = 5 * 60 * 1000;

const PROMPTED_KEY = 'ide.accountSwitchPrompted';
// Questions already asked — a switch per account + 5-hour window, a re-login per
// account + login — so "Not now" sticks until the situation changes, across restarts.
const prompted = new Set(readPrompted());
function readPrompted() {
  try { return JSON.parse(localStorage.getItem(PROMPTED_KEY)) || []; } catch { return []; }
}
function rememberPrompted(key) {
  prompted.add(key);
  try { localStorage.setItem(PROMPTED_KEY, JSON.stringify([...prompted].slice(-20))); } catch {}
}

function displayName(account) {
  return account.name;
}

function activeAccount() {
  return state.accounts.find((a) => a.id === state.activeId) || state.accounts[0] || null;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const WINDOW_LABEL_KEYS = { '5h': 'usage.session', '7d': 'usage.weekly', budget: 'usage.budget' };
const ICON_RESET_CLOCK = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>';

// Both usage windows stacked like the toolbar meter: label · bar · % · "resets in …".
function usageMeter(view) {
  const windows = rowUsageWindows(view);
  if (!windows.length) return null;
  const meter = el('span', 'acct-usage');
  for (const w of windows) {
    const pct = Math.round(w.utilization * 100);
    const resetText = w.resetIn ? t('usage.resetsIn').replace('{t}', w.resetIn) : '';
    const label = el('span', 'acct-usage-label', t(WINDOW_LABEL_KEYS[w.key]));
    const bar = el('span', 'acct-usage-bar');
    const fill = el('span', 'acct-usage-fill');
    fill.style.width = `${pct}%`;
    fill.dataset.level = usageLevel(w.utilization);
    bar.append(fill);
    // Just the countdown (with a reset glyph) to keep the row narrow; the tooltip spells it out.
    // A spending limit shows the dollars left there instead.
    const reset = el('span', 'acct-usage-reset');
    if (w.key === 'budget') reset.append(budgetLeftText(w));
    else {
      if (w.resetIn) reset.innerHTML = ICON_RESET_CLOCK;
      reset.append(w.resetIn);
    }
    const tip = w.key === 'budget' ? budgetTooltip(w)
      : `${t(WINDOW_LABEL_KEYS[w.key])}: ${pct}% ${t('usage.used')}` + (resetText ? ` · ${resetText}` : '');
    for (const cell of [label, bar, reset]) cell.title = tip;
    meter.append(label, bar, el('span', 'acct-usage-pct', `${pct}%`), reset);
  }
  return meter;
}

// One account as a row: avatar, name over email, and its 5-hour + weekly usage.
// Shared by the toolbar menu and the switch prompt, so both read the same.
function accountRow(account, usageView, { active = false } = {}) {
  const row = el('div', 'acct-row');
  if (active) row.classList.add('is-active');
  const badge = el('span', 'acct-avatar', accountInitials(displayName(account)));
  const text = el('span', 'acct-text');
  text.append(el('span', 'acct-row-name', displayName(account)));
  const expired = account.login === 'expired';
  const detail = isApiKey(account) ? apiKeyDetail(account)
    : account.loggedIn ? (account.email || account.orgName || '')
      : expired ? t('accounts.loginExpired') : t('accounts.signedOut');
  const sub = el('span', 'acct-row-sub', detail);
  if (expired) sub.classList.add('is-error');
  else if (!account.loggedIn) sub.classList.add('is-warn');
  text.append(sub);
  row.append(badge, text);
  const meter = usageMeter(usageView);
  if (meter) row.append(meter);
  return row;
}

function isApiKey(account) {
  return account && account.kind === 'apiKey';
}

// "API key · sk-ant-…abcd" (main sends the masked key in place of an email), plus
// what was spent when no limit draws a meter for it.
function apiKeyDetail(account) {
  if (!account.loggedIn) return t('accounts.apiKeyMissing');
  const budget = account.budget || {};
  const spent = !budget.limitUsd && budget.spentUsd > 0
    ? ` · ${t(budget.period === 'total' ? 'accounts.spentTotal' : 'accounts.spentMonth').replace('{amount}', formatUsd(budget.spentUsd))}`
    : '';
  return `${t('accounts.apiKeyLabel')} · ${account.email}${spent}`;
}

function activeProviderEntry(provider) {
  const view = providerState[provider];
  if (!view || !Array.isArray(view.entries)) return null;
  return view.entries.find((e) => e.id === view.activeId) || view.entries[0] || null;
}

function renderButton() {
  const isClaude = sessionProvider === 'claude';
  const account = isClaude ? activeAccount() : activeProviderEntry(sessionProvider);
  if (!isClaude && !providerState[sessionProvider]) {
    refreshProvider(sessionProvider);
    return;
  }
  if (!account && isClaude && !accountsLoaded) { switcher.hidden = true; return; }
  switcher.hidden = false;
  if (!account) {
    // No account added for this provider yet: the pill becomes the way to add one.
    avatar.textContent = '+';
    nameLabel.textContent = t('accounts.signInNeeded');
    nameLabel.dataset.i18n = 'accounts.signInNeeded';
    switcher.classList.add('is-expired');
    button.title = t('accounts.signInNeededTitle');
    return;
  }
  delete nameLabel.dataset.i18n;
  const name = displayName(account);
  avatar.textContent = accountInitials(name);
  nameLabel.textContent = name;
  const expired = account.login === 'expired';
  switcher.classList.toggle('is-expired', expired);
  const email = isClaude ? account.email : (!isKeyTab(sessionProvider) ? account.detail : '');
  button.title = expired ? t('accounts.loginExpiredTitle').replace('{name}', name)
    : email ? t('accounts.buttonTitleEmail').replace('{email}', email)
      : t('accounts.buttonTitle');
}

// `recheck` asks main to re-test the logins now instead of using its few-minute cache.
async function refreshAccounts({ recheck = false } = {}) {
  try {
    state = await window.api.listAccounts({ recheck });
  } catch {
    return;
  } finally {
    accountsLoaded = true;
  }
  renderButton();
  if (!menu.hidden) renderMenu();
  askToRenewExpiredLogin();
}

// --- menu ---

function iconButton(svgPath, title, onClick) {
  const b = el('button', 'acct-icon-btn');
  b.type = 'button';
  b.title = title;
  b.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${svgPath}</svg>`;
  b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
  return b;
}

const ICON_SIGN_IN = '<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><path d="m10 17 5-5-5-5"/><path d="M15 12H3"/>';
const ICON_RENAME = '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>';
const ICON_AUTO = '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>';
const ICON_AUTO_OFF = '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/><path d="M2 2l20 20"/>';
const ICON_REMOVE = '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>';
const ICON_LIMIT = '<path d="M12 2v20"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>';
const ICON_KEY = '<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/>';

// The menu's three tabs, each with its own independently chosen entry: the Codex
// account, the Claude account (the toolbar pill and usage meter follow this one) and
// the Evren and DeepSeek API keys. Claude is the default.
const TABS = ['codex', 'claude', 'agy', 'evren', 'deepseek'];
let activeTab = 'claude';
const providerState = { codex: null, agy: null, evren: null, deepseek: null };

// What differs between the CLI-login tabs and the API-key tabs.
const CLI_TABS = {
  codex: { addTitle: 'accounts.addCodex', switchBody: 'accounts.switchBodyCodex', termName: 'Codex login' },
  agy: { addTitle: 'accounts.addAgy', switchBody: 'accounts.switchBodyAgy', termName: 'Antigravity login' },
};
const KEY_TABS = {
  evren: { placeholder: 'evren_llm_…', addTitle: 'accounts.addEvrenKey', namePlaceholder: 'accounts.evrenNamePlaceholder', body: 'accounts.evrenKeyBody', invalid: 'accounts.evrenKeyInvalid' },
  deepseek: { placeholder: 'sk-…', addTitle: 'accounts.addDeepseekKey', namePlaceholder: 'accounts.deepseekNamePlaceholder', body: 'accounts.deepseekKeyBody', invalid: 'accounts.deepseekKeyInvalid' },
};
const isKeyTab = (provider) => provider in KEY_TABS;

function renderTabs() {
  const bar = el('div', 'acct-tabs');
  bar.setAttribute('role', 'tablist');
  for (const id of TABS) {
    const tab = el('button', 'acct-tab', t(`accounts.tab.${id}`));
    tab.type = 'button';
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', String(id === activeTab));
    tab.classList.toggle('is-active', id === activeTab);
    tab.addEventListener('click', () => selectTab(id));
    bar.append(tab);
  }
  return bar;
}

async function selectTab(id) {
  activeTab = id;
  renderMenu();
  if (id !== 'claude') await refreshProvider(id);
}

async function refreshProvider(provider) {
  try { providerState[provider] = await window.api.listProviderAccounts(provider); } catch { return; }
  if (provider === sessionProvider) renderButton();
  if (!menu.hidden && activeTab === provider) renderMenu();
}

function renderMenu() {
  menu.replaceChildren();
  menu.append(renderTabs());
  if (activeTab !== 'claude') { renderProviderMenu(activeTab); return; }
  for (const account of state.accounts) {
    const active = account.id === state.activeId;
    const row = accountRow(account, usageById[account.id], { active });
    row.setAttribute('role', 'menuitemradio');
    row.setAttribute('aria-checked', String(active));
    row.tabIndex = 0;
    // An expired login gets its one-click renew right in the row, always visible.
    if (account.login === 'expired') {
      const renew = el('button', 'acct-renew', t('accounts.renew'));
      renew.type = 'button';
      renew.title = t('accounts.renewTitle');
      renew.addEventListener('click', (e) => { e.stopPropagation(); signIn(account); });
      row.append(renew);
    }
    const actions = el('span', 'acct-actions');
    if (isApiKey(account)) {
      actions.append(iconButton(ICON_KEY, t('accounts.changeApiKey'), () => changeApiKey(account)));
      actions.append(iconButton(ICON_LIMIT, t('accounts.spendingLimit'), () => editSpendingLimit(account)));
    }
    else actions.append(iconButton(ICON_SIGN_IN, t('accounts.signIn'), () => signIn(account)));
    actions.append(iconButton(ICON_RENAME, t('accounts.rename'), () => rename(account)));
    // The auto-switch never picks an API-key account, so it has no toggle.
    if (!isApiKey(account)) actions.append(autoSwitchToggle(account));
    actions.append(iconButton(ICON_REMOVE, t('accounts.remove'), () => remove(account)));
    row.append(actions);
    // Kept visible outside the hover actions, so an opted-out account reads as such at a glance.
    if (account.autoSwitch === false && !isApiKey(account)) row.insertBefore(autoSwitchOffMark(), actions);
    const pick = () => (account.loggedIn ? switchTo(account.id) : signIn(account));
    row.addEventListener('click', pick);
    row.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
    menu.append(row);
  }
  const add = el('button', 'acct-add');
  add.type = 'button';
  add.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14"/><path d="M5 12h14"/></svg>';
  add.append(el('span', '', t('accounts.add')));
  add.addEventListener('click', () => { closeMenu(); addAccount(); });
  menu.append(el('div', 'acct-menu-sep'), add);
}

// --- Evren keys and Codex accounts ---

function providerRow(provider, entry, active) {
  const row = el('div', 'acct-row');
  if (active) row.classList.add('is-active');
  const text = el('span', 'acct-text');
  text.append(el('span', 'acct-row-name', entry.name));
  const expired = entry.login === 'expired';
  // A DeepSeek key shows its remaining prepaid balance next to the masked key.
  const signedInText = [entry.detail, entry.balance && t('accounts.balanceLeft').replace('{amount}', entry.balance)].filter(Boolean).join(' · ');
  const sub = el('span', 'acct-row-sub', entry.loggedIn ? signedInText : expired ? t('accounts.loginExpired') : t('accounts.signedOut'));
  if (expired) sub.classList.add('is-error');
  else if (!entry.loggedIn) sub.classList.add('is-warn');
  text.append(sub);
  row.append(el('span', 'acct-avatar', accountInitials(entry.name)), text);
  // A Codex account shows its plan windows (weekly, and 5-hour where the plan has one) like a Claude row.
  const meter = usageMeter(entry.usage);
  if (meter) row.append(meter);
  row.setAttribute('role', 'menuitemradio');
  row.setAttribute('aria-checked', String(active));
  row.tabIndex = 0;
  const actions = el('span', 'acct-actions');
  const reauth = () => (isKeyTab(provider) ? changeProviderKey(provider, entry) : signInCliProvider(provider, entry));
  actions.append(iconButton(isKeyTab(provider) ? ICON_KEY : ICON_SIGN_IN, t(isKeyTab(provider) ? 'accounts.changeApiKey' : 'accounts.signIn'), reauth));
  actions.append(iconButton(ICON_RENAME, t('accounts.rename'), () => renameProviderEntry(provider, entry)));
  actions.append(iconButton(ICON_REMOVE, t('accounts.remove'), () => removeProviderEntry(provider, entry)));
  row.append(actions);
  const pick = () => (entry.loggedIn ? switchProviderTo(provider, entry.id) : reauth());
  row.addEventListener('click', pick);
  row.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
  return row;
}

function renderProviderMenu(provider) {
  const view = providerState[provider];
  if (!view) { menu.append(el('div', 'acct-menu-empty', t('accounts.loading'))); return; }
  menu.append(el('div', 'acct-menu-note', t(`accounts.note.${provider}`)));
  for (const entry of view.entries) menu.append(providerRow(provider, entry, entry.id === view.activeId));
  const add = el('button', 'acct-add');
  add.type = 'button';
  add.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14"/><path d="M5 12h14"/></svg>';
  add.append(el('span', '', t(isKeyTab(provider) ? KEY_TABS[provider].addTitle : CLI_TABS[provider].addTitle)));
  add.addEventListener('click', () => { closeMenu(); (isKeyTab(provider) ? addProviderKey(provider) : addCliProviderAccount(provider)); });
  menu.append(el('div', 'acct-menu-sep'), add);
}

async function switchProviderTo(provider, id) {
  closeMenu();
  const view = providerState[provider];
  if (view && id === view.activeId) return;
  await window.api.setActiveProviderAccount(provider, id);
}

// Asks for an API key until main accepts it or the user cancels.
async function askForProviderKey(provider, { title, save }) {
  const text = KEY_TABS[provider];
  let error = '';
  for (;;) {
    const key = await openDialog({
      title, body: t(text.body), label: t('accounts.apiKeyLabel'),
      input: { placeholder: text.placeholder, error, type: 'password' },
      cancelValue: null,
      buttons: [
        { label: t('accounts.cancel'), value: null, variant: 'secondary' },
        { label: t('accounts.saveApiKey'), value: (value) => value || null, variant: 'primary' },
      ],
    });
    if (!key) return false;
    const result = await save(key);
    if (!result || !result.error) { await refreshProvider(provider); return true; }
    error = t(result.error === 'rejected' ? 'accounts.apiKeyRejected' : text.invalid);
  }
}

async function addProviderKey(provider) {
  const text = KEY_TABS[provider];
  const name = await promptText({
    title: t(text.addTitle), label: t('accounts.nameLabel'),
    placeholder: t(text.namePlaceholder), ok: t('accounts.next'),
  });
  if (!name) return false;
  return askForProviderKey(provider, { title: t(text.addTitle), save: (key) => window.api.addProviderAccount(provider, name, key) });
}

// A new session on a key provider's model needs a key: with none saved, the add-key dialog opens first.
async function ensureProviderKey(provider) {
  let view = null;
  try { view = await window.api.listProviderAccounts(provider); } catch { return false; }
  if (view && view.entries.some((e) => e.loggedIn)) return true;
  providerState[provider] = view;
  return addProviderKey(provider);
}

// A new session needs a signed-in account for its model's provider: the IDE never
// falls back to the plain ~/.claude, ~/.codex or agy login. With none, this asks the
// user to add one (or sign the active one in again) and resolves whether they did.
export async function ensureSignedInAccount(model) {
  const provider = accountProviderForModel(model);
  if (isKeyTab(provider)) return ensureProviderKey(provider);
  if (provider === 'claude') return ensureClaudeAccount();
  return ensureCliProviderAccount(provider);
}

// The cached list answers the common case at once; only a miss pays for a fresh login check.
async function ensureClaudeAccount() {
  await firstLoad;
  if (activeAccount()?.loggedIn) return true;
  await refreshAccounts({ recheck: true });
  if (activeAccount()?.loggedIn) return true;
  const account = activeAccount();
  if (account) await signIn(account);
  else await addAccount();
  await refreshAccounts();
  return !!activeAccount()?.loggedIn;
}

async function ensureCliProviderAccount(provider) {
  if (activeProviderEntry(provider)?.loggedIn) return true;
  await refreshProvider(provider);
  const entry = activeProviderEntry(provider);
  if (entry?.loggedIn) return true;
  if (entry) await signInCliProvider(provider, entry);
  else await addCliProviderAccount(provider);
  await refreshProvider(provider);
  return !!activeProviderEntry(provider)?.loggedIn;
}

async function changeProviderKey(provider, entry) {
  closeMenu();
  await askForProviderKey(provider, {
    title: t('accounts.changeApiKeyTitle').replace('{name}', entry.name),
    save: (key) => window.api.setProviderKey(entry.id, key, provider),
  });
}

async function signInCliProvider(provider, entry) {
  closeMenu();
  const text = CLI_TABS[provider];
  const command = await window.api.providerLoginCommand(entry.id, provider);
  if (!command) return;
  await runLoginTerminal({ title: t('accounts.signInTitle').replace('{name}', entry.name), command, termName: text.termName });
  await refreshProvider(provider);
  const state = providerState[provider];
  const signedIn = state && state.entries.find((e) => e.id === entry.id);
  if (signedIn && signedIn.loggedIn && signedIn.id !== state.activeId) {
    const go = await confirmDialog({
      title: t('accounts.switchNowTitle').replace('{name}', signedIn.name), message: t(text.switchBody), ok: t('accounts.switch'),
    });
    if (go) await window.api.setActiveProviderAccount(provider, signedIn.id);
  }
}

async function addCliProviderAccount(provider) {
  const text = CLI_TABS[provider];
  const name = await promptText({
    title: t(text.addTitle), label: t('accounts.nameLabel'),
    placeholder: t('accounts.namePlaceholder'), ok: t('accounts.addOk'),
  });
  if (!name) return;
  const { entry } = await window.api.addProviderAccount(provider, name);
  await refreshProvider(provider);
  const state = providerState[provider];
  const added = state && state.entries.find((e) => e.id === entry.id);
  if (added) await signInCliProvider(provider, added);
}

async function renameProviderEntry(provider, entry) {
  closeMenu();
  const name = await promptText({ title: t('accounts.renameTitle'), label: t('accounts.nameLabel'), value: entry.name, ok: t('accounts.renameOk') });
  if (!name) return;
  providerState[provider] = await window.api.renameProviderAccount(provider, entry.id, name);
  if (provider === sessionProvider) renderButton();
}

async function removeProviderEntry(provider, entry) {
  closeMenu();
  const ok = await confirmDialog({
    title: t('accounts.removeTitle').replace('{name}', entry.name), message: t('accounts.removeBody'), ok: t('accounts.remove'), danger: true,
  });
  if (ok) {
    providerState[provider] = await window.api.removeProviderAccount(provider, entry.id);
    if (provider === sessionProvider) renderButton();
  }
}

// The per-account "may the 98% auto-switch pick this one" toggle (manual switching
// is never affected).
function autoSwitchToggle(account) {
  const allowed = account.autoSwitch !== false;
  const b = iconButton(allowed ? ICON_AUTO : ICON_AUTO_OFF,
    t(allowed ? 'accounts.autoSwitchOnTitle' : 'accounts.autoSwitchOffTitle'),
    () => setAutoSwitch(account, !allowed));
  b.setAttribute('aria-pressed', String(allowed));
  return b;
}

function autoSwitchOffMark() {
  const mark = el('span', 'acct-noauto');
  mark.title = t('accounts.autoSwitchOffTitle');
  mark.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICON_AUTO_OFF}</svg>`;
  return mark;
}

async function setAutoSwitch(account, allowed) {
  state = await window.api.setAccountAutoSwitch(account.id, allowed);
  if (!menu.hidden) renderMenu();
}

function openMenu() {
  renderMenu();
  // Fixed, anchored under the button's right edge: the toolbar clips overflow, so
  // an absolutely positioned menu inside it would be cut off.
  const anchor = button.getBoundingClientRect();
  menu.style.top = `${anchor.bottom + 6}px`;
  menu.style.right = `${Math.max(8, window.innerWidth - anchor.right)}px`;
  menu.hidden = false;
  button.setAttribute('aria-expanded', 'true');
  requestAnimationFrame(() => menu.classList.add('open'));
  // Statuses and usage are fetched on open (one tiny call per account), then the
  // rows repaint in place.
  refreshAccounts();
  if (activeTab !== 'claude') refreshProvider(activeTab);
  window.api.accountsUsage().then((u) => { usageById = u || {}; if (!menu.hidden) renderMenu(); }).catch(() => {});
}

function closeMenu() {
  menu.classList.remove('open');
  menu.hidden = true;
  button.setAttribute('aria-expanded', 'false');
}

// --- actions ---

// Main moves the open sessions over and pushes `account-changed`, which repaints
// the button and refreshes the usage meter (see initAccounts).
async function switchTo(id) {
  closeMenu();
  if (id === state.activeId) return;
  await window.api.setActiveAccount(id);
}

// Asks first whether the new entry is a claude.ai login or an API key; a login
// is signed in right after, a key is asked for (and checked) before it's added.
async function addAccount() {
  const kind = await openDialog({
    title: t('accounts.addTitle'),
    body: t('accounts.kindBody'),
    cancelValue: null,
    buttons: [
      { label: t('accounts.cancel'), value: null, variant: 'secondary' },
      { label: t('accounts.kindApiKey'), value: 'apiKey', variant: 'secondary' },
      { label: t('accounts.kindClaude'), value: 'claude', variant: 'primary' },
    ],
  });
  if (!kind) return;
  const name = await promptText({
    title: t(kind === 'apiKey' ? 'accounts.addApiKeyTitle' : 'accounts.addTitle'), label: t('accounts.nameLabel'),
    placeholder: t('accounts.namePlaceholder'), ok: t(kind === 'apiKey' ? 'accounts.next' : 'accounts.addOk'),
  });
  if (!name) return;
  if (kind === 'apiKey') {
    let addedId = null;
    const saved = await askForApiKey({
      title: t('accounts.addApiKeyTitle'),
      save: async (key) => {
        const result = await window.api.addAccount(name, 'apiKey', key);
        if (result && result.account) addedId = result.account.id;
        return result;
      },
    });
    // Offered right away; cancelling leaves the account without a limit.
    const added = saved && state.accounts.find((a) => a.id === addedId);
    if (added) await editSpendingLimit(added);
    return;
  }
  const { account } = await window.api.addAccount(name, 'claude');
  await refreshAccounts();
  const added = state.accounts.find((a) => a.id === account.id) || account;
  await signIn(added);
}

// Asks for an API key until `save(key)` accepts it ({ error } re-asks with the
// reason) or the user cancels. Main checks the key against the API before saving.
async function askForApiKey({ title, save }) {
  let error = '';
  for (;;) {
    const key = await openDialog({
      title,
      body: t('accounts.apiKeyBody'),
      label: t('accounts.apiKeyLabel'),
      input: { placeholder: 'sk-ant-…', error, type: 'password' },
      cancelValue: null,
      buttons: [
        { label: t('accounts.cancel'), value: null, variant: 'secondary' },
        { label: t('accounts.saveApiKey'), value: (text) => text || null, variant: 'primary' },
      ],
    });
    if (!key) return false;
    const result = await save(key);
    if (!result || !result.error) { await refreshAccounts(); return true; }
    error = t(result.error === 'rejected' ? 'accounts.apiKeyRejected' : 'accounts.apiKeyInvalid');
  }
}

// Sets, changes or removes an API-key account's spending limit (an empty amount
// means no limit), per month or in total, or starts the spend over at $0.
async function editSpendingLimit(account) {
  closeMenu();
  const budget = account.budget || { limitUsd: 0, period: 'month', spentUsd: 0 };
  const spentKey = budget.period === 'total' ? 'accounts.spentTotal' : 'accounts.spentMonth';
  let error = '';
  for (;;) {
    const choice = await openDialog({
      title: t('accounts.spendingLimitTitle').replace('{name}', displayName(account)),
      body: `${t('accounts.spendingLimitBody')}\n\n${t(spentKey).replace('{amount}', formatUsd(budget.spentUsd))}`,
      label: t('accounts.spendingLimitLabel'),
      input: { placeholder: '50', value: budget.limitUsd ? String(budget.limitUsd) : '', error },
      cancelValue: null,
      buttons: [
        { label: t('accounts.cancel'), value: null, variant: 'secondary' },
        ...(budget.spentUsd > 0 ? [{ label: t('accounts.resetSpent'), value: { reset: true }, variant: 'secondary' }] : []),
        { label: t('accounts.limitTotal'), value: (text) => ({ text, period: 'total' }), variant: 'secondary' },
        { label: t('accounts.limitMonthly'), value: (text) => ({ text, period: 'month' }), variant: 'primary' },
      ],
    });
    if (!choice) return;
    if (choice.reset) { state = await window.api.setAccountBudget(account.id, { reset: true }); break; }
    const limitUsd = parseUsdInput(choice.text);
    if (limitUsd === null) { error = t('accounts.spendingLimitInvalid'); continue; }
    state = await window.api.setAccountBudget(account.id, { limitUsd, period: choice.period });
    break;
  }
  renderButton();
  // The toolbar meter shows the active account's limit; repaint it now.
  if (account.id === state.activeId) refreshUsageMeter();
}

async function changeApiKey(account) {
  closeMenu();
  await askForApiKey({
    title: t('accounts.changeApiKeyTitle').replace('{name}', displayName(account)),
    save: (key) => window.api.setAccountApiKey(account.id, key),
  });
}

async function rename(account) {
  closeMenu();
  const name = await promptText({
    title: t('accounts.renameTitle'), label: t('accounts.nameLabel'),
    value: displayName(account), ok: t('accounts.renameOk'),
  });
  if (!name) return;
  state = await window.api.renameAccount(account.id, name);
  renderButton();
}

async function remove(account) {
  closeMenu();
  const ok = await confirmDialog({
    title: t('accounts.removeTitle').replace('{name}', displayName(account)),
    message: t('accounts.removeBody'),
    ok: t('accounts.remove'), danger: true,
  });
  if (!ok) return;
  state = await window.api.removeAccount(account.id);
  renderButton();
}

// Runs a sign-in command in a terminal embedded in a dialog and resolves once the
// dialog closed (the command exits after the browser login, which closes it too).
async function runLoginTerminal({ title, command, termName }) {
  const host = el('div', 'acct-term');
  let renderer = null;
  await openDialog({
    title,
    body: t('accounts.signInBody'),
    content: host,
    buttons: [{ label: t('accounts.done'), value: true, variant: 'primary' }],
    onOpen: ({ dlg, close }) => {
      dlg.classList.add('is-wide');
      login.close = close;
      const term = createTerminal();
      login.term = term;
      trackTermTheme(term);
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(host);
      renderer = attachRenderer(term);
      attachClipboard(term);
      registerTerminalLinks(term);
      term.onData((d) => { if (login.termId) window.api.termInput(login.termId, d); });
      requestAnimationFrame(async () => {
        try { fit.fit(); } catch { /* not laid out yet */ }
        const res = await window.api.termCreate({
          cols: term.cols || 80, rows: term.rows || 20, name: termName, kind: 'login', ...command,
        });
        const id = res && res.id;
        // Closed while the command was starting: teardown had no id to kill yet.
        if (login.term !== term) { if (id) window.api.termKill(id); return; }
        login.termId = id;
        if (res && res.error) { term.write(res.error); return; }
        term.focus();
      });
    },
  });
  if (login.termId) window.api.termKill(login.termId);
  if (renderer) renderer.dispose();
  if (login.term) { untrackTermTheme(login.term); login.term.dispose(); }
  Object.assign(login, { termId: null, term: null, close: null });
}

// The sign-in dialog's embedded terminal. One at a time; the term-data/term-exit
// listeners are registered once (initAccounts) and route by its id.
const login = { termId: null, term: null, close: null };

// Sign an account in with `claude auth login` in a terminal embedded in a dialog.
// The command exits once the browser login completes; the dialog then closes on
// its own and, if the account isn't the active one, offers to switch to it.
async function signIn(account) {
  if (isApiKey(account)) { await changeApiKey(account); return; }
  closeMenu();
  const command = await window.api.accountLoginCommand(account.id);
  if (!command) return;
  await runLoginTerminal({ title: t('accounts.signInTitle').replace('{name}', displayName(account)), command, termName: 'Claude login' });

  await refreshAccounts({ recheck: true });
  const signedIn = state.accounts.find((a) => a.id === account.id);
  if (signedIn && signedIn.loggedIn && signedIn.id !== state.activeId) {
    const go = await confirmDialog({
      title: t('accounts.switchNowTitle').replace('{name}', displayName(signedIn)),
      message: t('accounts.switchBody'),
      ok: t('accounts.switch'),
    });
    if (go) await switchTo(signedIn.id);
  }
}

// --- the 95% prompt ---

// One account question at a time: the switch prompt, the re-login prompt, or a sign-in.
let promptOpen = false;
// Bumped on every switch of the active account. The 95% prompt is about the account
// that was active when it was asked, so a switch makes it stale (see offerSwitch).
let accountGeneration = 0;
// Cancels the 95% prompt while it is on screen; null otherwise.
let closeSwitchPrompt = null;

let lastSwitchedTo = null;

function onActiveAccountSwitched(activeId) {
  if (activeId === lastSwitchedTo) return; // the auto-switch and main's confirmation both report it
  lastSwitchedTo = activeId;
  accountGeneration++;
  closeSwitchPrompt?.();
}

async function offerSwitch(key) {
  if (promptOpen) return;
  promptOpen = true;
  rememberPrompted(key);
  const askedGeneration = accountGeneration;
  const trackPrompt = ({ close }) => { closeSwitchPrompt = () => close(null); };
  try {
    await refreshAccounts();
    try { usageById = (await window.api.accountsUsage()) || {}; } catch {}
    // The 98% auto-switch (or the user) may have switched while usage was read.
    if (accountGeneration !== askedGeneration) return;
    const current = activeAccount();
    const pct = Math.round((fiveHourUtilization(usageById[current.id]) ?? 0.95) * 100);
    const targets = rankSwitchTargets(state.accounts, usageById, state.activeId).filter((r) => r.account.loggedIn);
    const title = t('accounts.limitTitle');
    const intro = `${t('accounts.limitBody').replace('{name}', displayName(current)).replace('{pct}', pct)}\n\n${t('accounts.autoSwitchHint')}`;

    if (!targets.length) {
      const add = await openDialog({
        title, body: `${intro}\n\n${t('accounts.limitNoOther')}`, singleton: 'account-switch', onOpen: trackPrompt,
        buttons: [
          { label: t('accounts.notNow'), value: false, variant: 'secondary' },
          { label: t('accounts.add'), value: true, variant: 'primary' },
        ],
        cancelValue: false,
      });
      if (add) await addAccount();
      return;
    }

    let chosen = targets[0].account.id;
    const list = el('div', 'acct-pick-list');
    list.setAttribute('role', 'radiogroup');
    const rows = targets.map(({ account }) => {
      const row = accountRow(account, usageById[account.id], { active: account.id === chosen });
      row.classList.add('is-choice');
      row.setAttribute('role', 'radio');
      row.addEventListener('click', () => {
        chosen = account.id;
        for (const r of rows) r.classList.toggle('is-active', r === row);
      });
      list.append(row);
      return row;
    });

    const pick = await openDialog({
      title, body: `${intro}\n\n${t('accounts.switchBody')}`, content: list, singleton: 'account-switch', onOpen: trackPrompt,
      buttons: [
        { label: t('accounts.notNow'), value: null, variant: 'secondary' },
        { label: t('accounts.switch'), value: () => chosen, variant: 'primary' },
      ],
      cancelValue: null,
    });
    if (pick) await switchTo(pick);
  } finally {
    promptOpen = false;
    closeSwitchPrompt = null;
  }
  askToRenewExpiredLogin(); // held back while this prompt was open
}

// --- the 98% automatic switch ---

// When no account qualifies, look again now and then — a reading may have failed,
// or an account been signed in — without fetching every account's usage each poll.
const AUTO_SWITCH_RETRY_MS = 5 * 60 * 1000;
let autoSwitching = false;
let lastAutoSwitchAttempt = 0;

// Not held back by an open prompt: the user may be away, and the 95% question
// still sitting on screen is exactly the case this is for. Resolves to whether it
// switched.
async function autoSwitch(key) {
  if (autoSwitching || Date.now() - lastAutoSwitchAttempt < AUTO_SWITCH_RETRY_MS) return false;
  autoSwitching = true;
  lastAutoSwitchAttempt = Date.now();
  try {
    await refreshAccounts();
    try { usageById = (await window.api.accountsUsage()) || {}; } catch { return false; }
    const target = pickAutoSwitchTarget(state.accounts, usageById, state.activeId);
    if (!target) return false;
    const from = activeAccount();
    rememberPrompted(key);
    await switchTo(target.id);
    onActiveAccountSwitched(target.id); // closes the 95% prompt, even before main confirms the switch
    lastAutoSwitchAttempt = 0; // the new account may need its own switch later
    // Tells whoever comes back what happened.
    openDialog({
      title: t('accounts.autoSwitchedTitle'),
      body: t('accounts.autoSwitchedBody').replace('{from}', from ? displayName(from) : '').replace('{to}', displayName(target)),
      singleton: 'account-switch',
      buttons: [{ label: t('accounts.done'), value: true, variant: 'primary' }],
    });
    return true;
  } finally {
    autoSwitching = false;
  }
}

// Whether usage should keep being read while the window is in the background: only
// worth a token per poll when there is another account the auto-switch could use.
export function wantsBackgroundUsage() {
  return state.accounts.filter((a) => a.loggedIn).length > 1;
}

// --- expired logins ---

// Asks once per expired login whether to sign in again (see reloginPromptKey).
async function askToRenewExpiredLogin() {
  if (promptOpen || login.termId) return;
  const account = state.accounts.find((a) => {
    const key = reloginPromptKey(a);
    return key && !prompted.has(key);
  });
  if (!account) return;
  promptOpen = true;
  rememberPrompted(reloginPromptKey(account));
  let renew = false;
  try {
    renew = await confirmDialog({
      title: t('accounts.reloginTitle').replace('{name}', displayName(account)),
      message: t('accounts.reloginBody'),
      ok: t('accounts.renew'),
    });
  } finally {
    promptOpen = false;
  }
  if (renew) await signIn(account);
  else askToRenewExpiredLogin(); // another account may be waiting to ask
}

// The usage meter going blank for an account that had readings is the first sign
// its login lapsed — re-test right away rather than waiting for the next check.
const RECHECK_AFTER_BLANK_MS = 2 * 60 * 1000;
let hadUsage = false;
let lastBlankRecheck = 0;
function recheckIfUsageWentBlank(view) {
  if (view) { hadUsage = true; return; }
  if (!hadUsage || Date.now() - lastBlankRecheck < RECHECK_AFTER_BLANK_MS) return;
  hadUsage = false;
  lastBlankRecheck = Date.now();
  refreshAccounts({ recheck: true });
}

// Called with every fresh usage reading of the active account (usage-meter.js).
// Waits for the first account list, so the reading is keyed to the right account.
async function onUsage(view) {
  await firstLoad;
  recheckIfUsageWentBlank(view);
  const autoKey = autoSwitchKey(state.activeId, view);
  if (autoKey && !prompted.has(autoKey) && await autoSwitch(autoKey)) return;
  const key = switchPromptKey(state.activeId, view);
  if (key && !prompted.has(key)) offerSwitch(key);
}

export function initAccounts() {
  button.addEventListener('click', (e) => {
    e.stopPropagation();
    if (menu.hidden) openMenu(); else closeMenu();
  });
  menu.addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('click', () => { if (!menu.hidden) closeMenu(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !menu.hidden) closeMenu(); });
  window.addEventListener('usage-updated', (e) => onUsage(e.detail));
  // Main confirms every switch (ours, or another window's): repaint, and let the
  // usage meter re-read the new account's limits.
  window.api.onAccountChanged(async ({ activeId } = {}) => {
    if (activeId && activeId !== state.activeId) onActiveAccountSwitched(activeId);
    await refreshAccounts();
    window.dispatchEvent(new CustomEvent('account-changed'));
  });
  window.api.onProviderAccountChanged(({ provider } = {}) => {
    if (provider) refreshProvider(provider);
    window.dispatchEvent(new CustomEvent('provider-account-changed', { detail: { provider } }));
  });
  window.addEventListener('active-session-changed', (e) => {
    const model = e.detail?.model;
    const next = model === null || model === undefined ? 'claude' : accountProviderForModel(model);
    if (next === sessionProvider) return;
    sessionProvider = next;
    activeTab = next;
    renderButton();
  });
  window.api.onTermData(({ id, data }) => { if (id === login.termId && login.term) login.term.write(data); });
  window.api.onTermExit(({ id }) => {
    if (id !== login.termId) return;
    login.termId = null;
    login.close?.(true);
  });
  firstLoad = refreshAccounts();
  // Logins expire on their own clock, so look again now and then (main caches each
  // check for a few minutes, so this is cheap), but only while the app is in use.
  setInterval(() => { if (document.hasFocus()) refreshAccounts(); }, LOGIN_POLL_MS);
}
