// Pure (Electron-free) reader for Claude Code's own session transcript — the JSONL
// file it appends every user turn, assistant message and tool call to, whose path
// rides on every hook payload (`transcript_path`).
//
// It exists so a client can render a session as a *conversation* instead of a
// terminal: the phone shows an AI-chat UI, and scraping the TUI's redrawn ANSI box
// for that would be guesswork. The transcript is the same data the TUI itself
// draws, in structured form.
//
// The file is append-only, so this is written as an incremental reducer: `feed()`
// takes whatever bytes arrived since the last read, keeps the trailing partial line
// for next time, and returns just the messages that changed. A tool's result lands
// in a *later* line than its call, so a result patches the message that already
// carries the call — which is why callers upsert by uuid rather than append.
//
// Unit-tested in test/transcript-lib.test.js.

const { agyContextWindow } = require('./agy-lib');

// Rendered conversation kept in memory per session. Enough to scroll back through a
// long session on a phone; the whole file (which can be tens of MB) never is.
const MAX_MESSAGES = 400;
// One tool result can be an entire file's contents. The phone shows a preview and
// nothing more, so never put more than this on the wire.
const MAX_OUTPUT = 2000;
const MAX_TEXT = 20_000;

const clip = (s, n) => (s.length > n ? s.slice(0, n) + '\n…' : s);

// A slash command typed into the TUI is recorded as markup, not as the text the
// user sees ("<command-name>/init</command-name><command-args>…"). Turn it back
// into the line they typed. Anything the CLI injects around a turn — the
// system-reminder blocks, a local command's stdout — is machinery, not conversation.
const COMMAND_NAME = /<command-name>([\s\S]*?)<\/command-name>/;
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/;
const STRIP_TAGS = /<(system-reminder|local-command-stdout|local-command-stderr|local-command-caveat|user-prompt-submit-hook|task-notification)>[\s\S]*?<\/\1>/g;

function userText(raw) {
  const cmd = COMMAND_NAME.exec(raw);
  if (cmd) {
    const args = (COMMAND_ARGS.exec(raw)?.[1] || '').trim();
    return (cmd[1].trim() + (args ? ' ' + args : '')).trim();
  }
  return raw.replace(STRIP_TAGS, '').trim();
}

// The one-line summary a tool call gets in the chat, alongside its name — the same
// thing the TUI puts after the tool's name ("Read(src/main/sessions.js)"). `cwd` is
// the session's project folder, so a path inside it reads as a project-relative one.
function toolTitle(name, input, cwd) {
  const i = input && typeof input === 'object' ? input : {};
  const rel = (p) => {
    const s = String(p || '');
    if (!cwd || !s.startsWith(cwd)) return s;
    return s.slice(cwd.length).replace(/^[\\/]+/, '');
  };
  switch (name) {
    case 'Read': case 'Write': case 'Edit': case 'MultiEdit':
      return rel(i.file_path);
    case 'NotebookEdit':
      return rel(i.notebook_path);
    case 'Bash': case 'BashOutput':
      return String(i.command || i.description || '').split('\n')[0];
    case 'Glob':
      return String(i.pattern || '');
    case 'Grep':
      return String(i.pattern || '');
    case 'Task': case 'Agent':
      return String(i.description || i.subagent_type || '');
    case 'WebFetch':
      return String(i.url || '');
    case 'WebSearch':
      return String(i.query || '');
    case 'TodoWrite':
      return `${(Array.isArray(i.todos) ? i.todos : []).length} items`;
    default:
      return String(i.description || i.file_path || i.path || i.query || '');
  }
}

// An Edit/Write result entry carries the CLI's own `structuredPatch` (unified-diff
// hunks with real line numbers). Reduced here to the rows a chat card draws: signed
// lines with the number they land on, plus the +N/−N totals for the header badge.
const MAX_DIFF_LINES = 40;

function diffFromPatch(patch) {
  if (!Array.isArray(patch) || !patch.length) return null;
  const lines = [];
  let added = 0;
  let removed = 0;
  for (const h of patch) {
    if (!h || !Array.isArray(h.lines)) continue;
    let oldN = Number(h.oldStart) || 1;
    let newN = Number(h.newStart) || 1;
    for (const raw of h.lines) {
      const s = String(raw);
      const sign = s[0] === '+' || s[0] === '-' ? s[0] : ' ';
      if (sign === '+') added += 1;
      if (sign === '-') removed += 1;
      if (lines.length < MAX_DIFF_LINES) {
        lines.push({ n: sign === '-' ? oldN : newN, sign, text: clip(s.slice(1), 200) });
      }
      if (sign !== '+') oldN += 1;
      if (sign !== '-') newN += 1;
    }
  }
  if (!added && !removed) return null;
  return { added, removed, lines };
}

// The same diff built from the edit's *input*, so the removed/added code is on the
// card the moment the call appears — the result's structuredPatch only upgrades it
// with real line numbers (`n: 0` means "unknown", drawn as no number). A Write has
// no pre-image: its whole content is additions.
function diffFromInput(name, input) {
  const i = input && typeof input === 'object' ? input : {};
  const edits =
    name === 'Edit' ? [i] :
    name === 'MultiEdit' && Array.isArray(i.edits) ? i.edits :
    name === 'Write' && typeof i.content === 'string' ? [{ new_string: i.content }] :
    null;
  if (!edits) return null;
  const lines = [];
  let added = 0;
  let removed = 0;
  const take = (s, sign) => {
    if (typeof s !== 'string' || !s) return;
    for (const text of s.split('\n')) {
      if (sign === '+') added += 1; else removed += 1;
      if (lines.length < MAX_DIFF_LINES) lines.push({ n: 0, sign, text: clip(text, 200) });
    }
  };
  for (const e of edits) {
    if (!e || typeof e !== 'object') continue;
    take(e.old_string, '-');
    take(e.new_string, '+');
  }
  if (!added && !removed) return null;
  return { added, removed, lines };
}

// A tool_result's content is a string on some CLI versions and a content-block array
// on others; an error result is flagged rather than typed.
function resultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && (b.type === 'text' || typeof b.text === 'string'))
    .map((b) => String(b.text || ''))
    .join('\n');
}

// One entry's content blocks → the chat blocks we render. An image is reduced to a
// marker: the transcript carries it base64-inlined, and shipping that to a phone that
// just sent it would be absurd.
function contentBlocks(content, cwd) {
  if (typeof content === 'string') {
    const text = userText(content);
    return text ? [{ t: 'text', text: clip(text, MAX_TEXT) }] : [];
  }
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const b of content) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text') {
      const text = userText(String(b.text || ''));
      if (text) out.push({ t: 'text', text: clip(text, MAX_TEXT) });
    } else if (b.type === 'thinking') {
      const text = String(b.thinking || b.text || '').trim();
      if (text) out.push({ t: 'thinking', text: clip(text, MAX_TEXT) });
    } else if (b.type === 'tool_use') {
      const name = String(b.name || 'tool');
      const tool = {
        t: 'tool',
        id: String(b.id || ''),
        name,
        title: clip(toolTitle(name, b.input, cwd), 200),
        status: 'running',
        output: '',
      };
      const diff = diffFromInput(name, b.input);
      if (diff) tool.diff = diff;
      out.push(tool);
    } else if (b.type === 'image') {
      out.push({ t: 'image' });
    }
  }
  return out;
}

const createState = () => ({ msgs: [], tools: new Map(), partial: '', nextId: 0 });

// The id of a message whose entry names none. Counted, not derived from the retained
// window's size: that stops growing at MAX_MESSAGES, and clients upsert by id.
const ownId = (state) => `cx-${state.nextId++}`;

// ---- Codex rollout format --------------------------------------------------
// A Codex session's transcript (`~/.codex/sessions/**/rollout-*.jsonl`, named by
// the same `transcript_path` hook field as Claude's) uses a different line shape:
// `{ type: 'response_item' | 'event_msg' | …, payload: {...} }`. applyEntry
// dispatches here when it sees that shape, so the chat pipeline (chat.js, the
// phone) is provider-blind.

const CODEX_LINE_TYPES = new Set(['session_meta', 'response_item', 'event_msg', 'turn_context', 'compacted']);
const isCodexEntry = (e) => Boolean(e && CODEX_LINE_TYPES.has(e.type) && (e.payload === undefined || typeof e.payload === 'object'));

// Whether an Antigravity (`agy`) transcript's current turn (since the last USER_INPUT)
// contains a CANCELED step.
function isAgyTurnCanceled(text) {
  if (!text) return false;
  const lines = String(text).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== 'object') continue;
    if (e.type === 'USER_INPUT') return false;
    if (e.status === 'CANCELED') return true;
  }
  return false;
}

// Whether a Codex transcript's current turn (since the last task_started /
// task_complete / user_message) ended with an interrupted turn_aborted event.
function isCodexTurnInterrupted(text) {
  if (!text) return false;
  const lines = String(text).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || e.type !== 'event_msg') continue;
    const t = e.payload?.type;
    if (t === 'task_started' || t === 'task_complete' || t === 'user_message') return false;
    if (t === 'turn_aborted' && e.payload?.reason === 'interrupted') return true;
  }
  return false;
}

function isTranscriptTurnInterrupted(text, family) {
  if (family === 'agy') return isAgyTurnCanceled(text);
  if (family === 'codex') return isCodexTurnInterrupted(text);
  return false;
}
// Only consider complete records written since the interrupt key was sent.
// Tool output and assistant text can quote these markers.
function hasTranscriptInterrupt(text, family, since) {
  if (family === 'agy') return isAgyTurnCanceled(text);
  const lines = text.split('\n');
  lines.pop();
  const marker = family === 'codex' ? '"turn_aborted"' : '[Request interrupted by user';
  return lines.some((line) => {
    if (!line.includes(marker)) return false;
    let entry;
    try { entry = JSON.parse(line); } catch { return false; }
    if (!(Date.parse(entry?.timestamp) >= since)) return false;
    if (family === 'codex') {
      return entry.type === 'event_msg' && entry.payload?.type === 'turn_aborted'
        && entry.payload.reason === 'interrupted';
    }
    const content = entry.message?.content;
    return entry.type === 'user' && !entry.isSidechain && !entry.isMeta
      && entry.message?.role === 'user' && Array.isArray(content) && content.length === 1
      && content[0]?.type === 'text'
      && ['[Request interrupted by user]', '[Request interrupted by user for tool use]'].includes(content[0].text);
  });
}

// Codex's shell tools carry the command in a JSON `arguments` string; the argv
// may be a string or an array.
function codexToolTitle(name, input) {
  const cmd = input && input.command;
  if (cmd) return String(Array.isArray(cmd) ? cmd.join(' ') : cmd).split('\n')[0];
  return toolTitle(name, input, '');
}

// `function_call_output.output` opens with "Exit code: N" for shell tools; a
// missing marker (an MCP tool's payload) is treated as success.
const codexResultStatus = (output) => (/^Exit code: (?!0\b)\d/.test(String(output || '')) ? 'error' : 'ok');

function pushCodexMessage(state, role, ts, blocks, uuid) {
  const out = { uuid: uuid || ownId(state), role, ts: ts || '', blocks };
  state.msgs.push(out);
  for (const b of blocks) if (b.t === 'tool' && b.id) state.tools.set(b.id, { msg: out, block: b });
  trim(state);
  return out;
}

function applyCodexEntry(state, e) {
  const p = e.payload || {};
  // The clean user prompt lives in the user_message event; the response_item
  // user messages also carry Codex's injected machinery (AGENTS.md, environment
  // context), so those are skipped below.
  if (e.type === 'event_msg') {
    if (p.type === 'user_message' && String(p.message || '').trim()) {
      return pushCodexMessage(state, 'user', e.timestamp, [{ t: 'text', text: clip(String(p.message).trim(), MAX_TEXT) }]);
    }
    return null;
  }
  if (e.type !== 'response_item') return null;
  if (p.type === 'message' && p.role === 'assistant') {
    const text = (Array.isArray(p.content) ? p.content : [])
      .filter((b) => b && b.type === 'output_text')
      .map((b) => String(b.text || '')).join('\n').trim();
    return text ? pushCodexMessage(state, 'assistant', e.timestamp, [{ t: 'text', text: clip(text, MAX_TEXT) }], p.id) : null;
  }
  if (p.type === 'reasoning') {
    // The chain of thought itself is encrypted; only its summary is readable.
    const text = (Array.isArray(p.summary) ? p.summary : [])
      .map((b) => String((b && (b.text || b.summary_text)) || '')).join('\n').trim();
    return text ? pushCodexMessage(state, 'assistant', e.timestamp, [{ t: 'thinking', text: clip(text, MAX_TEXT) }], p.id) : null;
  }
  if (p.type === 'function_call') {
    let input = {};
    try { input = JSON.parse(p.arguments || '{}'); } catch { /* opaque args: title falls back to the name */ }
    const name = String(p.name || 'tool');
    const tool = {
      t: 'tool', id: String(p.call_id || p.id || ''), name,
      title: clip(codexToolTitle(name, input), 200), status: 'running', output: '',
    };
    return pushCodexMessage(state, 'assistant', e.timestamp, [tool], p.id);
  }
  if (p.type === 'function_call_output') {
    const target = state.tools.get(String(p.call_id || ''));
    if (!target) return null;
    target.block.status = codexResultStatus(p.output);
    target.block.output = clip(String(p.output || '').trim(), MAX_OUTPUT);
    return target.msg;
  }
  return null;
}

// ---- Antigravity (agy) transcript format ---------------------------------------
// `transcript_full.jsonl` is one step per line: `{ step_index, source, type, content,
// tool_calls, thinking, created_at }`. A tool call names no id, and its result is the next
// `MODEL`/`GENERIC` step, so open calls queue in `state.agyOpen` and each GENERIC step
// settles the oldest one. Calls that aren't worth a chat row (plan-mode switches) hold a
// null slot so that pairing stays aligned.

const isAgyEntry = (e) => typeof e.step_index === 'number' && typeof e.source === 'string' && typeof e.type === 'string';
const AGY_HIDDEN_TOOLS = new Set(['exit_plan_mode', 'enter_plan_mode']);
const AGY_USER_REQUEST = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/;

function agyToolTitle(name, args) {
  if (name === 'run_command' && args.CommandLine) return String(args.CommandLine).split('\n')[0];
  return String(args.toolSummary || name || 'tool');
}

// A result step reads "Created At: …\nCompleted At: …\nCommand exited with code N.\n\nCommand output:\n…".
function agyResult(content) {
  const text = String(content || '').replace(/^Created At:.*\n?Completed At:.*\n?/, '').trim();
  const exit = /^Command exited with code (\d+)\./.exec(text);
  return { status: exit && exit[1] !== '0' ? 'error' : 'ok', output: text.replace(/^Command exited with code \d+\.\s*(Command output:\s*)?/, '') };
}

function applyAgyEntry(state, e) {
  const uuid = `agy-${e.step_index}`;
  if (e.type === 'USER_INPUT') {
    const text = (AGY_USER_REQUEST.exec(String(e.content || '')) || [])[1];
    return text ? pushCodexMessage(state, 'user', e.created_at, [{ t: 'text', text: clip(text, MAX_TEXT) }], uuid) : null;
  }
  if (e.type === 'PLANNER_RESPONSE') {
    const blocks = [];
    if (e.thinking && String(e.thinking).trim()) blocks.push({ t: 'thinking', text: clip(String(e.thinking).trim(), MAX_TEXT) });
    if (e.content && String(e.content).trim()) blocks.push({ t: 'text', text: clip(String(e.content).trim(), MAX_TEXT) });
    state.agyOpen = state.agyOpen || [];
    (Array.isArray(e.tool_calls) ? e.tool_calls : []).forEach((call, i) => {
      if (!call || AGY_HIDDEN_TOOLS.has(call.name)) { state.agyOpen.push(null); return; }
      const block = { t: 'tool', id: `${uuid}-${i}`, name: String(call.name || 'tool'), title: clip(agyToolTitle(call.name, call.args || {}), 200), status: 'running', output: '' };
      blocks.push(block);
      state.agyOpen.push(block);
    });
    return blocks.length ? pushCodexMessage(state, 'assistant', e.created_at, blocks, uuid) : null;
  }
  if (e.type === 'GENERIC' && state.agyOpen && state.agyOpen.length) {
    const block = state.agyOpen.shift();
    if (!block) return null;
    const result = agyResult(e.content);
    block.status = result.status;
    block.output = clip(result.output, MAX_OUTPUT);
    return state.tools.get(block.id)?.msg || null;
  }
  return null;
}

// Drop the oldest messages once the window is full, un-indexing their tool calls so
// a late result can't patch a message no client is holding any more.
function trim(state) {
  while (state.msgs.length > MAX_MESSAGES) {
    const gone = state.msgs.shift();
    for (const b of gone.blocks) if (b.t === 'tool') state.tools.delete(b.id);
  }
}

// A `user` line the person never typed: the CLI writes background-task completions,
// the compaction summary and "[Request interrupted…]" markers in the same role. The
// chat would draw them as the user's own bubbles. Newer CLIs tag every line with
// `origin.kind` ('human' for typed prompts); older ones are caught by the other flags.
const INTERRUPT_MARKER = /^\[Request interrupted by user[^\]]*\]$/;
function isMachineTurn(e) {
  if (e.isCompactSummary || e.isVisibleInTranscriptOnly) return true;
  if (e.origin && e.origin.kind && e.origin.kind !== 'human') return true;
  const content = e.message && e.message.content;
  const text = typeof content === 'string' ? content
    : Array.isArray(content) && content.length === 1 && content[0] && content[0].type === 'text' ? String(content[0].text || '') : '';
  return INTERRUPT_MARKER.test(text.trim());
}

// Fold one transcript entry into the state. Returns the message it created or
// changed, or null for an entry that isn't part of the conversation.
function applyEntry(state, e) {
  if (!e || typeof e !== 'object') return null;
  if (isCodexEntry(e)) return applyCodexEntry(state, e);
  if (isAgyEntry(e)) return applyAgyEntry(state, e);
  // A subagent's own conversation (isSidechain) is a separate thread the TUI doesn't
  // show inline either; the Task tool call that spawned it is already in the chat.
  if (e.isSidechain || e.isMeta) return null;
  if (e.type !== 'user' && e.type !== 'assistant') return null;
  if (e.type === 'user' && isMachineTurn(e)) return null;
  const msg = e.message;
  if (!msg || typeof msg !== 'object') return null;

  // A tool_result is not a turn: it completes the tool call already on screen.
  if (e.type === 'user' && Array.isArray(msg.content)) {
    const results = msg.content.filter((b) => b && b.type === 'tool_result');
    if (results.length) {
      let touched = null;
      for (const r of results) {
        const target = state.tools.get(String(r.tool_use_id || ''));
        if (!target) continue;
        target.block.status = r.is_error ? 'error' : 'ok';
        target.block.output = clip(resultText(r.content).trim(), MAX_OUTPUT);
        const diff = diffFromPatch(e.toolUseResult?.structuredPatch);
        if (diff) target.block.diff = diff;
        touched = target.msg;
      }
      return touched;
    }
  }

  const blocks = contentBlocks(msg.content, e.cwd);
  if (!blocks.length) return null;
  const out = {
    uuid: String(e.uuid || ownId(state)),
    role: e.type,
    ts: e.timestamp || '',
    blocks,
  };
  state.msgs.push(out);
  for (const b of blocks) if (b.t === 'tool' && b.id) state.tools.set(b.id, { msg: out, block: b });
  trim(state);
  return out;
}

// Feed the bytes appended since the last call. Returns the messages that were added
// or patched, in order, deduped — a caller upserts them by uuid.
function feed(state, chunk) {
  state.partial += chunk;
  const lines = state.partial.split('\n');
  state.partial = lines.pop() ?? '';
  const changed = new Map();
  for (const line of lines) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; } // a torn write; the next read has it whole
    const msg = applyEntry(state, entry);
    if (msg) changed.set(msg.uuid, msg);
  }
  return [...changed.values()];
}

// Whole-file convenience for a session that isn't running (an archived one still has
// its transcript on disk).
function parseTranscript(text) {
  const state = createState();
  feed(state, text.endsWith('\n') ? text : text + '\n');
  return state.msgs;
}

// Extract the first user prompt from an Antigravity (`agy`) transcript JSONL.
// Antigravity has no UserPromptSubmit hook, so this is the only place the user's
// opening prompt is recorded.
function extractAgyFirstPrompt(text) {
  if (!text) return '';
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e && e.type === 'USER_INPUT') {
      const m = AGY_USER_REQUEST.exec(String(e.content || ''));
      const prompt = m ? m[1].trim() : '';
      if (prompt) return prompt;
    }
  }
  return '';
}

// Extract the latest context-window fill from an Antigravity (`agy`) transcript JSONL.
// Each PLANNER_RESPONSE carries `input_tokens`, `cache_read_tokens`, `output_tokens`,
// and `model`. Context fill is `input_tokens + cache_read_tokens` (output only joins
// context when re-sent as input on the next step).
function extractAgyContextUsage(text, fallbackModel) {
  if (!text) return null;
  const lines = String(text).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || e.type !== 'PLANNER_RESPONSE') continue;
    const hasInput = typeof e.input_tokens === 'number' && Number.isFinite(e.input_tokens);
    const hasCache = typeof e.cache_read_tokens === 'number' && Number.isFinite(e.cache_read_tokens);
    if (!hasInput && !hasCache) continue;
    const usedTokens = (hasInput ? e.input_tokens : 0) + (hasCache ? e.cache_read_tokens : 0);
    return { usedTokens, model: e.model || fallbackModel || '' };
  }
  return null;
}

// Extract the latest context-window fill from a Codex transcript JSONL.
// `token_count` events carry `info.last_token_usage.input_tokens` (which already
// includes `cached_input_tokens`) and `info.model_context_window`.
function extractCodexContextUsage(text) {
  if (!text) return null;
  const lines = String(text).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || e.type !== 'event_msg' || e.payload?.type !== 'token_count') continue;
    const info = e.payload.info;
    const input = info?.last_token_usage?.input_tokens;
    if (typeof input !== 'number' || !Number.isFinite(input)) continue;
    const win = info.model_context_window;
    const windowSize = typeof win === 'number' && Number.isFinite(win) && win > 0 ? win : null;
    return { usedTokens: input, windowSize };
  }
  return null;
}

// Unified context-window extraction for CLI providers without a statusLine script
// (`agy` and `codex`). Returns `{ usedTokens, windowSize, percent }` or null.
function extractTranscriptContext(text, family, fallbackModel) {
  if (family === 'agy') {
    const usage = extractAgyContextUsage(text, fallbackModel);
    if (!usage) return null;
    const windowSize = agyContextWindow(usage.model);
    const percent = windowSize ? (usage.usedTokens / windowSize) * 100 : null;
    return { usedTokens: usage.usedTokens, windowSize, percent };
  }
  if (family === 'codex') {
    const usage = extractCodexContextUsage(text);
    if (!usage) return null;
    const percent = usage.windowSize ? (usage.usedTokens / usage.windowSize) * 100 : null;
    return { usedTokens: usage.usedTokens, windowSize: usage.windowSize, percent };
  }
  return null;
}

module.exports = { createState, feed, parseTranscript, toolTitle, userText, hasTranscriptInterrupt, isAgyTurnCanceled, isTranscriptTurnInterrupted, extractAgyFirstPrompt, extractAgyContextUsage, extractCodexContextUsage, extractTranscriptContext, MAX_MESSAGES };
