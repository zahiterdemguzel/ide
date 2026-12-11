import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SWITCH_THRESHOLD, fiveHourUtilization, switchPromptKey, rankSwitchTargets, usageLevel, accountInitials,
  reloginPromptKey, AUTO_SWITCH_THRESHOLD, autoSwitchKey, pickAutoSwitchTarget, rowUsageWindows,
  formatUsd, budgetLeftUsd, parseUsdInput, usageProviderForModel, accountProviderForModel,
} from '../src/renderer/shared/account-switch.js';

test('rowUsageWindows: 5-hour then weekly, with reset countdowns, skipping unknowns', () => {
  const reading = {
    windows: [
      { key: '7d', utilization: 0.3, resetIn: '4d' },
      { key: '5h', utilization: 0.1, resetIn: '2h' },
      { key: 'other', utilization: 0.9, resetIn: '1m' },
    ],
  };
  assert.deepEqual(rowUsageWindows(reading), [
    { key: '5h', utilization: 0.1, resetIn: '2h' },
    { key: '7d', utilization: 0.3, resetIn: '4d' },
  ]);
  assert.deepEqual(rowUsageWindows({ windows: [{ key: '5h', utilization: null }, { key: '7d', utilization: 0.5 }] }),
    [{ key: '7d', utilization: 0.5, resetIn: '' }]);
  assert.deepEqual(rowUsageWindows(null), []);
});

const view = (fiveHour, resetAt = 1700000000) => ({
  windows: [
    { key: '5h', utilization: fiveHour, resetAt },
    { key: '7d', utilization: 0.2, resetAt: 1800000000 },
  ],
});

test('fiveHourUtilization reads the 5-hour window, null when absent', () => {
  assert.equal(fiveHourUtilization(view(0.4)), 0.4);
  assert.equal(fiveHourUtilization(null), null);
  assert.equal(fiveHourUtilization({ windows: [{ key: '7d', utilization: 1 }] }), null);
});

test('switchPromptKey: asks only at or past 95% of the 5-hour window', () => {
  assert.equal(SWITCH_THRESHOLD, 0.95);
  assert.equal(switchPromptKey('a', view(0.94)), null);
  assert.equal(switchPromptKey('a', view(0.95)), 'a:1700000000');
  assert.equal(switchPromptKey('a', view(1)), 'a:1700000000');
  assert.equal(switchPromptKey('a', null), null);
  assert.equal(switchPromptKey('', view(1)), null);
});

test('switchPromptKey: a new 5-hour window is a new question', () => {
  assert.notEqual(switchPromptKey('a', view(1, 1)), switchPromptKey('a', view(1, 2)));
});

test('rankSwitchTargets: skips the active account, signed-in and emptiest first', () => {
  const accounts = [
    { id: 'active', loggedIn: true },
    { id: 'busy', loggedIn: true },
    { id: 'fresh', loggedIn: true },
    { id: 'unknown', loggedIn: true },
    { id: 'signedOut', loggedIn: false },
  ];
  const usage = { busy: view(0.7), fresh: view(0.1), signedOut: view(0) };
  const ranked = rankSwitchTargets(accounts, usage, 'active').map((r) => r.account.id);
  assert.deepEqual(ranked, ['fresh', 'busy', 'unknown', 'signedOut']);
});

test('usageLevel matches the meter colours', () => {
  assert.equal(usageLevel(0.1), 'ok');
  assert.equal(usageLevel(0.5), 'warn');
  assert.equal(usageLevel(0.8), 'crit');
});

test('accountInitials', () => {
  assert.equal(accountInitials('Work Mail'), 'WM');
  assert.equal(accountInitials('personal'), 'PE');
  assert.equal(accountInitials('  '), '?');
});

test('reloginPromptKey: only an expired login asks, once per login', () => {
  assert.equal(reloginPromptKey({ id: 'a', login: 'ok', loginStamp: 1 }), null);
  assert.equal(reloginPromptKey({ id: 'a', login: 'none' }), null);
  assert.equal(reloginPromptKey(null), null);
  assert.equal(reloginPromptKey({ id: 'a', login: 'expired', loginStamp: 1 }), 'a:1');
  assert.notEqual(reloginPromptKey({ id: 'a', login: 'expired', loginStamp: 2 }), 'a:1');
});

const noWeekly = (fiveHour, resetAt = 1700000000) => ({ windows: [{ key: '5h', utilization: fiveHour, resetAt }] });

test('autoSwitchKey: fires at 98% of either window, once per window + reset', () => {
  assert.equal(AUTO_SWITCH_THRESHOLD, 0.98);
  assert.equal(autoSwitchKey('a', view(0.97)), null);
  assert.equal(autoSwitchKey('a', view(0.98)), 'a:auto:5h:1700000000');
  const weeklyFull = { windows: [{ key: '5h', utilization: 0.3, resetAt: 1 }, { key: '7d', utilization: 0.99, resetAt: 2 }] };
  assert.equal(autoSwitchKey('a', weeklyFull), 'a:auto:7d:2');
  assert.notEqual(autoSwitchKey('a', view(1, 1)), autoSwitchKey('a', view(1, 2)));
  assert.equal(autoSwitchKey('', view(1)), null);
  assert.equal(autoSwitchKey('a', null), null);
});

test('pickAutoSwitchTarget: a weekly limit alone no longer excludes an account', () => {
  const accounts = [{ id: 'active', loggedIn: true }, { id: 'weekly', loggedIn: true }];
  assert.equal(pickAutoSwitchTarget(accounts, { weekly: view(0.2) }, 'active').id, 'weekly');
});

test('pickAutoSwitchTarget: skips an account whose weekly window is nearly full', () => {
  const accounts = [{ id: 'active', loggedIn: true }, { id: 'weeklyFull', loggedIn: true }, { id: 'ok', loggedIn: true }];
  const weeklyFull = { windows: [{ key: '5h', utilization: 0.1, resetAt: 1 }, { key: '7d', utilization: 0.96, resetAt: 2 }] };
  const usage = { weeklyFull, ok: view(0.6) };
  assert.equal(pickAutoSwitchTarget(accounts, usage, 'active').id, 'ok');
  delete usage.ok;
  assert.equal(pickAutoSwitchTarget(accounts, usage, 'active'), null);
});

test('pickAutoSwitchTarget: never picks an account opted out of auto-switching', () => {
  const accounts = [
    { id: 'active', loggedIn: true },
    { id: 'sparing', loggedIn: true, autoSwitch: false },
    { id: 'allowed', loggedIn: true, autoSwitch: true },
  ];
  // The opted-out account has far more headroom, and still loses.
  const usage = { sparing: noWeekly(0), allowed: noWeekly(0.6) };
  assert.equal(pickAutoSwitchTarget(accounts, usage, 'active').id, 'allowed');
  assert.equal(pickAutoSwitchTarget(accounts, { sparing: noWeekly(0) }, 'active'), null);
});

test('pickAutoSwitchTarget: skips unknown usage, signed-out, nearly-full and the active account', () => {
  const accounts = [
    { id: 'active', loggedIn: true },
    { id: 'unknown', loggedIn: true },
    { id: 'signedOut', loggedIn: false },
    { id: 'nearlyFull', loggedIn: true },
    { id: 'rejected', loggedIn: true },
    { id: 'busy', loggedIn: true },
    { id: 'fresh', loggedIn: true },
  ];
  const usage = {
    active: noWeekly(0),
    signedOut: noWeekly(0),
    nearlyFull: noWeekly(0.95),
    rejected: noWeekly(1),
    busy: noWeekly(0.5),
    fresh: noWeekly(0.2),
  };
  assert.equal(pickAutoSwitchTarget(accounts, usage, 'active').id, 'fresh');
  delete usage.fresh;
  assert.equal(pickAutoSwitchTarget(accounts, usage, 'active').id, 'busy');
  delete usage.busy;
  assert.equal(pickAutoSwitchTarget(accounts, usage, 'active'), null);
});

test('pickAutoSwitchTarget: never picks an API-key account, even with headroom', () => {
  const accounts = [{ id: 'active', loggedIn: true }, { id: 'key', loggedIn: true, kind: 'apiKey' }];
  assert.equal(pickAutoSwitchTarget(accounts, { key: view(0.1) }, 'active'), null);
});

test('rowUsageWindows: a spending limit is a window that carries its dollars', () => {
  const view = { windows: [{ key: 'budget', utilization: 0.4, resetIn: '22d', spentUsd: 20, limitUsd: 50 }] };
  assert.deepEqual(rowUsageWindows(view), [{ key: 'budget', utilization: 0.4, resetIn: '22d', spentUsd: 20, limitUsd: 50 }]);
});

test('formatUsd / budgetLeftUsd / parseUsdInput', () => {
  assert.equal(formatUsd(50), '$50.00');
  assert.equal(formatUsd(0.426), '$0.43');
  assert.equal(formatUsd(-1), '$0.00');
  assert.equal(budgetLeftUsd({ spentUsd: 12.3, limitUsd: 50 }), 37.7);
  assert.equal(budgetLeftUsd({ spentUsd: 51, limitUsd: 50 }), 0);
  assert.equal(parseUsdInput('$50'), 50);
  assert.equal(parseUsdInput(' 12,5 '), 12.5);
  assert.equal(parseUsdInput(''), 0);
  assert.equal(parseUsdInput('fifty'), null);
  assert.equal(parseUsdInput('-5'), null);
});

test('usageProviderForModel: maps session model prefixes to their account meter', () => {
  assert.equal(usageProviderForModel(''), 'claude');
  assert.equal(usageProviderForModel('default'), 'claude');
  assert.equal(usageProviderForModel('claude-opus-4-6'), 'claude');
  assert.equal(usageProviderForModel(null), 'claude');
  assert.equal(usageProviderForModel('codex:gpt-6.2-sol'), 'codex');
  assert.equal(usageProviderForModel('chatgpt:sol'), 'codex');
  assert.equal(usageProviderForModel('agy:gemini-3-pro'), 'agy');
  assert.equal(usageProviderForModel('ollama:llama3'), 'none');
  assert.equal(usageProviderForModel('evren:model'), 'none');
  assert.equal(usageProviderForModel('deepseek:deepseek-chat'), 'none');
});

test('accountProviderForModel: maps session model prefixes to their account tab', () => {
  assert.equal(accountProviderForModel(''), 'claude');
  assert.equal(accountProviderForModel('default'), 'claude');
  assert.equal(accountProviderForModel('claude-opus-4-6'), 'claude');
  assert.equal(accountProviderForModel('ollama:llama3'), 'claude');
  assert.equal(accountProviderForModel(null), 'claude');
  assert.equal(accountProviderForModel('codex:gpt-6.2-sol'), 'codex');
  assert.equal(accountProviderForModel('chatgpt:sol'), 'codex');
  assert.equal(accountProviderForModel('agy:gemini-3-pro'), 'agy');
  assert.equal(accountProviderForModel('evren:model'), 'evren');
  assert.equal(accountProviderForModel('deepseek:deepseek-chat'), 'deepseek');
});
