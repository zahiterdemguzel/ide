const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function harness(selected, localFails = false, viaClaudeCode = false) {
  const calls = [];
  const modules = {
    child_process: { execFile: (_exe, args, _opts, cb) => {
      calls.push(['codex', args]);
      return { stdin: { on() {}, end() { cb(null, 'codex result'); } } };
    } },
    os: { tmpdir: () => '/tmp' },
    './agent-providers': require('../src/main/agent-providers'),
    './codex-latest': { latestCodexModel: async (_exe, id) => id },
    './codex': { resolveCodex: async () => 'codex' },
    './claude': { runHaiku: async () => { calls.push(['haiku']); return 'haiku result'; }, runCli: async (_p, opts) => { calls.push(['claude', opts.model, opts.envOverrides]); return 'claude result'; } },
    './provider-accounts-lib': require('../src/main/provider-accounts-lib'),
    './account-proxy': { ensureAccountProxy: async () => 4321 },
    './settings-store': { readStore: () => ({ 'ide.commitModel': selected, 'ide.gptViaClaudeCode': viaClaudeCode ? '1' : '0' }) },
    './commit-msg': { pickCommitModel: () => 'small' },
    './llama-engine': { listInstalled: async () => [{ name: 'small' }], chat: async (opts) => { calls.push(['local', opts.model]); if (localFails) throw Error('failed'); return { message: { content: 'local result' } }; } },
  };
  const context = { require: (id) => modules[id], module: { exports: {} }, console: { error() {} }, process: { platform: 'linux' } };
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/main/commit-model'), 'utf8'), context);
  return { run: context.module.exports.runCommitModel, calls };
}

test('commit model routes explicit selections to the chosen provider', async () => {
  for (const [id, expected, result] of [['ollama:my-model', 'local', 'local result'], ['sonnet', 'claude', 'claude result'], ['haiku', 'haiku', 'haiku result']]) {
    const h = harness(id);
    assert.equal(await h.run('diff'), result);
    assert.equal(h.calls[0][0], expected);
    if (id === 'ollama:my-model') assert.equal(h.calls[0][1], 'my-model');
    if (id === 'sonnet') assert.equal(h.calls[0][1], 'sonnet');
  }
});

test('by default a GPT commit model runs on the Codex CLI, even one saved as a Claude Code pick', async () => {
  for (const [id, family] of [['codex:gpt-6-luna', 'gpt-6-luna'], ['chatgpt:astra', 'astra']]) {
    const h = harness(id);
    assert.equal(await h.run('diff'), 'codex result');
    assert.equal(h.calls[0][0], 'codex');
    assert.ok(h.calls[0][1].includes(family));
  }
});

test('with GPT in Claude Code on, GPT commit models run in Claude Code through the proxy', async () => {
  for (const [id, family] of [['chatgpt:astra', 'astra'], ['codex:gpt-6-luna', 'luna'], ['codex:sol', 'sol']]) {
    const h = harness(id, false, true);
    assert.equal(await h.run('diff'), 'claude result');
    const [kind, model, env] = h.calls[0];
    assert.equal(kind, 'claude');
    assert.equal(model, family);
    assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:4321/g');
    assert.equal(env.ANTHROPIC_MODEL, family);
  }
});

test('automatic selection falls back to Haiku, explicit local selection does not', async () => {
  const auto = harness('auto', true);
  assert.equal(await auto.run('diff'), 'haiku result');
  const explicit = harness('ollama:missing', true);
  assert.equal(await explicit.run('diff'), null);
  assert.equal(explicit.calls.length, 1);
});
