const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sharedDataDir } = require('./instance');
const { writeFileAtomic } = require('./atomic-write');
const { readStore } = require('./settings-store');
const { PLAN_SYSTEM } = require('./diagram-plan');

// --- diagram: getting and keeping the AI-written plan ---
// The IO around diagram-plan.js: what the request says about the project, the model
// call, and the saved answer. Plans live in the app's data folder, one per project,
// so asking for an explanation never leaves a file in the user's repository.

const plansDir = path.join(sharedDataDir, 'project-maps');
const planFile = (project) => path.join(plansDir, `${crypto.createHash('sha1').update(project).digest('hex')}.json`);

function readPlan(project) {
  if (!project) return null;
  try { return JSON.parse(fs.readFileSync(planFile(project), 'utf8')); } catch { return null; }
}

function writePlan(project, plan) {
  fs.mkdirSync(plansDir, { recursive: true });
  writeFileAtomic(planFile(project), JSON.stringify(plan));
}

const README_NAMES = ['README.md', 'readme.md', 'Readme.md', 'README.txt', 'README'];

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

function projectAbout(repo) {
  const readme = README_NAMES.map((name) => readText(path.join(repo, name))).find(Boolean) || '';
  return { projectName: path.basename(repo), readme };
}

const PLAN_MAX_TOKENS = 8192;

// The Claude account first (API, then the CLI, which also refreshes a stale login).
// Someone without one gets the model they picked for commit messages — but not its
// `auto` setting, which can land on a tiny local model that can't do this.
async function askForPlan(prompt) {
  // Required late: these pull in the account machinery, which a launch that never
  // asks for an explanation doesn't need from here.
  const { callWithModelFallback } = require('./ai-assist');
  const { runCli, CC_IDENTITY } = require('./claude');
  const viaApi = await callWithModelFallback('edit', {
    system: PLAN_SYSTEM,
    messages: [{ role: 'user', content: prompt }],
    maxTokens: PLAN_MAX_TOKENS,
    stream: true, // a long answer would otherwise sit on a silent connection
  });
  if (viaApi && viaApi.ok) return { ok: true, text: viaApi.text };
  const viaCli = await runCli(prompt, { model: 'sonnet', systemPrompt: `${CC_IDENTITY} ${PLAN_SYSTEM}` });
  if (viaCli) return { ok: true, text: viaCli };
  const picked = (readStore() || {})['ide.commitModel'];
  if (picked && picked !== 'auto') {
    const text = await require('./commit-model').runCommitModel(prompt);
    if (text) return { ok: true, text };
  }
  const noAccount = !viaApi || viaApi.errorType === 'no_token';
  return { ok: false, reason: noAccount ? 'no-account' : 'failed', error: noAccount ? '' : viaApi.message };
}

module.exports = { readPlan, writePlan, projectAbout, askForPlan };
