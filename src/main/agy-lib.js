// Pure (Electron-free) helpers for the Google Antigravity CLI (`agy`), the third
// agent provider. A session's model id is `agy:<model>` (e.g. `agy:gemini-4-neon-high`,
// the ids `agy models` prints). Everything here is plain data so it stays unit-tested
// (test/agy-lib.test.js); sessions.js does the spawning.
//
// agy differs from Claude/Codex in two ways that shape this file:
//  - Hooks can only come from files (`<project>/.agents/hooks.json`), never a flag.
//    So one static entry is merged into the project's file; it finds the live hook
//    port and the IDE session id in the environment sessions.js spawns agy with.
//  - Payloads are camelCase and have no UserPromptSubmit/PermissionRequest, so
//    normalizeAgyPayload reshapes them into the Claude-shaped payloads the status,
//    fs-tracking and chat pipelines already consume.

const AGY_PREFIX = 'agy:';
const isAgyId = (id) => typeof id === 'string' && id.startsWith(AGY_PREFIX);
const agyModelName = (id) => (isAgyId(id) ? id.slice(AGY_PREFIX.length) : String(id || ''));

const HOOK_NAME = 'ide-session-tracker';
const HOOKS_DIR = '.agents';
const HOOKS_FILE = 'hooks.json';
const ENV_SESSION_ID = 'IDE_SESSION_ID';
const ENV_HOOK_PORT = 'IDE_HOOK_PORT';

// agy runs hook commands through cmd.exe on Windows (`%VAR%`) and a POSIX shell
// elsewhere (`$VAR`); verified against agy 1.5.28. The response body is discarded
// because agy would read a PreToolUse reply as a permission decision.
function agyHookCommand(platform) {
  return platform === 'win32'
    ? `curl.exe -s -o NUL -X POST "http://127.0.0.1:%${ENV_HOOK_PORT}%/hook?ide=%${ENV_SESSION_ID}%" -d @-`
    : `curl -s -o /dev/null -X POST "http://127.0.0.1:$${ENV_HOOK_PORT}/hook?ide=$${ENV_SESSION_ID}" -d @-`;
}

// PreInvocation fires on every planner step and stands in for the missing
// UserPromptSubmit (a turn with no tool call would otherwise never look busy).
function agyHookEntry(platform) {
  const handler = [{ type: 'command', command: agyHookCommand(platform) }];
  const withMatcher = [{ matcher: '.*', hooks: handler }];
  return {
    SessionStart: handler, PreInvocation: handler, Stop: handler,
    PreToolUse: withMatcher, PostToolUse: withMatcher,
  };
}

// The text to write to a project's hooks file: the user's own hooks kept, ours
// added or refreshed. Returns null when nothing needs writing (already current) or
// the existing file isn't JSON we can safely extend.
function mergeAgyHooks(existingText, platform) {
  let hooks = {};
  if (existingText && existingText.trim()) {
    try { hooks = JSON.parse(existingText); } catch { return null; }
    if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return null;
  }
  const entry = agyHookEntry(platform);
  if (JSON.stringify(hooks[HOOK_NAME]) === JSON.stringify(entry)) return null;
  return `${JSON.stringify({ ...hooks, [HOOK_NAME]: entry }, null, 2)}\n`;
}

// Our hooks file is machine-written noise in the user's repo, so it joins
// `.git/info/exclude` (never a tracked file). Null when the line is already there.
const EXCLUDE_LINE = `/${HOOKS_DIR}/${HOOKS_FILE}`;
function withExcludeLine(text) {
  const lines = String(text || '').split(/\r?\n/);
  if (lines.includes(EXCLUDE_LINE)) return null;
  const base = text && !text.endsWith('\n') ? `${text}\n` : text || '';
  return `${base}${EXCLUDE_LINE}\n`;
}

// `agy models` lists one id per effort level (`gemini-4-neon-high`), and the effort stops
// differ per model. The IDE keeps the base model (`agy:gemini-4-neon`) and the effort
// separately, like a Claude session, and joins them here. Models absent from this table
// (the orchestrators, or an older session saved with the full id) pass through untouched.
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh'];
const AGY_MODEL_EFFORTS = {
  'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
  'gemini-4-carbon': ['low', 'medium', 'high'],
  'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
  'claude-opus-5-5': ['low', 'medium', 'high'],
  'claude-sonnet-5-5': ['low', 'medium', 'high'],
};

// The highest level the model offers that doesn't exceed the one asked for (the lowest
// when even that is too high), so a ladder stop a model lacks still lands on a real id.
function agyModelWithEffort(model, effort) {
  const name = agyModelName(model);
  const levels = AGY_MODEL_EFFORTS[name];
  if (!levels) return name;
  const want = EFFORT_ORDER.indexOf(effort) === -1 ? 'medium' : effort;
  const allowed = levels.filter((l) => EFFORT_ORDER.indexOf(l) <= EFFORT_ORDER.indexOf(want));
  return `${name}-${allowed.length ? allowed[allowed.length - 1] : levels[0]}`;
}

// `--dangerously-skip-permissions` matches what the other providers run with
// (Claude's bypass mode, Codex's --dangerously-bypass-approvals-and-sandbox): the
// IDE's own permission cards cover Claude/Codex, and agy has no permission hook.
function agySpawnArgs({ resume, agentSessionId, model, effort }) {
  const args = [];
  if (resume && agentSessionId) args.push('--conversation', agentSessionId);
  const name = agyModelWithEffort(model, effort);
  if (name) args.push('--model', name);
  args.push('--dangerously-skip-permissions');
  return args;
}

function agySpawnEnv(baseEnv, ideId, port) {
  return { ...baseEnv, [ENV_SESSION_ID]: ideId, [ENV_HOOK_PORT]: String(port) };
}

// Context window sizes in tokens for Antigravity models.
const GEMINI_CONTEXT_TOKENS = 1_000_000;
const CLAUDE_CONTEXT_TOKENS = 200_000;
function agyContextWindow(model) {
  const name = agyModelName(model);
  if (!name) return null;
  if (name.startsWith('gemini-')) return GEMINI_CONTEXT_TOKENS;
  if (name.startsWith('claude-')) return CLAUDE_CONTEXT_TOKENS;
  return null;
}

// Antigravity (`agy`) has no Ctrl+S draft-stash, so move to end-of-line (Ctrl+E),
// kill the current draft to its kill ring (Ctrl+U), run the slash command, and
// yank the draft back (Ctrl+Y).
function agySlashCommand(command) {
  return `\x05\x15${command}\r\x19`;
}

// agy's shell and file-read tools, named the way the Claude-shaped pipeline expects so
// the `git push` sniff, bulk-VCS/readonly rules, and "Seen by AI" image tracking work unchanged.
const SHELL_TOOL = 'run_command';
const READ_TOOL = 'read_file';
function claudeShapedTool(toolCall) {
  const name = String(toolCall?.name || '');
  const args = toolCall?.args && typeof toolCall.args === 'object' ? toolCall.args : {};
  if (name === SHELL_TOOL) return { tool_name: 'Bash', tool_input: { ...args, command: String(args.CommandLine || '') } };
  if (name === READ_TOOL) return { tool_name: 'Read', tool_input: { ...args, file_path: String(args.Path || args.file_path || '') } };
  return { tool_name: name, tool_input: args };
}

// agy payload → Claude-shaped payload, or null for an event that carries no status
// signal (a Stop that is only a pause before agy continues by itself). Payloads
// that are already Claude-shaped pass through.
function normalizeAgyPayload(p) {
  if (!p || p.session_id || !p.conversationId) return p;
  const out = {
    session_id: p.conversationId,
    transcript_path: p.transcriptPath,
    cwd: p.cwd,
  };
  switch (p.hookEventName) {
    case 'SessionStart': return { ...out, hook_event_name: 'SessionStart' };
    case 'PreInvocation': return { ...out, hook_event_name: 'PreInvocation' };
    case 'PreToolUse': return { ...out, hook_event_name: 'PreToolUse', ...claudeShapedTool(p.toolCall) };
    case 'PostToolUse': {
      const response = p.toolResponse !== undefined ? p.toolResponse : p.result;
      return {
        ...out,
        hook_event_name: 'PostToolUse',
        ...claudeShapedTool(p.toolCall),
        ...(response !== undefined ? { tool_response: response } : {}),
      };
    }
    case 'Stop': return p.fullyIdle === false ? null : { ...out, hook_event_name: 'Stop' };
    default: return null;
  }
}

module.exports = {
  AGY_PREFIX, isAgyId, agyModelName, agyHookCommand, mergeAgyHooks, withExcludeLine,
  agySpawnArgs, agySpawnEnv, agyModelWithEffort, agyContextWindow, agySlashCommand, normalizeAgyPayload,
  HOOKS_DIR, HOOKS_FILE, ENV_SESSION_ID, ENV_HOOK_PORT,
};
